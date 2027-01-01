//! The image a repository names for its agents (ADM-303). Its `.dev-image`
//! holds one line, `IMAGE[:TAG]@sha256:DIGEST`, which its CI runs in too, so
//! `adm create --repo` starts an agent in the build CI uses.
//!
//! An image runs with the workspace's identity, so a repository can't pick any
//! it likes: an operator allows one image repository for it (`adm repos
//! dev-image`), and the file only picks a build in that. It is read from
//! GitHub's default branch, never from a pull request.

use crate::image_builds::{ImageBuild, pinned_build, split_image};
use crate::lifecycle_http::{Answer, Api, Call, Refusal, operator, operator_as_sent};
use crate::provider_auth_routes::proxy_provider_auth;
use crate::update_check::running_digest;
use crate::workspaces::{Workspace, WorkspaceStore, now, validate_repository_ref};
use anyhow::{Context, Result, bail, ensure};
use axum::{Router, http::Method};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::sync::Arc;

pub const DEV_IMAGE_TABLES: &str = "CREATE TABLE IF NOT EXISTS repository_dev_images(repo TEXT PRIMARY KEY COLLATE NOCASE,image_repository TEXT NOT NULL,allowed_at INTEGER NOT NULL);";

const FILE: &str = ".dev-image";
const ROUTE: &str = "/v1/repos/dev-image/";
const UPDATE_ROUTE: &str = "/v1/dev-image-update";
/// An image built on an ADM release older than this is worth moving.
const OLD_AFTER_DAYS: u64 = 10;
/// Where the image came from, in the stored request; only admission sets it.
const IMAGE_FROM: &str = "image_from";
/// The image of a create that names none and whose repository names none.
pub const DEFAULT_IMAGE: &str = "default_image";

impl WorkspaceStore {
    /// The image repository an operator allowed for `repo`.
    pub fn allowed_dev_image(&self, repo: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT image_repository FROM repository_dev_images WHERE repo=?1",
                [repo],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// `None` takes the permission back.
    fn allow_dev_image(&mut self, repo: &str, image_repository: Option<&str>) -> Result<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::workspaces::ensure_store_fence(&transaction, self.fencing_token)?;
        match image_repository {
            Some(image_repository) => transaction.execute(
                "INSERT OR REPLACE INTO repository_dev_images(repo,image_repository,allowed_at) VALUES(?1,?2,?3)",
                params![repo, image_repository, now() as i64],
            )?,
            None => transaction.execute("DELETE FROM repository_dev_images WHERE repo=?1", [repo])?,
        };
        transaction.commit()?;
        Ok(())
    }

