//! The routes provider-auth answers (`packages/runner`): model provider, GitHub
//! and Infisical logins, connectors, and the shared agents file. It is in the
//! lifecycle's own Pod and takes any caller, so who may ask is decided here
//! (ADM-166).

use crate::{
    lifecycle::authorize_runtime_caller,
    lifecycle_http::{Answer, Api, Call, NoSuchPath, Refusal, operator, pod, pod_without_control},
    token_digest::TokenDigest,
    workspaces::{Workspace, WorkspaceStore},
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
    time::Duration,
};

/// Active `adm login agy` operation IDs so completion triggers a gateway recheck.
static AGY_LOGIN_OPERATIONS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

pub(crate) fn routes() -> Router<Arc<Api>> {
    let (get, post, put, delete) = (Method::GET, Method::POST, Method::PUT, Method::DELETE);
    Router::new()
        .route("/v1/provider-auth/providers", operator(&get, proxy))
        .route(
            "/v1/provider-auth/login",
            operator(&post, start_provider_login),
        )
        .route(
            "/v1/provider-auth/logout",
            operator(&post, log_out_of_provider),
        )
        .route(
            "/v1/provider-auth/login/{id}",
            operator(&delete, cancel_provider_login),
        )
        .route(
            "/v1/provider-auth/login/{id}/events",
            operator(&get, provider_login_events),
        )
        .route("/v1/provider-auth/login/{id}/reply", operator(&post, login))
        .route("/v1/repos/status", operator(&get, proxy))
        .route("/v1/repos/login", operator(&post, proxy))
        .route("/v1/repos/logout", operator(&post, log_out_of_github))
        .route("/v1/repos/check", operator(&post, proxy))
        .route("/v1/repos/create", operator(&post, proxy))
        .route("/v1/repos/login/{id}", operator(&delete, login))
        .route("/v1/repos/login/{id}/events", operator(&get, login))
        .route(
            "/v1/connectors",
            operator(&get, proxy).merge(operator(&post, proxy)),
        )
        .route("/v1/connectors/{id}", operator(&delete, connector))
        .route("/v1/connectors/{id}/access", operator(&post, connector))
        .route("/v1/connectors/{id}/logout", operator(&post, connector))
        .route(
            "/v1/connectors/{id}/sign-in",
            operator(&post, connector).merge(operator(&delete, connector)),
        )
        .route(
            "/v1/connectors/{id}/sign-in/complete",
            operator(&post, connector),
        )
        .route(
            "/v1/agents-file",
            operator(&get, proxy).merge(operator(&put, proxy)),
        )
        .route("/v1/infisical/status", operator(&get, proxy))
        .route("/v1/infisical/login", operator(&post, proxy))
        .route("/v1/infisical/logout", operator(&post, proxy))
        .route(
            "/v1/provider-auth/resolve",
            pod_without_control(&post, model_login),
        )
        .route(
            "/v1/provider-auth/catalog",
            pod_without_control(&post, provider_catalog),
        )
        // Claude Code's shared login (TASK-90): an access token, never the
        // refresh token. For bots too, because they run Claude.
        .route(
            "/v1/runtime/claude/credentials",
            pod_without_control(&post, claude_login),
        )
        .route(
            "/v1/runtime/connectors/catalog",
            pod_without_control(&post, connector_catalog),
        )
        .route(
            "/v1/runtime/connectors/token",
            pod_without_control(&post, connector_token),
        )
        .route("/v1/runtime/agents-file", pod(&get, agents_file))
        // The cluster's GitHub login goes only to coding Pods (their git, gh
        // and repositories sidecar share one Pod identity, TASK-111).
        .route("/v1/runtime/repos/token", pod(&get, github_login))
        .route("/v1/runtime/repos/rejected", pod(&post, github_login))
        // The installation's Infisical machine identity (TASK-138): short-lived
        // access tokens for coding Pods' shells; bots run no shells.
        .route("/v1/runtime/infisical/token", pod(&get, infisical_token))
}

// --- For the operator -----------------------------------------------------------------

fn proxy(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    pass_on(call)
}

/// A sign-in under way: only its ID may reach provider-auth's URL.
fn login(call: &Call) -> Answer<Value> {
    if uuid::Uuid::parse_str(call.id()).is_err() {
        return Err(NoSuchPath.into());
    }
    proxy(call)
}

