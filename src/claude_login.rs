//! Pushes a refreshed Claude login to the workspaces that run on it (ADM-217).
//!
//! A refresh revokes the old access token at once, so provider-auth, in the
//! same Pod, posts `/v1/claude-login/push` after each one. The lifecycle asks
//! every Claude Code workspace's runner, all at once, to fetch its login again.
//! Nothing here carries a token.

use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{net::IpAddr, thread, time::Duration};

/// One fetch in the Pod takes well under a second; its own request allows 30 s.
const CLAUDE_LOGIN_PUSH_TIMEOUT: Duration = Duration::from_secs(40);

/// Served without a token to the lifecycle Pod's own loopback.
pub(crate) fn is_claude_login_push(method: &str, path: &str) -> bool {
    method == "POST" && path == "/v1/claude-login/push"
}

pub(crate) fn push_claude_login(cli: &crate::Cli) -> Result<(u16, Value)> {
    cli.check_lifecycle_fence()?;
    let workspaces: Vec<_> = cli
        .store()?
        .list(false)?
        .into_iter()
        .filter(crate::is_claude)
        .collect();
    let pods: Value = serde_json::from_slice(&crate::workspaces::kubectl_bounded(
        cli,
        &[
            "get",
            "pods",
            "--all-namespaces",
            "-l",
            "app.kubernetes.io/managed-by=adm",
            "-o",
            "json",
            // Nobody waits for the push, and one slow answer would lose it for
            // every workspace: not kubectl_bounded's 1 s.
            "--request-timeout=10s",
        ],
        None,
    )?)
    .context("decode workspace Pod list")?;
    // A workspace without a running Pod (a stopped one, ADM-68) fetches the
    // login when it starts, before Claude does; so does a Pod's successor.
    let targets: Vec<(&str, &str, IpAddr)> = pods["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|pod| pod["metadata"]["deletionTimestamp"].is_null())
        .filter_map(|pod| {
            let id = pod["metadata"]["labels"]["adm.dev/workspace-id"].as_str()?;
            let workspace = workspaces.iter().find(|workspace| workspace.id == id)?;
            let ip = pod["status"]["podIP"].as_str()?.parse().ok()?;
            Some((workspace.name.as_str(), workspace.id.as_str(), ip))
        })
        .collect();
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(CLAUDE_LOGIN_PUSH_TIMEOUT)
        .build()?;
    let mut pushed = Vec::new();
    let mut failed = Vec::new();
    thread::scope(|scope| {
        let pushes: Vec<_> = targets
            .iter()
            .map(|&(name, id, ip)| {
                let client = &client;
                let push = scope.spawn(move || {
                    push_to_runner(client, ip, cli.runtime_status_port, id)
                        .map_err(|error| format!("{error:#}"))
                });
                (name, push)
            })
            .collect();
        for (name, push) in pushes {
            match push.join().expect("Claude login push thread") {
                Ok(()) => pushed.push(name),
                Err(error) => {
                    eprintln!("adm lifecycle: Claude login push to {name} failed: {error}");
                    failed.push(json!({"name":name,"error":error}));
                }
            }
        }
    });
    Ok((200, json!({"pushed":pushed,"failed":failed})))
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
