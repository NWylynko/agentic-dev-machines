//! How far behind each workspace is (ADM-265): `adm list`'s VERSION. The
//! lifecycle keeps GitHub's list of published ADM releases and compares each
//! workspace's release with it, so a list never waits for GitHub.
//!
//! Every green release run publishes a `sha-<commit>` release, and only those are
//! counted: a merge pushes images with such a tag too, but is none, and a `v*`
//! release is one of them under a second name. They are ordered by commit time,
//! because a slow build can be published after a later commit's.

use crate::{Cli, image_builds::split_image, workspaces::Workspace};
use anyhow::{Context, Result, ensure};
use reqwest::{
    StatusCode,
    blocking::{Client, RequestBuilder},
    header,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Condvar, Mutex, MutexGuard},
    thread,
    time::Duration,
};

const RELEASES_PATH: &str = "/repos/NWylynko/agentic-dev-machines/releases";
/// GitHub's largest page. A workspace further back shows "100+ behind".
const PAGE: usize = 100;
const REFRESH: Duration = Duration::from_secs(5 * 60);
/// While a create waits for the answer.
const ONE_RELEASE_LIMIT: Duration = Duration::from_secs(5);
/// A workspace on a release not looked up yet is looked up soon, but a GitHub
/// that fails isn't asked at every list.
const SOONEST: Duration = Duration::from_secs(5);