fn start_provider_login(call: &Call) -> Answer<Value> {
    let is_agy = serde_json::from_slice::<Value>(call.body_as_sent())
        .ok()
        .is_some_and(|body| body["provider"] == AGY_PROVIDER);
    let (status, answer) = proxy(call)?;
    if is_agy
        && status == 202
        && let Some(op_id) = answer["operationId"].as_str()
    {
        AGY_LOGIN_OPERATIONS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(op_id.to_owned());
    }
    Ok((status, answer))
}

fn cancel_provider_login(call: &Call) -> Answer<Value> {
    if uuid::Uuid::parse_str(call.id()).is_err() {
        return Err(NoSuchPath.into());
    }
    AGY_LOGIN_OPERATIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(call.id());
    proxy(call)
}

fn provider_login_events(call: &Call) -> Answer<Value> {
    if uuid::Uuid::parse_str(call.id()).is_err() {
        return Err(NoSuchPath.into());
    }
    let (status, answer) = proxy(call)?;
    if status == 200 {
        let event_type = answer["event"]["type"].as_str();
        let done = answer["done"] == true || matches!(event_type, Some("complete" | "error"));
        if done {
            let was_agy = AGY_LOGIN_OPERATIONS
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(call.id());
            if was_agy && event_type == Some("complete") {
                crate::agy_gateway::recheck(call.cli(), "agy login");
            }
        }
    }
    Ok((status, answer))
}

fn log_out_of_provider(call: &Call) -> Answer<Value> {
    let is_agy = serde_json::from_slice::<Value>(call.body_as_sent())
        .ok()
        .is_some_and(|body| body["provider"] == AGY_PROVIDER);
    let (status, answer) = proxy(call)?;
    if status == 200 && is_agy {
        crate::agy_gateway::recheck(call.cli(), "agy logout");
    }
    Ok((status, answer))
}

/// One connector: only a connector's name may reach provider-auth's URL.
fn connector(call: &Call) -> Answer<Value> {
    if crate::connectors::validate_connector_name(call.id()).is_err() {
        return Err(NoSuchPath.into());
    }
    proxy(call)
}

fn log_out_of_github(call: &Call) -> Answer<Value> {
    let (status, answer) = proxy(call)?;
    if status == 200 {
        crate::registry_pull::remove_registry_pull_secrets(call.cli())?;
    }
    Ok((status, answer))
}

// --- For a workspace's Pod ------------------------------------------------------------

/// The workspace whose Pod is asking.
fn running_caller(call: &Call, store: &WorkspaceStore) -> Result<Workspace> {
    let caller = authorize_runtime_caller(call, store)?;
    ensure!(
        crate::workspace_power::has_running_pod(&caller.phase),
        "workspace lifecycle is not active for provider requests"
    );
    Ok(caller)
}

/// The same, for what only coding workspaces get: `what`, with its verb.
/// `runtime_http_error_status` finds the refusal's 403 by its words.
pub(crate) fn coding_caller(call: &Call, store: &WorkspaceStore, what: &str) -> Result<Workspace> {
    let caller = running_caller(call, store)?;
    ensure!(
        caller.role == "coding",
        "{what} restricted to coding workspaces"
    );
    Ok(caller)
}

const AGY_PROVIDER: &str = "agy";

fn provider_catalog(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    running_caller(call, &call.cli().store()?)?;
    let (status, mut answer) = pass_on(call)?;
    if let Some(providers) = answer.as_object_mut() {
        providers.remove(AGY_PROVIDER);
    }
    Ok((status, answer))
}

/// Unknown fields are let through, as for a connector's token.
#[derive(Deserialize)]
struct ModelLoginRequest {
    provider: String,
}

fn model_login(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    let caller = running_caller(call, &call.cli().store()?)?;
    let ModelLoginRequest { provider } = call.body()?;
    if provider == AGY_PROVIDER {
        return Err(Refusal::new(403, "PROVIDER_AUTH_FORBIDDEN")
            .because("the agy login is not available to workspaces".into())
            .into());
    }
    if caller.no_control {
        crate::no_control::refuse_other_login(&caller, &provider)?;
    }
    pass_on(call)
}

