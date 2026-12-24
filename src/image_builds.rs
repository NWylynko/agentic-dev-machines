//! The newest build of a custom role image (ADM-215). `adm update-workspace`
//! without `--image` moves a custom-image workspace to the `latest` tag of the
//! repository it already runs, pinned to its digest. The lifecycle asks the
//! registry because it already reads the cluster GitHub login for image pull
//! Secrets (`registry_pull.rs`); the client never holds that login.
//!
//! The login goes to exactly one place, ghcr.io's own token endpoint over
//! https: never to a `WWW-Authenticate` realm, never through a redirect. Other
//! registries are read without credentials, as the cluster's nodes pull them.

use crate::lifecycle_http::{Answer, Api, Call, operator};
use anyhow::{Context, Result, bail, ensure};
use axum::{Router, http::Method};
use reqwest::{
    StatusCode,
    blocking::{Client, RequestBuilder, Response},
    header, redirect,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

const LATEST_BUILD_ROUTE: &str = "/v1/image-builds/latest";
/// All of one lookup's registry requests together; under the client's 30 s, so
/// an unreachable registry is answered as that repository's failure.
const REGISTRY_LOOKUP_LIMIT: Duration = Duration::from_secs(15);
const GHCR: &str = "ghcr.io";
/// The ADM release an image is built on. Set on ADM's own images by
/// `image/docker-bake.hcl`; an image built `FROM` one inherits it.
const ADM_RELEASE_LABEL: &str = "dev.adm.release";
const MANIFEST_TYPES: &str = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBuild {
    pub digest: String,
    /// Readable name from the image's labels: a `sha-` tag or a commit.
    pub build: Option<String>,
    pub adm_release: Option<String>,
    /// When it was built, for the lifecycle to order two builds by.
    #[serde(skip)]
    pub created: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct LatestBuild {
    pub latest: ImageBuild,
    /// Each recorded image that could be resolved, to name it readably.
    pub recorded: BTreeMap<String, ImageBuild>,
}

/// `NAME[:TAG][@DIGEST]`; a registry's port is part of the name.
pub fn split_image(image: &str) -> (&str, Option<&str>, Option<&str>) {
    let (image, digest) = match image.split_once('@') {
        Some((image, digest)) => (image, Some(digest)),
        None => (image, None),
    };
    match image.rsplit_once(':') {
        Some((name, tag)) if !tag.contains('/') => (name, Some(tag), digest),
        _ => (image, None, digest),
    }
}

/// Asks the lifecycle for the newest build of `images`' one repository.
pub fn latest_build(cli: &crate::Cli, images: &[&str]) -> Result<LatestBuild> {
    let answer =
        cli.request_lifecycle("POST", LATEST_BUILD_ROUTE, Some(&json!({"images":images})))?;
    if let Some(reason) = answer["error"].as_str() {
        bail!("{reason}");
    }
    serde_json::from_value(answer).context("decode the latest image build")
}

/// The digest of the build `image` names, from the reference or its registry.
/// Runs in the lifecycle.
pub fn build_digest(image: &str) -> Result<String> {
    let (repository, tag, digest) = split_image(image);
    if let Some(digest) = digest {
        return Ok(digest.to_owned());
    }
    let registry = Registry::for_repository(repository)?;
    let token = registry.pull_token()?;
    match registry.manifest(token.as_deref(), tag.unwrap_or("latest"))? {
        Ok((digest, _)) => Ok(digest),
        Err(NotFound) => bail!("{image} is not in its registry"),
    }
}

/// What the build `image` names by digest is; none when its registry has no
/// such build. Runs in the lifecycle.
pub fn pinned_build(image: &str) -> Result<Option<ImageBuild>> {
    let (repository, _, digest) = split_image(image);
    let digest = digest.context("the image has no digest")?;
    let registry = Registry::for_repository(repository)?;
    let token = registry.pull_token()?;
    Ok(registry.build(token.as_deref(), digest)?.ok())
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route(LATEST_BUILD_ROUTE, operator(&Method::POST, answer_latest))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LatestBuildRequest {
    images: Vec<String>,
}

/// A registry failure is an answer, not a lifecycle failure.
#[derive(Serialize)]
#[serde(untagged)]
enum LatestBuildAnswer {
    Found(LatestBuild),
    Failed { error: String },
}

fn answer_latest(call: &Call) -> Answer<LatestBuildAnswer> {
    call.cli().check_lifecycle_fence()?;
    let LatestBuildRequest { images } = call.body()?;
    let repository = split_image(images.first().context("no image to look up")?).0;
    ensure!(
        images
            .iter()
            .all(|image| split_image(image).0 == repository),
        "images must share one repository"
    );
    let answer = match Registry::for_repository(repository)?.latest(&images) {
        Ok(found) => {
            eprintln!(
                "adm lifecycle: {repository}:latest is {}",
                found.latest.digest
            );
            LatestBuildAnswer::Found(found)
        }
        Err(error) => {
            eprintln!("adm lifecycle: could not look up {repository}:latest: {error:#}");
            LatestBuildAnswer::Failed {
                error: format!("{error:#}"),
            }
        }
    };
    Ok((200, answer))
}

struct NotFound;

struct Registry {
    /// As in the image reference, for messages.
    repository: String,
    base: String,
    /// The repository's path in the registry's API.
    path: String,
    /// The cluster GitHub login; only ever `Some` for ghcr.io.
    login: Option<(String, String)>,
    client: Client,
    deadline: Instant,
}

impl Registry {
    fn for_repository(repository: &str) -> Result<Self> {
        let (host, path) = match repository.split_once('/') {
            Some((host, path)) if host.contains(['.', ':']) || host == "localhost" => {
                (host, path.to_owned())
            }
            Some(_) => ("registry-1.docker.io", repository.to_owned()),
            None => ("registry-1.docker.io", format!("library/{repository}")),
        };
        let base = if host == GHCR {
            // A test's stand-in for ghcr.io, like ADM_GITHUB_API_URL.
            std::env::var("ADM_GHCR_URL").unwrap_or_else(|_| format!("https://{GHCR}"))
        } else if matches!(host.split(':').next(), Some("localhost" | "127.0.0.1")) {
            // Container runtimes use plain http for a registry on loopback too.
            format!("http://{host}")
        } else {
            format!("https://{host}")
        };
        Ok(Self {
            repository: repository.to_owned(),
            base,
            path,
            login: if host == GHCR {
                crate::registry_pull::cluster_github_login()?
            } else {
                None
            },
            // Redirects are followed by `get` alone, which drops credentials.
            client: Client::builder()
                .redirect(redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .build()?,
            deadline: Instant::now() + REGISTRY_LOOKUP_LIMIT,
        })
    }

    fn latest(&self, images: &[String]) -> Result<LatestBuild> {
        let token = self.pull_token()?;
        let token = token.as_deref();
        let latest = self.build(token, "latest")?.map_err(|NotFound| {
            anyhow::anyhow!(
                "{} has no `latest` tag, or the package isn't visible to the cluster",
                self.repository
            )
        })?;
        let mut recorded = BTreeMap::new();
        for image in images {
            let (_, tag, digest) = split_image(image);
            if digest == Some(latest.digest.as_str()) {
                recorded.insert(image.clone(), latest.clone());
                continue;
            }
            // Only its readable name is lost with a recorded image that is
            // gone or can't be read.
            match self.build(token, digest.or(tag).unwrap_or("latest")) {
                Ok(Ok(build)) => {
                    recorded.insert(image.clone(), build);
                }
                Ok(Err(NotFound)) => {
                    eprintln!("adm lifecycle: {image} is no longer in its registry");
                }
                Err(error) => eprintln!("adm lifecycle: could not resolve {image}: {error:#}"),
            }
        }
        Ok(LatestBuild { latest, recorded })
    }

    /// A token to read this repository, or None when the registry needs none.
    fn pull_token(&self) -> Result<Option<String>> {
        let scope = format!("repository:{}:pull", self.path);
        let request = if self.base_is_ghcr() {
            let request = self
                .client
                .get(format!("{}/token", self.base))
                .query(&[("service", GHCR), ("scope", &scope)]);
            match &self.login {
                Some((account, token)) => request.basic_auth(account, Some(token)),
                None => request,
            }
        } else {
            let probe = self.send(self.client.get(format!("{}/v2/", self.base)))?;
            let challenge = probe
                .headers()
                .get(header::WWW_AUTHENTICATE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("Bearer "))
                .unwrap_or_default();
            let parameter = |name: &str| {
                challenge.split(',').find_map(|part| {
                    let (key, value) = part.trim().split_once('=')?;
                    (key == name).then(|| value.trim_matches('"').to_owned())
                })
            };
            let Some(realm) = parameter("realm") else {
                return Ok(None);
            };
            self.client.get(realm).query(&[
                ("service", parameter("service").unwrap_or_default()),
                ("scope", scope),
            ])
        };
        let answer: Value = self
            .accepted(self.send(request)?)?
            .json()
            .map_err(reqwest::Error::without_url)
            .context("read the registry's token answer")?;
        let token = answer["token"].as_str().or(answer["access_token"].as_str());
        Ok(Some(
            token
                .context("the registry's token answer has no token")?
                .to_owned(),
        ))
    }

    fn base_is_ghcr(&self) -> bool {
        self.repository.split('/').next() == Some(GHCR)
    }

    /// The digest and manifest `reference` (a tag or digest) names.
    fn manifest(
        &self,
        token: Option<&str>,
        reference: &str,
    ) -> Result<std::result::Result<(String, Value), NotFound>> {
        let response = self.get(token, &format!("manifests/{reference}"))?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(Err(NotFound));
        }
        let bytes = self
            .accepted(response)?
            .bytes()
            .map_err(reqwest::Error::without_url)?;
        let digest = ring::digest::digest(&ring::digest::SHA256, &bytes)
            .as_ref()
            .iter()
            .fold("sha256:".to_owned(), |hex, byte| format!("{hex}{byte:02x}"));
        let manifest = serde_json::from_slice(&bytes).context("decode the image manifest")?;
        Ok(Ok((digest, manifest)))
    }

    /// The build `reference` names, with what its labels say.
    fn build(
        &self,
        token: Option<&str>,
        reference: &str,
    ) -> Result<std::result::Result<ImageBuild, NotFound>> {
        let (digest, mut manifest) = match self.manifest(token, reference)? {
            Ok(found) => found,
            Err(NotFound) => return Ok(Err(NotFound)),
        };
        // An index lists one manifest per platform (and attestations, whose
        // platform is `unknown`); every platform of a build has its labels.
        if let Some(platforms) = manifest["manifests"].as_array() {
            let platform = platforms
                .iter()
                .find(|entry| entry["platform"]["os"] == "linux")
                .and_then(|entry| entry["digest"].as_str())
                .context("the image has no linux build")?;
            manifest = self.read_json(token, &format!("manifests/{platform}"))?;
        }
        let config = manifest["config"]["digest"]
            .as_str()
            .context("the image manifest has no config")?;
        let config = self.read_json(token, &format!("blobs/{config}"))?;
        let label = |name: &str| {
            config["config"]["Labels"][name]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        Ok(Ok(ImageBuild {
            digest,
            build: label("org.opencontainers.image.version")
                .filter(|version| version.starts_with("sha-"))
                .or_else(|| {
                    label("org.opencontainers.image.revision")
                        .map(|commit| format!("commit {}", commit.get(..12).unwrap_or(&commit)))
                }),
            adm_release: label(ADM_RELEASE_LABEL),
            created: config["created"].as_str().map(str::to_owned),
        }))
    }

    fn read_json(&self, token: Option<&str>, path: &str) -> Result<Value> {
        self.accepted(self.get(token, path)?)?
            .json()
            .map_err(reqwest::Error::without_url)
            .context("decode the registry's answer")
    }

    /// Registries redirect blobs to their storage, which gets no credentials.
    fn get(&self, token: Option<&str>, path: &str) -> Result<Response> {
        let url = format!("{}/v2/{}/{path}", self.base, self.path);
        let mut request = self.client.get(url).header(header::ACCEPT, MANIFEST_TYPES);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        let response = self.send(request)?;
        if !response.status().is_redirection() {
            return Ok(response);
        }
        let location = response
            .headers()
            .get(header::LOCATION)
            .and_then(|location| location.to_str().ok())
            .context("the registry redirected to nowhere")?;
        let storage = response.url().join(location)?;
        self.send(self.client.get(storage))
    }

    fn send(&self, request: RequestBuilder) -> Result<Response> {
        request
            .timeout(self.deadline.saturating_duration_since(Instant::now()))
            .send()
            .map_err(reqwest::Error::without_url)
            .with_context(|| format!("could not reach the registry of {}", self.repository))
    }

    fn accepted(&self, response: Response) -> Result<Response> {
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        let refused = matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN);
        let hint = match (refused && self.base_is_ghcr(), &self.login) {
            (false, _) => "",
            (true, Some(_)) => {
                ": the cluster's GitHub login can't read this package; run `adm repos login github` with an account that can"
            }
            (true, None) => {
                ": the cluster has no GitHub login; run `adm repos login github` if the package is private"
            }
        };
        bail!(
            "the registry of {} answered {status}{hint}",
            self.repository
        )
    }
}