#[derive(Clone, Deserialize)]
struct Release {
    tag_name: String,
    /// The commit's time; RFC 3339 in UTC, so it sorts as text.
    created_at: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

impl Release {
    fn is_live(&self) -> bool {
        !self.draft && !self.prerelease
    }
}

#[derive(Default)]
struct Releases {
    /// The newest page, or none before GitHub first answered.
    newest: Option<Vec<Release>>,
    etag: Option<String>,
    /// Releases that aren't on that page, by tag: when the commit was made, or
    /// none when there is no such published release.
    others: HashMap<String, Option<String>>,
    error: Option<String>,
    /// Tags a list asked about that aren't known yet.
    wanted: bool,
}

static RELEASES: Mutex<Option<Releases>> = Mutex::new(None);
static WANTED: Condvar = Condvar::new();

fn releases() -> MutexGuard<'static, Option<Releases>> {
    RELEASES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Releases {
    fn made_at(&self, tag: &str) -> Option<Option<&str>> {
        let listed = self.newest.iter().flatten().find(|r| r.tag_name == tag);
        match listed {
            Some(release) => Some(release.is_live().then_some(release.created_at.as_str())),
            None => self.others.get(tag).map(Option::as_deref),
        }
    }

    /// `{"behind":N}` (with `orMore` when there are more than a page),
    /// `{"beta":true}`, or `{"error":WHY}` when it can't be told.
    fn compare(&self, release: &str, role_tag: Option<&str>) -> Value {
        let Some(newest) = &self.newest else {
            let why = self.error.as_deref();
            return json!({"error":why.unwrap_or("GitHub has not been asked for the releases yet")});
        };
        // An unreleased role image on a released base is a test build too.
        if role_tag.is_some_and(|tag| self.made_at(tag) == Some(None)) {
            return json!({"beta":true});
        }
        let made_at = match self.made_at(release) {
            Some(Some(made_at)) => made_at,
            Some(None) => return json!({"beta":true}),
            None => {
                let why = self.error.as_deref();
                return json!({"error":why.unwrap_or("this release has not been looked up yet")});
            }
        };
        let behind = newest
            .iter()
            .filter(|r| r.is_live() && r.tag_name.starts_with("sha-"))
            .filter(|r| r.created_at.as_str() > made_at)
            .count();
        let oldest = newest.iter().map(|r| r.created_at.as_str()).min();
        if newest.len() >= PAGE && oldest.is_some_and(|oldest| made_at < oldest) {
            json!({"behind":behind,"orMore":true})
        } else {
            json!({"behind":behind})
        }
    }
}

/// The tags that say which build a workspace runs: its ADM release, and its
/// role image's when that is one of ADM's own images. `latest` names no build.
fn build_tags(w: &Workspace) -> Option<(&str, Option<&str>)> {
    let release = crate::workspace_release(&w.workspace_image).filter(|tag| *tag != "latest")?;
    let (role_image, role_tag, _) = split_image(&w.image);
    let folder = |image: &str| image.rsplit_once('/').map(|(folder, _)| folder.to_owned());
    let own = folder(role_image) == folder(split_image(&w.workspace_image).0);
    let role_tag = role_tag.filter(|tag| own && *tag != "latest" && *tag != release);
    Some((release, role_tag))
}

/// Adds `version` to each workspace's runtime status. Nothing on a lifecycle
/// that wasn't installed from a release.
pub fn show_versions(workspaces: &mut [Workspace]) {
    let mut releases = releases();
    let Some(releases) = releases.as_mut() else {
        return;
    };
    for w in workspaces.iter_mut().filter(|w| w.phase != "deleted") {
        let Some((release, role_tag)) = build_tags(w) else {
            continue;
        };
        let unknown = |tag: &str| releases.made_at(tag).is_none();
        if unknown(release) || role_tag.is_some_and(unknown) {
            releases.wanted = true;
            WANTED.notify_all();
        }
        let mut version = releases.compare(release, role_tag);
        if version["error"].is_string() {
            version["installed"] = json!(std::env::var("ADM_RELEASE").as_deref() == Ok(release));
        }
        w.runtime_status.get_or_insert_with(|| json!({}))["version"] = version;
    }
}

/// Keeps the releases current for as long as the lifecycle lives.
pub fn spawn_watcher(cli: Cli) {
    if std::env::var("ADM_RELEASE").is_err() {
        return;
    }
    *releases() = Some(Releases::default());
    thread::spawn(move || {
        loop {
            let refreshed = refresh(&cli);
            if let Err(error) = &refreshed {
                eprintln!("adm lifecycle: could not read ADM's published releases: {error:#}");
            }
            if let Some(releases) = releases().as_mut() {
                releases.error = refreshed.err().map(|error| format!("{error:#}"));
                releases.wanted = false;
            }
            thread::sleep(SOONEST);
            let _ = WANTED
                .wait_timeout_while(releases(), REFRESH, |releases| {
                    releases.as_ref().is_some_and(|releases| !releases.wanted)
                })
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    });
}

fn client(timeout: Duration) -> Result<Client> {
    Ok(Client::builder()
        .user_agent("adm-lifecycle")
        .timeout(timeout)
        .build()?)
}

fn get(client: &Client, path: &str) -> RequestBuilder {
    let base =
        std::env::var("ADM_GITHUB_API_URL").unwrap_or_else(|_| "https://api.github.com".to_owned());
    client
        .get(format!("{base}{RELEASES_PATH}{path}"))
        .header(header::ACCEPT, "application/vnd.github+json")
}

/// When the published release `tag` was made, from GitHub; none when there is
/// no such release.
fn look_up(client: &Client, tag: &str) -> Result<Option<String>> {
    // An image tag has no character that means something in a URL.
    let response = get(client, &format!("/tags/{tag}"))
        .send()
        .with_context(|| format!("ask GitHub for release {tag}"))?;
    let status = response.status();
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    ensure!(
        status.is_success(),
        "GitHub answered {status} for release {tag}"
    );
    let release: Release = response.json().context("decode an ADM release")?;
    Ok(release.is_live().then_some(release.created_at))
}

/// When the published release `tag` was made, as RFC 3339 in UTC. `tag` comes
/// from an image, so it is checked before it goes into a URL.
pub fn made_at(tag: &str) -> Result<Option<String>> {
    ensure!(
        !tag.starts_with('.')
            && tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)),
        "the image's ADM release is not a release's name"
    );
    if let Some(known) = releases().as_ref().and_then(|releases| {
        let made_at = releases.made_at(tag)?;
        Some(made_at.map(str::to_owned))
    }) {
        return Ok(known);
    }
    look_up(&client(ONE_RELEASE_LIMIT)?, tag)
}