fn claude_login(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    let caller = running_caller(call, &call.cli().store()?)?;
    crate::no_control::refuse_other_login(&caller, crate::claude_agents::CLAUDE_HARNESS)?;
    pass_on_for_boot(call, &caller)
}

/// For what a Claude workspace's boot asks: it is told when provider-auth,
/// away now, is back (ADM-195).
fn pass_on_for_boot(call: &Call, caller: &Workspace) -> Answer<Value> {
    pass_on(call).inspect_err(|error| crate::turned_away::remember(call.cli(), caller, error))
}

fn for_coding_workspace(call: &Call, what: &str) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    coding_caller(call, &call.cli().store()?, what)?;
    pass_on(call)
}

fn agents_file(call: &Call) -> Answer<Value> {
    for_coding_workspace(call, "shared agents file is")
}

fn github_login(call: &Call) -> Answer<Value> {
    for_coding_workspace(call, "the GitHub login is")
}

fn infisical_token(call: &Call) -> Answer<Value> {
    for_coding_workspace(call, "the Infisical login is")
}

// A workspace sees and gets tokens for only its own connectors (TASK-230); one
// from before ADM-218 may have no list, which is all.

fn connector_catalog(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    let caller = running_caller(call, &call.cli().store()?)?;
    if let Some(own) = &caller.own_connector {
        // As provider-auth lists one, whose login is always there.
        return Ok((
            200,
            json!([{"name":own.name,"url":own.url,"revision":1,"signedIn":true}]),
        ));
    }
    crate::connectors::restrict_runtime_catalog(
        &caller.connectors,
        pass_on_for_boot(call, &caller)?,
    )
}

/// Unknown fields are let through: a workspace keeps the runner it was made with.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectorTokenRequest {
    name: String,
    /// The connector's server refused this one.
    #[serde(default)]
    rejected_token: Option<String>,
}

fn connector_token(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    let store = call.cli().store()?;
    let caller = running_caller(call, &store)?;
    // By the caller's own record: no name leads to another bot's token, nor to
    // an installation connector's.
    if let Some(own) = &caller.own_connector {
        let request: ConnectorTokenRequest = call.body()?;
        crate::connectors::require_runtime_connector(
            std::slice::from_ref(&own.name),
            &request.name,
        )?;
        let token = crate::bot_maker::connector_token(&store, &caller.id)?;
        let refused = |token: &String| {
            let rejected = request.rejected_token.as_deref();
            rejected.is_some_and(|rejected| TokenDigest::of(token).is_of(rejected))
        };
        return match token.filter(|token| !refused(token)) {
            Some(token) => Ok((200, json!({ "accessToken": token }))),
            None => Err(Refusal::new(401, "CONNECTOR_TOKEN_REFUSED")
                .because(format!(
                    "MCP connector {} refused this bot's token, and there is no other one: only the service that made this bot can fix that",
                    own.name
                ))
                .into()),
        };
    }
    if let Some(connectors) = &caller.connectors {
        let ConnectorTokenRequest { name, .. } = call.body()?;
        crate::connectors::require_runtime_connector(connectors, &name)?;
    }
    pass_on(call)
}

// --- Asking provider-auth -------------------------------------------------------------

/// It is away: it can't be reached, or it has no lifecycle owner to serve for.
/// Only this puts a workspace on the list in `turned_away.rs`, so a request that
/// provider-auth itself failed must never be one.
#[derive(Debug)]
pub(crate) struct ProviderAuthUnavailable;

impl std::fmt::Display for ProviderAuthUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("provider authentication authority is unavailable")
    }
}

impl std::error::Error for ProviderAuthUnavailable {}

/// Sends the request on as it came. Its body may hold a login, which only
/// provider-auth reads.
fn pass_on(call: &Call) -> Answer<Value> {
    proxy_provider_auth(call.method(), call.path_as_sent(), call.body_as_sent())
}

fn provider_auth_url() -> String {
    std::env::var("ADM_PROVIDER_AUTH_URL").unwrap_or_else(|_| "http://127.0.0.1:7434".to_owned())
}

/// Whether provider-auth is up and serves for this lifecycle. Asking also makes
/// it load for a new one.
pub(crate) fn provider_auth_answers() -> bool {
    reqwest::blocking::Client::new()
        .get(format!("{}/health", provider_auth_url()))
        .timeout(Duration::from_secs(5))
        .send()
        .is_ok_and(|response| response.status().is_success())
}

