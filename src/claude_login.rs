//! Pushes a refreshed Claude login to the workspaces that run on it (ADM-217).
//!
//! A refresh revokes the old access token at once, so provider-auth, in the
//! same Pod, posts `/v1/claude-login/push` after each one. The lifecycle asks
//! every Claude Code workspace's runner, all at once, to fetch its login again.
//! Nothing here carries a token. Runners are told the same way when provider-auth
//! is back (ADM-195, `turned_away.rs`).

use crate::{
    cluster::READ_LIMIT,
    lifecycle::{WORKSPACE_PODS, pod_ip},
    lifecycle_http::{Answer, Api, Call, this_pod},
};
use anyhow::Result;
use axum::{Router, http::Method};
use kube::ResourceExt;
use serde::Serialize;
use serde_json::Value;
use std::{net::IpAddr, sync::Arc, thread, time::Duration};

/// One fetch in the Pod takes well under a second; its own request allows 30 s.
const CLAUDE_LOGIN_PUSH_TIMEOUT: Duration = Duration::from_secs(40);

/// Called by provider-auth over this Pod's loopback, with no token, when the
/// login changes (ADM-217).
pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route(
        "/v1/claude-login/push",
        this_pod(&Method::POST, push_claude_login),
    )
}

/// Workspaces by name.
#[derive(Serialize)]
pub(crate) struct Pushed {
    pub(crate) pushed: Vec<String>,
    failed: Vec<FailedPush>,
}

#[derive(Serialize)]
pub(crate) struct FailedPush {
    name: String,
    error: String,
}

/// A Claude workspace's runner.
pub(crate) struct Runner {
    name: String,
    id: String,
    ip: IpAddr,
}

fn push_claude_login(call: &Call) -> Answer<Pushed> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    Ok((200, tell(cli, &runners_of(cli, |_, _| true)?)))
}

/// The runners of the running Claude workspaces that `wanted` picks by
/// workspace ID and Pod UID.
pub(crate) fn runners_of(
    cli: &crate::Cli,
    wanted: impl Fn(&str, &String) -> bool,
) -> Result<Vec<Runner>> {
    let workspaces: Vec<_> = cli
        .store()?
        .list(false)?
        .into_iter()
        .filter(crate::is_claude)
        .collect();
    // Nobody waits for the push, and one slow answer would lose it for every
    // workspace, so this isn't the shorter limit of a list.
    let pods = crate::cluster::pods(cli, READ_LIMIT, None, WORKSPACE_PODS)?;
    // A workspace without a running Pod (a stopped one, ADM-68) fetches the
    // login when it starts, before Claude does; so does a Pod's successor.
    Ok(pods
        .iter()
        .filter(|pod| pod.metadata.deletion_timestamp.is_none())
        .filter_map(|pod| {
            let id = pod.labels().get("adm.dev/workspace-id")?;
            let workspace = workspaces.iter().find(|workspace| workspace.id == *id)?;
            wanted(id, pod.metadata.uid.as_ref()?).then_some(Runner {
                name: workspace.name.clone(),
                id: id.clone(),
                ip: pod_ip(pod)?,
            })
        })
        .collect())
}

/// Asks `runners`, all at once, to fetch the login again.
pub(crate) fn tell(cli: &crate::Cli, runners: &[Runner]) -> Pushed {
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(CLAUDE_LOGIN_PUSH_TIMEOUT)
        .build()
        .expect("an HTTP client");
    let mut pushed = Vec::new();
    let mut failed = Vec::new();
    thread::scope(|scope| {
        let pushes: Vec<_> = runners
            .iter()
            .map(|Runner { name, id, ip }| {
                let client = &client;
                let push = scope.spawn(move || {
                    push_to_runner(client, *ip, cli.runtime_status_port, id)
                        .map_err(|error| format!("{error:#}"))
                });
                (name, push)
            })
            .collect();
        for (name, push) in pushes {
            match push.join().expect("Claude login push thread") {
                Ok(()) => pushed.push(name.clone()),
                Err(error) => {
                    eprintln!("adm lifecycle: Claude login push to {name} failed: {error}");
                    failed.push(FailedPush {
                        name: name.clone(),
                        error,
                    });
                }
            }
        }
    });
    Pushed { pushed, failed }
}

fn push_to_runner(
    client: &reqwest::blocking::Client,
    ip: IpAddr,
    port: u16,
    id: &str,
) -> Result<()> {
    let address = std::net::SocketAddr::new(ip, port);
    let response = client
        .post(format!("http://{address}/v1/workspaces/{id}/claude-login"))
        .send()?;
    let status = response.status();
    if !status.is_success() {
        let reply: Value = response.json().unwrap_or_default();
        anyhow::bail!(
            "HTTP {status}: {}",
            reply["error"]["message"].as_str().unwrap_or("no reason")
        );
    }
    Ok(())
}
