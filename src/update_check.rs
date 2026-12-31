//! Whether an `adm update-workspace` would change anything (ADM-215). A
//! workspace is current when it runs the same build of its role image and the
//! rest of the manifest the update would apply matches the cluster, by
//! `kubectl diff` (a server dry run of that apply). Then the client says so and
//! leaves it running. Whatever can't be established counts as not current, so
//! the update goes ahead as it would without this check.

use crate::{
    image_builds::{build_digest, split_image},
    lifecycle::OperationRequest,
    lifecycle_http::{Answer, Api, BadBody, Call, operator},
    workspaces::{Workspace, kubectl, update_resources, workspace_container_name},
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{io::Write, process::Stdio, sync::Arc};

const UPDATE_CHECK_ROUTE: &str = "/v1/update-check";

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    /// The update would change nothing.
    pub current: bool,
    /// The workspace runs the build the update names.
    pub same_build: bool,
    /// Why it isn't current, unless it simply runs another build.
    pub reason: String,
    /// The image to deploy when it isn't the one named: a re-pushed tag, pinned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

/// Asks the lifecycle about `update`, an `Update` request as `/v1/operations`
/// takes it. `release_image`: its role image is the installed release's own,
/// whose tag never moves.
/// `record_digest`: a workspace whose record has no digest isn't current, also
/// when it runs that build, because `DEV_IMAGE` can't say which it is.
pub fn check_update(
    cli: &crate::Cli,
    update: &Value,
    release_image: bool,
    record_digest: bool,
) -> Result<UpdateCheck> {
    let answer = cli.request_lifecycle(
        "POST",
        UPDATE_CHECK_ROUTE,
        Some(&json!({"update":update,"releaseImage":release_image,"recordDigest":record_digest})),
    )?;
    serde_json::from_value(answer).context("decode the workspace update check")
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route(UPDATE_CHECK_ROUTE, operator(&Method::POST, answer_check))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckRequest {
    /// An `OperationRequest`, once the installation's defaults are filled in.
    #[serde(default)]
    update: Value,
    #[serde(default)]
    release_image: bool,
    #[serde(default)]
    record_digest: bool,
}

fn answer_check(call: &Call) -> Answer<UpdateCheck> {
    let mut request: CheckRequest = call.body()?;
    crate::installation_defaults::apply_to_request(&call.cli().store()?, &mut request.update)?;
    let update: OperationRequest = serde_json::from_value(request.update)
        .context("decode the workspace update to check")
        .map_err(BadBody::from)?;
    let CheckRequest {
        release_image,
        record_digest,
        ..
    } = request;
    let found = check(call.cli(), &update, release_image, record_digest)?;
    Ok((200, found))
}

/// The digest of the build a workspace runs: the recorded one, else what the
/// node pulled for the tag.
fn digest_of(workspace: &Workspace, running: Option<&Value>) -> Option<String> {
    if let Some(digest) = split_image(&workspace.image).2 {
        return Some(digest.to_owned());
    }
    let (_, digest) = running?["imageID"].as_str()?.rsplit_once('@')?;
    Some(digest.to_owned())
}

/// The digest of the build `workspace` runs, or none when that can't be told.
pub fn running_digest(cli: &crate::Cli, workspace: &Workspace) -> Result<Option<String>> {
    let stopped = workspace.phase == crate::workspace_power::STOPPED;
    if split_image(&workspace.image).2.is_some() || stopped {
        return Ok(digest_of(workspace, None));
    }
    let running = ready_container(cli, workspace)?;
    Ok(digest_of(workspace, running.as_ref()))
}

fn check(
    cli: &crate::Cli,
    update: &OperationRequest,
    release_image: bool,
    record_digest: bool,
) -> Result<UpdateCheck> {
    let OperationRequest::Update {
        workspace_id,
        image,
        browser,
        ..
    } = update
    else {
        anyhow::bail!("only an update can be checked");
    };
    let store = cli.store()?;
    let workspace = store.find(workspace_id)?;
    let stopped = workspace.phase == crate::workspace_power::STOPPED;
    ensure!(
        workspace.phase == "ready" || stopped,
        "workspace {} is not ready for an image update",
        workspace.name
    );
    crate::workspaces::require_bot_for_browser(&workspace.role, *browser)?;
    let not_current = |reason: String| UpdateCheck {
        reason,
        ..Default::default()
    };
    // A failed update recorded its images without necessarily running them.
    if workspace.last_error.is_some() || store.has_unfinished_update(&workspace.id)? {
        return Ok(not_current("its last operation did not finish".into()));
    }
    if stopped {
        // Nothing runs: current when its next start would run these images.
        // An update of a stopped workspace only records them, so it is cheap
        // where this can't tell (a re-pushed tag).
        let mut updated = workspace.clone();
        updated.apply_update(update)?;
        return Ok(UpdateCheck {
            current: serde_json::to_value(&updated)? == serde_json::to_value(&workspace)?,
            same_build: *image == workspace.image,
            reason: "it is stopped; its next start runs what this records".into(),
            image: None,
        });
    }
    let Some(running) = ready_container(cli, &workspace)? else {
        return Ok(not_current("its Pod is not ready".into()));
    };
    if release_image {
        if *image != workspace.image {
            return Ok(UpdateCheck::default());
        }
    } else {
        let Some(running) = digest_of(&workspace, Some(&running)) else {
            return Ok(not_current("the build it runs is unknown".into()));
        };
        let target = match build_digest(image) {
            Ok(target) => target,
            Err(error) => {
                eprintln!("adm lifecycle: could not resolve {image}: {error:#}");
                return Ok(not_current(format!(
                    "{image} could not be compared with the build it runs: {error:#}"
                )));
            }
        };
        if target != running {
            let (name, tag, digest) = split_image(image);
            let (recorded_name, recorded_tag, _) = split_image(&workspace.image);
            // The node keeps the build it pulled for this tag (IfNotPresent),
            // so only the digest gets it the re-pushed one.
            let repushed = digest.is_none() && (name, tag) == (recorded_name, recorded_tag);
            return Ok(UpdateCheck {
                image: repushed.then(|| format!("{image}@{target}")),
                ..Default::default()
            });
        }
    }
    if record_digest && split_image(&workspace.image).2.is_none() {
        return Ok(UpdateCheck {
            same_build: true,
            reason: "its record names the image by a tag only".into(),
            ..Default::default()
        });
    }
    let mut updated = workspace.clone();
    updated.apply_update(update)?;
    // The same build under another name is no change.
    updated.image = workspace.image;
    let differing = differing_resources(cli, &updated)?;
    if !differing.is_empty() {
        eprintln!(
            "adm lifecycle: an update of workspace {} would change {differing}",
            updated.id
        );
    }
    Ok(UpdateCheck {
        current: differing.is_empty(),
        same_build: true,
        reason: differing,
        image: None,
    })
}

/// The status of the agent's container in the workspace's one ready Pod.
fn ready_container(cli: &crate::Cli, workspace: &Workspace) -> Result<Option<Value>> {
    let selector = format!("adm.dev/workspace-id={}", workspace.id);
    let pods: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "pods",
            "-n",
            &workspace.namespace,
            "-l",
            &selector,
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode the workspace's Pods")?;
    let pods = pods["items"].as_array().context("Pod list has no items")?;
    let [pod] = pods.as_slice() else {
        return Ok(None);
    };
    Ok(pod["status"]["containerStatuses"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|container| {
            container["name"] == workspace_container_name(&workspace.role)
                && container["ready"] == true
        })
        .cloned())
}

/// Which resources applying the update's manifest would change, as
/// `v1.ConfigMap.NAMESPACE.NAME`; empty for none. The attempt annotation, new
/// on every update, is the live one here.
fn differing_resources(cli: &crate::Cli, workspace: &Workspace) -> Result<String> {
    let deployment: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "deployment",
            "workspace",
            "-n",
            &workspace.namespace,
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode the workspace Deployment")?;
    let attempt = deployment["spec"]["template"]["metadata"]["annotations"]
        [crate::workspaces::UPDATE_ATTEMPT]
        .as_str();
    let (mut resources, pull_secret) = update_resources(cli, workspace, attempt)?;
    if let Some(secret) = pull_secret {
        resources["items"]
            .as_array_mut()
            .context("workspace manifest is not a Kubernetes List")?
            .push(secret);
    }
    let mut child = cli
        .kubectl_command()?
        .args(["diff", "-f", "-", "--request-timeout=10s"])
        // A user's own diff tool would change the output and exit code.
        .env_remove("KUBECTL_EXTERNAL_DIFF")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("start kubectl diff")?;
    child
        .stdin
        .take()
        .context("open kubectl diff input")?
        .write_all(&serde_json::to_vec(&resources)?)?;
    let output = child.wait_with_output()?;
    if output.status.success() {
        return Ok(String::new());
    }
    // `diff -u -N /tmp/LIVE-1/KIND.NAMESPACE.NAME /tmp/MERGED-1/…` per resource.
    // Only the names: the contents are the workspace's.
    let names = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|line| line.starts_with("diff "))
        .filter_map(|line| line.rsplit_once('/').map(|(_, name)| name.to_owned()))
        .collect::<Vec<_>>();
    ensure!(
        !names.is_empty(),
        "kubectl diff: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(names.join(", "))
}
