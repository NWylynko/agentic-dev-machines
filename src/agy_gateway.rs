//! Lifecycle admission and recheck for the `agy` Google gateway (ADM-393).
//!
//! An `agy` workspace Pod never holds a Google token. The gateway in
//! `adm-system` asks `POST /v1/agy-gateway/admit` with its own Pod-bound
//! `adm-lifecycle` token and the workspace Pod's `adm-agy-gateway` token, and
//! receives a short-lived Google access token from provider-auth when every
//! admission condition holds. Nothing here logs, stores or quotes the access
//! token.

use crate::{
    cluster::{KubernetesApiUnavailable, READ_LIMIT},
    lifecycle::{TokenAudience, authorize_pod_token, lifecycle_unavailable, pod_ip, review_token},
    lifecycle_http::{Answer, Api, BadBody, Call, Refusal, agy_gateway},
    provider_auth_routes::agy_access_token,
};
use anyhow::Result;
use axum::{Router, http::Method};
use kube::ResourceExt;
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    thread,
    time::Duration,
};

const GATEWAY_SERVICE_ACCOUNT: &str = "adm-agy-gateway";
const GATEWAY_PODS: &str = "app.kubernetes.io/name=adm-agy-gateway";
const DEFAULT_CONTROL_PORT: u16 = 7438;
const RECHECK_CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const RECHECK_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const RECHECK_RETRY_DELAYS: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(30),
];

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route("/v1/agy-gateway/admit", agy_gateway(&Method::POST, admit))
}

fn not_gateway() -> anyhow::Error {
    Refusal::new(403, "AGY_GATEWAY_FORBIDDEN")
        .because("caller is not the agy gateway".into())
        .into()
}

fn not_admitted() -> anyhow::Error {
    Refusal::new(403, "AGY_NOT_ADMITTED")
        .because("workspace is not admitted to the agy gateway".into())
        .into()
}

/// Verifies that the caller is a Pod running as the gateway's own
/// ServiceAccount in the lifecycle's namespace, with audience `adm-lifecycle`.
pub(crate) fn authorize_gateway(call: &Call) -> Result<()> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let token = call
        .authorization()
        .strip_prefix("Bearer ")
        .ok_or_else(not_gateway)?;
    let identity = match review_token(cli, token, TokenAudience::Lifecycle) {
        Ok(identity) => identity,
        Err(error) if lifecycle_unavailable(&error) || error.is::<KubernetesApiUnavailable>() => {
            return Err(error);
        }
        Err(_) => return Err(not_gateway()),
    };
    let expected = format!(
        "system:serviceaccount:{}:{GATEWAY_SERVICE_ACCOUNT}",
        cli.lifecycle_namespace
    );
    if identity.username != expected {
        return Err(not_gateway());
    }
    Ok(())
}

/// Unknown fields are ignored so a newer gateway stays compatible.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdmitRequest {
    token: String,
    #[serde(default)]
    refused_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdmitAnswer {
    workspace: String,
    access_token: String,
    expires: u64,
}

fn is_hex_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_running(workspace: &crate::workspaces::Workspace) -> bool {
    match workspace.phase.as_str() {
        "provisioning" | "ready" | crate::workspace_power::STARTING => true,
        // While a stop is draining a turn (or verifying idleness), keep
        // admitting until `stop_persisted` commits `stop_scaling = true`.
        crate::workspace_power::STOPPING => !workspace.stop_scaling,
        _ => false,
    }
}

fn admit(call: &Call) -> Answer<AdmitAnswer> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    // Never quote the request body in an error: it carries a Pod token.
    let request: AdmitRequest = call
        .body()
        .map_err(|_| BadBody("invalid agy gateway admission request".into()))?;
    if let Some(refused) = request.refused_sha256.as_deref()
        && !is_hex_sha256(refused)
    {
        return Err(BadBody("refusedSha256 must be a 64-character hex SHA-256".into()).into());
    }
    let store = cli.store()?;
    store.check_store_fence()?;
    let workspace =
        match authorize_pod_token(cli, &store, &request.token, TokenAudience::AgyGateway, true) {
            Ok(workspace) => workspace,
            Err(error)
                if lifecycle_unavailable(&error) || error.is::<KubernetesApiUnavailable>() =>
            {
                return Err(error);
            }
            Err(_) => return Err(not_admitted()),
        };
    if !crate::is_agy(&workspace) || workspace.role != "coding" || !is_running(&workspace) {
        return Err(not_admitted());
    }
    cli.check_lifecycle_fence()?;
    let (access_token, expires) = agy_access_token(request.refused_sha256.as_deref())?;
    Ok((
        200,
        AdmitAnswer {
            workspace: workspace.id,
            access_token,
            expires,
        },
    ))
}