fn refresh(cli: &Cli) -> Result<()> {
    let client = client(Duration::from_secs(30))?;
    let mut request = get(&client, &format!("?per_page={PAGE}"));
    // Unchanged is a short answer: the page is megabytes long.
    if let Some(etag) = releases().as_ref().and_then(|r| r.etag.clone()) {
        request = request.header(header::IF_NONE_MATCH, etag);
    }
    let response = request.send().context("ask GitHub for ADM's releases")?;
    let status = response.status();
    if status != StatusCode::NOT_MODIFIED {
        ensure!(
            status.is_success(),
            "GitHub answered {status} for ADM's releases"
        );
        let etag = response
            .headers()
            .get(header::ETAG)
            .and_then(|etag| etag.to_str().ok())
            .map(str::to_owned);
        let newest = response.json().context("decode ADM's releases")?;
        if let Some(releases) = releases().as_mut() {
            releases.newest = Some(newest);
            releases.etag = etag;
        }
    }
    let workspaces = cli.store()?.list(false)?;
    let mut tags: Vec<&str> = workspaces
        .iter()
        .filter_map(build_tags)
        .flat_map(|(release, role_tag)| [Some(release), role_tag])
        .flatten()
        .collect();
    tags.sort_unstable();
    tags.dedup();
    for tag in tags {
        if releases()
            .as_ref()
            .is_some_and(|releases| releases.made_at(tag).is_some())
        {
            continue;
        }
        let made_at = look_up(&client, tag)?;
        if let Some(releases) = releases().as_mut() {
            releases.others.insert(tag.to_owned(), made_at);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(tag: &str, minute: usize) -> Release {
        Release {
            tag_name: tag.into(),
            created_at: format!("2026-12-24T{:02}:{:02}:00Z", minute / 60, minute % 60),
            draft: false,
            prerelease: false,
        }
    }

    #[test]
    fn versions_count_published_releases_in_commit_order() {
        let mut releases = Releases::default();
        assert!(releases.compare("sha-b", None)["error"].is_string());
        // As GitHub lists them: not in commit order.
        releases.newest = Some(vec![
            release("sha-b", 2),
            release("sha-d", 4),
            release("v1.0.0", 3),
            release("sha-c", 3),
            Release {
                prerelease: true,
                ..release("sha-test", 9)
            },
        ]);
        releases.others = HashMap::from([
            ("sha-branch".into(), None),
            ("sha-a".into(), Some("2026-12-23T00:00:00Z".into())),
        ]);
        for (tag, version) in [
            ("sha-d", json!({"behind":0})),
            ("sha-c", json!({"behind":1})),
            ("v1.0.0", json!({"behind":1})),
            ("sha-b", json!({"behind":2})),
            ("sha-a", json!({"behind":3})),
            ("sha-test", json!({"beta":true})),
            ("sha-branch", json!({"beta":true})),
        ] {
            assert_eq!(releases.compare(tag, None), version, "{tag}");
        }
        assert_eq!(
            releases.compare("sha-d", Some("sha-branch")),
            json!({"beta":true}),
            "an unreleased role image on a released base"
        );
        assert_eq!(
            releases.compare("sha-d", Some("sha-b")),
            json!({"behind":0})
        );
        assert!(releases.compare("sha-new", None)["error"].is_string());

        // A full page: whatever is older than all of it is at least that far back.
        releases.newest = Some(
            (1..=PAGE)
                .map(|n| release(&format!("sha-{n}"), n))
                .collect(),
        );
        assert_eq!(
            releases.compare("sha-a", None),
            json!({"behind":100,"orMore":true})
        );
        assert_eq!(releases.compare("sha-1", None), json!({"behind":99}));
    }
}