pub(crate) fn proxy_provider_auth(method: &Method, path: &str, body: &[u8]) -> Answer<Value> {
    // A login's events request waits for the user (device code, OAuth page),
    // so it has no timeout.
    let limit = (!path.ends_with("/events")).then_some(Duration::from_secs(30));
    let no_answer = |error: reqwest::Error| -> anyhow::Error {
        // Slow is not away: a login may hang at its provider.
        if error.is_timeout() && provider_auth_answers() {
            Refusal::new(504, "PROVIDER_AUTH_TIMEOUT")
                .because("provider authentication gave no answer within 30 s".into())
                .into()
        } else {
            ProviderAuthUnavailable.into()
        }
    };
    let response = reqwest::blocking::Client::builder()
        .timeout(limit)
        .build()?
        .request(method.clone(), format!("{}{path}", provider_auth_url()))
        .body(body.to_vec())
        .send()
        .map_err(no_answer)?;
    let status = response.status().as_u16();
    let bytes = response.bytes().map_err(no_answer)?;
    if status >= 500 {
        let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        if status == 503 && answer["status"] == "unavailable" {
            return Err(ProviderAuthUnavailable.into());
        }
        let message = match answer["error"]["message"].as_str() {
            Some(message) => message.to_owned(),
            None => format!("provider authentication failed with HTTP {status}"),
        };
        return Err(Refusal::new(status, "PROVIDER_AUTH_FAILED")
            .because(message)
            .into());
    }
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).context("decode provider authentication response")?
    };
    Ok((status, value))
}

/// Asks provider-auth for a Google access token for the `agy` gateway (ADM-393).
/// Never logs or quotes the access token or the raw response body in any error.
pub(crate) fn agy_access_token(refused_sha256: Option<&str>) -> Result<(String, u64)> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct TokenPayload {
        access_token: String,
        expires: u64,
    }
    let body = match refused_sha256 {
        Some(hash) => json!({ "refusedSha256": hash }),
        None => json!({}),
    };
    let no_answer = |_error: reqwest::Error| -> anyhow::Error { ProviderAuthUnavailable.into() };
    let response = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(65))
        .build()?
        .post(format!("{}/v1/agy/access-token", provider_auth_url()))
        .json(&body)
        .send()
        .map_err(no_answer)?;
    let status = response.status().as_u16();
    let bytes = response.bytes().map_err(no_answer)?;
    if status == 200 {
        let payload: TokenPayload = serde_json::from_slice(&bytes).map_err(|_| {
            Refusal::new(503, "AGY_TOKEN_UNAVAILABLE")
                .because("provider authentication returned an invalid response".into())
        })?;
        if payload.access_token.is_empty() || payload.expires == 0 {
            return Err(Refusal::new(503, "AGY_TOKEN_UNAVAILABLE")
                .because("provider authentication returned an empty Google access token".into())
                .into());
        }
        return Ok((payload.access_token, payload.expires));
    }
    if status == 401 {
        return Err(Refusal::new(403, "AGY_NOT_SIGNED_IN")
            .because("ADM is not signed in to Google: run adm login agy".into())
            .into());
    }
    if status == 503 {
        let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        if answer["status"] == "unavailable" {
            return Err(ProviderAuthUnavailable.into());
        }
        let message = answer["error"]["message"]
            .as_str()
            .unwrap_or("Google access token renewal is paused; try again shortly")
            .to_owned();
        return Err(Refusal::new(503, "PROVIDER_AUTH_FAILED")
            .because(message)
            .into());
    }
    if status == 400 {
        let answer: Value = serde_json::from_slice(&bytes).unwrap_or_default();
        if answer["error"]["message"]
            .as_str()
            .is_some_and(|message| message.contains("adm login agy"))
        {
            return Err(Refusal::new(403, "AGY_NOT_SIGNED_IN")
                .because("ADM is not signed in to Google: run adm login agy".into())
                .into());
        }
    }
    Err(Refusal::new(503, "AGY_TOKEN_UNAVAILABLE")
        .because(format!("provider authentication failed with HTTP {status}"))
        .into())
}