fn control_port() -> u16 {
    std::env::var("ADM_AGY_GATEWAY_CONTROL_PORT")
        .ok()
        .and_then(|port| port.parse().ok())
        .unwrap_or(DEFAULT_CONTROL_PORT)
}

/// Tells every gateway Pod (including ones being deleted, which still drain
/// open calls) to recheck its cache and open streams. Runs on its own thread
/// so it never delays or fails the operation that triggered it.
pub(crate) fn recheck(cli: &crate::Cli, reason: &'static str) {
    let cli = cli.clone_for_lifecycle();
    let _ = thread::Builder::new()
        .name("agy-gateway-recheck".into())
        .spawn(move || run_recheck(&cli, reason));
}

fn run_recheck(cli: &crate::Cli, reason: &'static str) {
    let Some(targets) = list_gateway_pods_with_retries(cli, reason, &RECHECK_RETRY_DELAYS) else {
        return;
    };
    if targets.is_empty() {
        return;
    }
    let port = control_port();
    let Ok(client) = reqwest::blocking::Client::builder()
        .connect_timeout(RECHECK_CONNECT_TIMEOUT)
        .timeout(RECHECK_REQUEST_TIMEOUT)
        .build()
    else {
        return;
    };
    thread::scope(|scope| {
        for (name, ip) in &targets {
            let client = &client;
            scope.spawn(move || {
                let addr = SocketAddr::new(*ip, port);
                if let Err(error) = post_recheck_with_retries(
                    client,
                    addr,
                    &RECHECK_RETRY_DELAYS,
                    || cli.check_lifecycle_fence().is_ok(),
                ) {
                    eprintln!(
                        "adm lifecycle: agy gateway recheck ({reason}) gave up on {name} ({ip}): {error}"
                    );
                }
            });
        }
    });
}

fn list_gateway_pods_with_retries(
    cli: &crate::Cli,
    reason: &'static str,
    delays: &[Duration],
) -> Option<Vec<(String, IpAddr)>> {
    let mut attempt = 0;
    loop {
        if cli.check_lifecycle_fence().is_err() {
            return None;
        }
        match crate::cluster::pods(
            cli,
            READ_LIMIT,
            Some(&cli.lifecycle_namespace),
            GATEWAY_PODS,
        ) {
            Ok(pods) => {
                // Include Pods with deletionTimestamp set: they still finish open calls.
                return Some(
                    pods.iter()
                        .filter_map(|pod| Some((pod.name_any(), pod_ip(pod)?)))
                        .collect(),
                );
            }
            Err(error) => {
                let Some(delay) = delays.get(attempt) else {
                    eprintln!(
                        "adm lifecycle: agy gateway recheck ({reason}) gave up listing gateway Pods: {error:#}"
                    );
                    return None;
                };
                attempt += 1;
                thread::sleep(*delay);
            }
        }
    }
}

fn post_recheck_with_retries(
    client: &reqwest::blocking::Client,
    addr: SocketAddr,
    delays: &[Duration],
    still_owner: impl Fn() -> bool,
) -> std::result::Result<(), String> {
    let url = format!("http://{addr}/v1/recheck");
    let mut attempt = 0;
    loop {
        if !still_owner() {
            return Ok(());
        }
        let failure = match client.post(&url).send() {
            Ok(response) if response.status().is_success() => return Ok(()),
            Ok(response) => format!("HTTP {}", response.status().as_u16()),
            Err(error) => format!("{error}"),
        };
        let Some(delay) = delays.get(attempt) else {
            return Err(failure);
        };
        attempt += 1;
        thread::sleep(*delay);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicUsize, Ordering},
    };

    #[test]
    fn recheck_retry_schedule_matches_spec() {
        assert_eq!(
            RECHECK_RETRY_DELAYS,
            [
                Duration::from_secs(1),
                Duration::from_secs(2),
                Duration::from_secs(5),
                Duration::from_secs(10),
                Duration::from_secs(30),
            ]
        );
    }

    #[test]
    fn post_recheck_retries_on_503_and_gives_up_after_all_delays() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let server_attempts = Arc::clone(&attempts);
        let server = thread::spawn(move || {
            for mut stream in listener.incoming().flatten().take(6) {
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                server_attempts.fetch_add(1, Ordering::SeqCst);
                let _ = stream.write_all(
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                );
            }
        });
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let short_delays = [Duration::from_millis(5); 5];
        let result = post_recheck_with_retries(&client, addr, &short_delays, || true);
        server.join().unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), 6, "1 initial + 5 retries");
        assert_eq!(result.unwrap_err(), "HTTP 503");
    }
}