    fn stored_create(&self, operation_id: &str) -> Result<Option<Value>> {
        let stored: Option<String> = self
            .connection
            .query_row(
                "SELECT request FROM lifecycle_operations WHERE operation_id=?1 AND kind='create'",
                [operation_id],
                |row| row.get(0),
            )
            .optional()?;
        stored
            .map(|stored| {
                serde_json::from_str(&stored).context("stored lifecycle operation request")
            })
            .transpose()
    }
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route(
            &format!("{ROUTE}{{*repo}}"),
            operator_as_sent(&Method::PUT, allow).merge(operator_as_sent(&Method::DELETE, clear)),
        )
        .route(UPDATE_ROUTE, operator(&Method::POST, answer_update))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AllowRequest {
    image_repository: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Allowed {
    repo: String,
    image_repository: Option<String>,
}

fn registered(call: &Call, store: &WorkspaceStore) -> Result<String> {
    let repo = call
        .path_as_sent()
        .strip_prefix(ROUTE)
        .context("not a repository's route")?;
    validate_repository_ref(repo)?;
    Ok(store
        .registered_repository(repo)?
        .with_context(|| format!("{repo} is not registered; run adm repos clone {repo} first"))?
        .repo)
}

fn allow(call: &Call) -> Answer<Allowed> {
    call.cli().check_lifecycle_fence()?;
    let AllowRequest { image_repository } = call.body()?;
    validate_image_repository(&image_repository)?;
    let mut store = call.cli().store()?;
    let repo = registered(call, &store)?;
    store.allow_dev_image(&repo, Some(&image_repository))?;
    eprintln!("adm lifecycle: {repo} may name an image of {image_repository}");
    let image_repository = Some(image_repository);
    Ok((
        200,
        Allowed {
            repo,
            image_repository,
        },
    ))
}

fn clear(call: &Call) -> Answer<Allowed> {
    call.cli().check_lifecycle_fence()?;
    let mut store = call.cli().store()?;
    let repo = registered(call, &store)?;
    store.allow_dev_image(&repo, None)?;
    eprintln!("adm lifecycle: {repo} may no longer name an image");
    Ok((
        200,
        Allowed {
            repo,
            image_repository: None,
        },
    ))
}

fn validate_image_repository(image_repository: &str) -> Result<()> {
    let characters = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || "._-/:".contains(c);
    ensure!(
        image_repository.contains('/')
            && image_repository.split('/').all(|part| !part.is_empty())
            && image_repository.chars().all(characters)
            && split_image(image_repository) == (image_repository, None, None),
        "name an image repository without a tag or digest, such as ghcr.io/OWNER/my-project-dev"
    );
    Ok(())
}

enum DevImageFile {
    Text(String),
    Missing,
}

/// `repo`'s file on GitHub's default branch, with the access ADM has to it.
fn read_file(repo: &str) -> Result<DevImageFile> {
    let (status, answer) = proxy_provider_auth(
        &Method::POST,
        "/v1/repos/dev-image",
        &serde_json::to_vec(&json!({"repo":repo}))?,
    )?;
    if let Some(error) = answer["error"].as_str() {
        bail!("{error}");
    }
    ensure!(status == 200, "provider-auth answered {status}");
    if answer["missing"] == true {
        return Ok(DevImageFile::Missing);
    }
    let text = answer["text"].as_str().context("the answer has no text")?;
    Ok(DevImageFile::Text(text.to_owned()))
}

/// The image the file names. An error never quotes the file: anyone who can
/// push to the repository writes it.
fn parse(text: &str, allowed: &str) -> Result<String> {
    let line = text.strip_suffix('\n').unwrap_or(text);
    let (repository, tag, digest) = split_image(line);
    let digest = digest
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .unwrap_or_default();
    let is_hex = |c: char| c.is_ascii_digit() || ('a'..='f').contains(&c);
    ensure!(
        !line.chars().any(char::is_whitespace)
            && digest.len() == 64
            && digest.chars().all(is_hex)
            && tag.is_none_or(|tag| {
                !tag.is_empty()
                    && tag
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
            }),
        "its {FILE} is not one line with an image and its whole digest (IMAGE:TAG@sha256:DIGEST)"
    );
    ensure!(
        repository == allowed,
        "its {FILE} names an image outside {allowed}, the only image repository allowed for it"
    );
    Ok(line.to_owned())
}

fn read_pin(repo: &str, allowed: &str) -> Result<String> {
    match read_file(repo).with_context(|| format!("its {FILE} could not be read from GitHub"))? {
        DevImageFile::Text(text) => parse(&text, allowed),
        DevImageFile::Missing => {
            bail!("it has no {FILE} on its default branch that the cluster's GitHub login can read")
        }
    }
}

fn unset(spec: &Map<String, Value>, key: &str) -> bool {
    match spec.get(key) {
        None | Some(Value::Null) => true,
        Some(value) => value.as_str().is_some_and(|text| text.trim().is_empty()),
    }
}

/// Fills the image of a create that names none, after its template: the one its
/// repository names when an operator allowed that, else the caller's default.
/// Returns warnings. A create sent again keeps the image it was admitted with,
/// wherever the repository moved since.
pub(crate) fn apply(store: &WorkspaceStore, request: &mut Value) -> Result<Vec<String>> {
    if request["kind"] != "create" {
        return Ok(Vec::new());
    }
    let operation_id = request["operationId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    ensure!(
        !spec.contains_key(IMAGE_FROM),
        "{IMAGE_FROM} is recorded by the lifecycle, never sent"
    );
    let default = spec.remove(DEFAULT_IMAGE).filter(|image| !image.is_null());
    let use_default = |spec: &mut Map<String, Value>| {
        if let (true, Some(default)) = (unset(spec, "image"), default) {
            spec.insert("image".into(), default);
        }
    };
    if let Some(mut stored) = store.stored_create(&operation_id)? {
        let stored = &mut stored["spec"];
        if !stored[IMAGE_FROM].is_null()
            && (unset(spec, "image") || spec["image"] == stored["image"])
        {
            for key in ["image", IMAGE_FROM] {
                spec.insert(key.into(), stored[key].take());
            }
        }
        use_default(spec);
        return Ok(Vec::new());
    }
    let repo = spec
        .get("repository")
        .and_then(Value::as_str)
        .filter(|repo| {
            spec.get("role").is_none_or(|role| role == "coding")
                && validate_repository_ref(repo).is_ok()
        })
        .map(str::to_owned);
    let Some(repo) = repo else {
        use_default(spec);
        return Ok(Vec::new());
    };
    let Some(allowed) = store.allowed_dev_image(&repo)? else {
        use_default(spec);
        // Without a permission the file changes nothing, readable or not.
        return Ok(match read_file(&repo) {
            Ok(DevImageFile::Text(_)) => vec![format!(
                "{repo} names an image for its agents in {FILE}, but none is allowed for it here, so it isn't used. An operator can allow one: adm repos dev-image {repo} IMAGE_REPOSITORY"
            )],
            _ => Vec::new(),
        });
    };
    let pin = read_pin(&repo, &allowed);
    if !unset(spec, "image") {
        let named = spec["image"].as_str().unwrap_or_default();
        return Ok(match pin {
            Ok(pin) if split_image(&pin).2 == split_image(named).2 => Vec::new(),
            Ok(pin) => vec![format!(
                "this agent runs {named}, not the image {repo} names in {FILE} ({pin})"
            )],
            Err(error) => vec![format!(
                "this agent runs {named}; whether {repo} names the same image is unknown: {error:#}"
            )],
        });
    }
    let (pin, build) = pin
        .and_then(|pin| {
            let build = pinned_build(&pin);
            ensure!(
                !matches!(build, Ok(None)),
                "the image its {FILE} names is not in its registry, or the package isn't visible to the cluster"
            );
            Ok((pin, build.map(Option::unwrap)))
        })
        .map_err(|error| {
            Refusal::new(409, "DEV_IMAGE_UNAVAILABLE").because(format!(
                "agents for {repo} start from the image it names in {FILE}, but {error:#}. Nothing was created: try again, or name an image yourself (--image)"
            ))
        })?;
    let warnings = age_warning(&repo, build).into_iter().collect();
    spec.insert("image".into(), pin.into());
    spec.insert(IMAGE_FROM.into(), format!("{FILE} of {repo}").into());
    Ok(warnings)
}

/// What `adm update-workspace` does about a workspace's repository.
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PinnedUpdate {
    /// The build its repository names, which it moves to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    /// Why it is left alone instead. With neither, the repository doesn't decide.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_alone: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// Asks the lifecycle which build `workspace`'s repository moves it to.
pub fn pinned_update(cli: &crate::Cli, workspace: &Workspace) -> Result<PinnedUpdate> {
    // GitHub and the registry are each asked more than once.
    let answer = cli.request_lifecycle_wait(
        "POST",
        UPDATE_ROUTE,
        Some(&json!({"workspaceId":workspace.id})),
    )?;
    serde_json::from_value(answer).context("decode the repository's image")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UpdateRequest {
    workspace_id: String,
}

fn answer_update(call: &Call) -> Answer<PinnedUpdate> {
    call.cli().check_lifecycle_fence()?;
    let UpdateRequest { workspace_id } = call.body()?;
    let store = call.cli().store()?;
    let workspace = store.find(&workspace_id)?;
    let Some(repo) = workspace.repository.as_deref() else {
        return Ok((200, PinnedUpdate::default()));
    };
    let Some(allowed) = store.allowed_dev_image(repo)? else {
        return Ok((200, PinnedUpdate::default()));
    };
    if split_image(&workspace.image).0 != allowed {
        let warning = format!(
            "{} runs {}, not a build of {allowed}, where {repo} names its agents' image, so it keeps following its own image. To move it, name the image in {FILE}: adm update-workspace {} --image IMAGE",
            workspace.name, workspace.image, workspace.name
        );
        return Ok((
            200,
            PinnedUpdate {
                warnings: vec![warning],
                ..Default::default()
            },
        ));
    }
    let answer = match update_to_pin(call.cli(), &workspace, repo, &allowed) {
        Ok((image, warnings)) => PinnedUpdate {
            image: Some(image),
            warnings,
            left_alone: None,
        },
        Err(error) => {
            eprintln!(
                "adm lifecycle: workspace {} is not moved to the image {repo} names: {error:#}",
                workspace.id
            );
            PinnedUpdate {
                left_alone: Some(format!("{error:#}")),
                ..Default::default()
            }
        }
    };
    Ok((200, answer))
}

/// The build `repo` names, unless it is older than the one that runs, or which
/// is older can't be told: a workspace may not work on an older runtime.
fn update_to_pin(
    cli: &crate::Cli,
    workspace: &Workspace,
    repo: &str,
    allowed: &str,
) -> Result<(String, Vec<String>)> {
    let pin = read_pin(repo, allowed)
        .with_context(|| format!("{repo} names its agents' image in {FILE}"))?;
    let named = pinned_build(&pin);
    ensure!(
        !matches!(named, Ok(None)),
        "the image {repo} names in {FILE} is not in its registry, or the package isn't visible to the cluster"
    );
    let named = named.map(Option::unwrap);
    let digest = split_image(&pin).2.unwrap_or_default();
    let running = running_digest(cli, workspace)?;
    if running.as_deref() != Some(digest) {
        let is_newer = || -> Result<bool> {
            let named = named
                .as_ref()
                .map_err(|error| anyhow::anyhow!("{error:#}"))?;
            let running = running.context("the build it runs is unknown")?;
            let running = pinned_build(&format!("{allowed}@{running}"))?
                .context("the build it runs is no longer in its registry")?;
            newer(named, &running)
        };
        let is_newer = is_newer().with_context(|| {
            format!("whether the image {repo} names in {FILE} is newer than the one it runs can't be told")
        })?;
        ensure!(
            is_newer,
            "the image {repo} names in {FILE} is older than the one it runs"
        );
    }
    Ok((pin, age_warning(repo, named).into_iter().collect()))
}

/// Whether `named` is newer than `running`: by the ADM releases they are built
/// on, then by when they were built.
fn newer(named: &ImageBuild, running: &ImageBuild) -> Result<bool> {
    if named.adm_release.is_none() || named.adm_release != running.adm_release {
        let (named, running) = (release_date(named)?.1, release_date(running)?.1);
        if named != running {
            return Ok(named > running);
        }
    }
    let built = |build: &ImageBuild| {
        let created = build.created.as_deref()?;
        // Docker adds fractions of a second.
        let seconds = created.strip_suffix('Z')?.split('.').next()?;
        crate::pod_wait::unix_seconds(&format!("{seconds}Z"))
    };
    let (named, running) = built(named)
        .zip(built(running))
        .context("an image doesn't say when it was built")?;
    ensure!(named != running, "both were built at the same time");
    Ok(named > running)
}

/// The ADM release an image is built on, and when that was made.
fn release_date(build: &ImageBuild) -> Result<(String, u64)> {
    let release = build
        .adm_release
        .clone()
        .context("the image doesn't say which ADM release it is built on")?;
    let made_at = crate::published_releases::made_at(&release)?
        .with_context(|| format!("{release} is not a published ADM release"))?;
    let made_at = crate::pod_wait::unix_seconds(&made_at)
        .context("GitHub's date of the release is not a time")?;
    Ok((release, made_at))
}

/// An image brings the agent runtime of the ADM release it is built on, so its
/// age is that release's.
fn age_warning(repo: &str, build: Result<ImageBuild>) -> Option<String> {
    let released = || -> Result<(String, u64)> {
        let (release, made_at) = release_date(&build?)?;
        Ok((release, now().saturating_sub(made_at) / 86_400))
    };
    match released() {
        Ok((_, days)) if days < OLD_AFTER_DAYS => None,
        Ok((release, days)) => Some(format!(
            "the image {repo} names in {FILE} is built on ADM {release}, which is {days} days old. To move it, change the image in {FILE} with a pull request"
        )),
        Err(error) => Some(format!(
            "the age of the image {repo} names in {FILE} is unknown: {error:#}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALLOWED: &str = "ghcr.io/example/app-dev";

    #[test]
    fn only_one_line_with_the_allowed_image_and_its_whole_digest_is_a_pin() {
        let digest = format!("sha256:{}", "0a".repeat(32));
        for good in [
            format!("{ALLOWED}@{digest}"),
            format!("{ALLOWED}:sha-1@{digest}\n"),
        ] {
            assert_eq!(parse(&good, ALLOWED).unwrap(), good.trim_end());
        }
        for bad in [
            String::new(),
            "\n".into(),
            ALLOWED.into(),
            format!("{ALLOWED}:latest"),
            format!("{ALLOWED}@sha256:0a0a"),
            format!("{ALLOWED}@{}", digest.to_uppercase()),
            format!("{ALLOWED}@{digest}\n\n"),
            format!("{ALLOWED}@{digest}\r\n"),
            format!(" {ALLOWED}@{digest}"),
            format!("{ALLOWED}@{digest}\n{ALLOWED}@{digest}"),
            format!("{ALLOWED}:@{digest}"),
            format!("{ALLOWED}:a$b@{digest}"),
            format!("{ALLOWED}-secret@{digest}"),
            format!("ghcr.io/example@{digest}"),
            format!("{ALLOWED}/more@{digest}"),
        ] {
            let error = format!("{:#}", parse(&bad, ALLOWED).unwrap_err());
            assert!(error.contains(FILE), "{bad:?}: {error}");
            assert!(!error.contains("secret"), "{error}");
        }
    }

    #[test]
    fn an_image_repository_has_no_tag_or_digest() {
        for good in [ALLOWED, "localhost:5000/app", "example/app"] {
            validate_image_repository(good).unwrap();
        }
        for bad in [
            "",
            "app",
            "ghcr.io/",
            "ghcr.io//app",
            "ghcr.io/example/app:latest",
            "ghcr.io/example/app@sha256:0a",
            "ghcr.io/Example/app",
            "ghcr.io/example/app ",
        ] {
            assert!(validate_image_repository(bad).is_err(), "{bad:?}");
        }
    }
}
