//! The external MCP (TASK-238): Claude on any device runs the real `adm` CLI
//! in the cluster through `packages/external-mcp`, after the operator
//! approves its connector with `adm external-mcp approve CODE`.
//!
//! The server Deployment is stateless; every piece of OAuth state lives here,
//! in the lifecycle store, behind operator routes under `/v1/external-mcp/`:
//! registered clients, pending approvals (10 min), and grants. Only SHA-256
//! hashes of authorization codes, access and refresh tokens are stored; the
//! server hashes them before they reach the lifecycle. A refresh token works
//! once: using it rotates both tokens, and reusing a spent one revokes the
//! whole grant. The authorize page long-polls an approval here (no timers).
//!
//! The public URL Claude knows is ConfigMap `adm-external-mcp` (`url`) in the
//! lifecycle namespace; setup and update serve the external MCP only once it
//! is set (`setup_control_plane::external_mcp_resources`).
use crate::Cli;
use crate::lifecycle_http::{Answer, Api, Call, Refusal, operator, operator_as_sent};
use crate::workspaces::{WorkspaceStore, ensure_store_fence, now};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use base64::Engine;
use clap::Subcommand;
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const EXTERNAL_MCP_TABLES: &str = "CREATE TABLE IF NOT EXISTS external_mcp_clients(client_id TEXT PRIMARY KEY,client_name TEXT NOT NULL,redirect_uris TEXT NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS external_mcp_approvals(id TEXT PRIMARY KEY,user_code TEXT NOT NULL UNIQUE,client_id TEXT NOT NULL,redirect_uri TEXT NOT NULL,code_challenge TEXT NOT NULL,state TEXT,status TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,approved_at INTEGER,code_hash TEXT UNIQUE,code_expires_at INTEGER); CREATE TABLE IF NOT EXISTS external_mcp_grants(id TEXT PRIMARY KEY,client_id TEXT NOT NULL,approval_id TEXT NOT NULL,approved_at INTEGER NOT NULL,last_used_at INTEGER NOT NULL,access_hash TEXT NOT NULL UNIQUE,access_expires_at INTEGER NOT NULL,refresh_hash TEXT NOT NULL UNIQUE,revoked_at INTEGER); CREATE TABLE IF NOT EXISTS external_mcp_spent_refresh_tokens(refresh_hash TEXT PRIMARY KEY,grant_id TEXT NOT NULL);";

/// How long the authorize page's code can be approved.
pub const APPROVAL_SECONDS: u64 = 600;
/// How long an issued authorization code can be exchanged.
const AUTHORIZATION_CODE_SECONDS: u64 = 60;
pub const ACCESS_TOKEN_SECONDS: u64 = 3600;
/// The longest one approval long-poll waits; under Cloudflare's 100 s.
const LONGEST_APPROVAL_WAIT_SECONDS: u64 = 50;
/// Hosted Claude apps' one OAuth callback.
pub const CLAUDE_REDIRECT_URI: &str = "https://claude.ai/api/mcp/auth_callback";
/// No look-alike characters, so a code read off a phone is typed right.
const USER_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
pub const URL_CONFIG_MAP: &str = "adm-external-mcp";

/// Wakes approval long-polls whenever an approval changes.
static EXTERNAL_MCP_APPROVAL_SIGNAL: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());

fn notify_approval_changed() {
    let mut generation = EXTERNAL_MCP_APPROVAL_SIGNAL
        .0
        .lock()
        .expect("external MCP approval signal lock");
    *generation = generation.wrapping_add(1);
    EXTERNAL_MCP_APPROVAL_SIGNAL.1.notify_all();
}

#[derive(Subcommand, Debug)]
pub enum ExternalMcpAction {
    /// Set (or show) the public HTTPS URL Claude connects to, e.g. https://adm.example.com/mcp, and serve the external MCP there.
    Url { url: Option<String> },
    /// Approve the one-time code a Claude connector's sign-in page shows.
    Approve { code: String },
    /// List the connected MCP clients (grants): client, approved at, last used.
    Clients {
        /// Print the grants as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Revoke a connected client at once: its next MCP call gets 401.
    Revoke { id: String },
}

pub fn run(cli: &Cli, action: &ExternalMcpAction) -> Result<()> {
    match action {
        ExternalMcpAction::Url { url: None } => {
            match configured_url(cli)? {
                Some(url) => println!("{url}"),
                None => println!(
                    "The external MCP has no public URL; set one with adm external-mcp url https://HOST/mcp"
                ),
            }
            Ok(())
        }
        ExternalMcpAction::Url { url: Some(url) } => set_url(cli, url),
        ExternalMcpAction::Approve { code } => {
            let approved = cli.request_lifecycle(
                "POST",
                "/v1/external-mcp/approvals/approve",
                Some(&json!({"code":code})),
            )?;
            println!(
                "Approved {} (redirects to {}). Its sign-in page continues to Claude.",
                approved["clientName"].as_str().unwrap_or("the client"),
                approved["redirectHost"].as_str().unwrap_or("its callback"),
            );
            Ok(())
        }
        ExternalMcpAction::Clients { json } => {
            let grants = cli.request_lifecycle("GET", "/v1/external-mcp/grants", None)?;
            if *json {
                return crate::print_json(&grants);
            }
            let grants = grants.as_array().cloned().unwrap_or_default();
            if grants.is_empty() {
                println!("No connected MCP clients");
                return Ok(());
            }
            println!(
                "{:<32}  {:<24}  {:<20}  {:<20}",
                "ID", "CLIENT", "APPROVED", "LAST USED"
            );
            for grant in grants {
                println!(
                    "{:<32}  {:<24}  {:<20}  {:<20}",
                    grant["id"].as_str().unwrap_or(""),
                    grant["clientName"].as_str().unwrap_or(""),
                    utc(grant["approvedAt"].as_u64().unwrap_or(0)),
                    utc(grant["lastUsedAt"].as_u64().unwrap_or(0)),
                );
            }
            Ok(())
        }
        ExternalMcpAction::Revoke { id } => {
            let revoked =
                cli.request_lifecycle("DELETE", &format!("/v1/external-mcp/grants/{id}"), None)?;
            println!(
                "Revoked {} ({id}): its next MCP call gets 401.",
                revoked["clientName"].as_str().unwrap_or("the client")
            );
            Ok(())
        }
    }
}

pub(crate) fn utc(seconds: u64) -> String {
    let days = (seconds / 86_400) as i64;
    let rest = seconds % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}Z",
        rest / 3600,
        rest % 3600 / 60
    )
}

/// The URL as entered in Claude: `https://HOST[:PORT]/mcp`, nothing more.
pub fn validate_public_url(url: &str) -> Result<()> {
    let rest = url
        .strip_prefix("https://")
        .context("the external MCP URL must start with https:// (your tunnel provides HTTPS)")?;
    let (host, path) = rest
        .split_once('/')
        .context("the external MCP URL must end in /mcp, e.g. https://adm.example.com/mcp")?;
    ensure!(
        path == "mcp",
        "the external MCP URL must be https://HOST/mcp exactly as you enter it in Claude, with no other path, query or fragment"
    );
    ensure!(
        !host.is_empty()
            && host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':')),
        "invalid host in external MCP URL: {host:?}"
    );
    Ok(())
}

pub fn configured_url(cli: &Cli) -> Result<Option<String>> {
    let bytes = crate::workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "get",
            "configmap",
            URL_CONFIG_MAP,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the external MCP URL (ConfigMap adm-external-mcp)")?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(None);
    }
    let config_map: Value =
        serde_json::from_slice(&bytes).context("decode ConfigMap adm-external-mcp")?;
    Ok(config_map["data"]["url"]
        .as_str()
        .filter(|url| !url.is_empty())
        .map(str::to_owned))
}

fn set_url(cli: &Cli, url: &str) -> Result<()> {
    validate_public_url(url)?;
    crate::helm_install::refuse_if_helm_owns(
        cli,
        &format!("Set the chart's value externalMcp.url to {url} instead"),
    )?;
    // Refuses a client on another release than the cluster (426), whose
    // release files would otherwise reach the server's adm.
    cli.request_lifecycle("GET", "/v1/external-mcp/grants", None)?;
    let config_map = json!({
        "apiVersion":"v1","kind":"ConfigMap",
        "metadata":{"name":URL_CONFIG_MAP,"namespace":cli.lifecycle_namespace,"labels":{"app.kubernetes.io/part-of":"adm"}},
        "data":{"url":url},
    });
    crate::workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&config_map)?),
    )?;
    let image = crate::setup_control_plane::running_controller_image(cli)?;
    let resources = crate::setup_control_plane::external_mcp_resources(cli, &image)?
        .context("the external MCP URL was stored but cannot be read back")?;
    crate::workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(
            &json!({"apiVersion":"v1","kind":"List","items":resources}),
        )?),
    )?;
    crate::setup_control_plane::wait_for_external_mcp_rollout(cli)?;
    println!(
        "The external MCP serves {url}. Point your tunnel at http://adm-external-mcp.{}.svc.cluster.local:8080, add {url} in Claude as a custom connector, and approve the code its sign-in page shows with adm external-mcp approve CODE.",
        cli.lifecycle_namespace
    );
    Ok(())
}

/// Hosted Claude's callback, or a loopback callback on any port (Claude Code).
pub fn allowed_redirect_uri(uri: &str) -> bool {
    if uri == CLAUDE_REDIRECT_URI {
        return true;
    }
    loopback_parts(uri).is_some()
}

/// Host and path of a loopback `http://localhost|127.0.0.1[:port]/path`.
fn loopback_parts(uri: &str) -> Option<(&str, &str)> {
    let rest = uri.strip_prefix("http://")?;
    let slash = rest.find('/')?;
    let (authority, path) = rest.split_at(slash);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let valid_port = port.is_none_or(|port| {
        !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
    });
    (matches!(host, "localhost" | "127.0.0.1") && valid_port && !path.contains('#'))
        .then_some((host, path))
}

/// RFC 8252: a loopback redirect matches whatever port the client opened.
fn redirect_matches(registered: &str, requested: &str) -> bool {
    registered == requested
        || matches!(
            (loopback_parts(registered), loopback_parts(requested)),
            (Some(a), Some(b)) if a == b
        )
}

fn redirect_host(uri: &str) -> String {
    uri.split_once("://")
        .map(|(_, rest)| rest.split(['/', '?']).next().unwrap_or(rest))
        .unwrap_or(uri)
        .to_owned()
}

fn random_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn user_code() -> String {
    let random = ring::rand::SystemRandom::new();
    let mut bytes = [0u8; 8];
    ring::rand::SecureRandom::fill(&random, &mut bytes).expect("system randomness");
    bytes
        .iter()
        .map(|byte| USER_CODE_ALPHABET[*byte as usize % USER_CODE_ALPHABET.len()] as char)
        .collect()
}

fn shown_code(code: &str) -> String {
    format!("{}-{}", &code[..4], &code[4..])
}

fn pkce_matches(verifier: &str, challenge: &str) -> bool {
    let digest = ring::digest::digest(&ring::digest::SHA256, verifier.as_bytes());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest.as_ref()) == challenge
}

/// A SHA-256 hex digest: all the lifecycle ever sees of a code or token.
#[derive(Deserialize)]
#[serde(try_from = "String")]
struct Hash(String);

impl TryFrom<String> for Hash {
    type Error = &'static str;

    fn try_from(value: String) -> std::result::Result<Self, Self::Error> {
        if value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
            Ok(Self(value))
        } else {
            Err("a hash must be a SHA-256 hex digest")
        }
    }
}

fn refuse<T>(status: u16, code: &'static str, message: impl Into<String>) -> Result<T> {
    Err(Refusal::new(status, code).because(message.into()).into())
}

fn invalid_grant<T>(message: &str) -> Result<T> {
    refuse(400, "invalid_grant", message)
}

/// Only for the operator token, which the external MCP server has too. Requests
/// may have fields these don't know: the server is updated after the lifecycle.
pub(crate) fn routes() -> Router<Arc<Api>> {
    let (get, post, delete) = (Method::GET, Method::POST, Method::DELETE);
    let route = |rest: &str| format!("/v1/external-mcp/{rest}");
    Router::new()
        .route(
            &route("clients"),
            operator(&post, |call| {
                Ok((200, register_client(&mut fenced(call)?, &call.body()?)?))
            }),
        )
        .route(
            &route("clients/{id}"),
            operator(&get, |call| match client(&fenced(call)?, call.id())? {
                Some(client) => Ok((200, client)),
                None => refuse(404, "UNKNOWN_CLIENT", "unknown client_id"),
            }),
        )
        .route(
            &route("approvals"),
            operator(&post, |call| {
                Ok((200, create_approval(&mut fenced(call)?, &call.body()?)?))
            }),
        )
        .route(
            &route("approvals/approve"),
            operator(&post, |call| {
                Ok((200, approve(&mut fenced(call)?, &call.body()?)?))
            }),
        )
        .route(
            &route("approvals/{id}/wait"),
            operator_as_sent(&get, wait_route),
        )
        .route(
            &route("approvals/{id}/code"),
            operator(&post, |call| {
                Ok((
                    200,
                    issue_code(&mut fenced(call)?, call.id(), &call.body()?)?,
                ))
            }),
        )
        .route(&route("token"), operator(&post, token_route))
        .route(
            &route("verify"),
            operator(&post, |call| {
                Ok((200, verify(&mut fenced(call)?, &call.body()?)?))
            }),
        )
        .route(
            &route("grants"),
            operator(&get, |call| Ok((200, grants(&fenced(call)?)?))),
        )
        .route(
            &route("grants/{id}"),
            operator(&delete, |call| {
                Ok((200, revoke(&mut fenced(call)?, call.id())?))
            }),
        )
}

fn fenced(call: &Call) -> Result<WorkspaceStore> {
    call.cli().check_lifecycle_fence()?;
    call.cli().store()
}

/// `?seconds=N`: how long to wait at most.
fn wait_route(call: &Call) -> Answer<ApprovalStatus> {
    call.cli().check_lifecycle_fence()?;
    let seconds = call
        .path_as_sent()
        .split_once('?')
        .and_then(|(_, query)| {
            query
                .split('&')
                .find_map(|pair| pair.strip_prefix("seconds="))
        })
        .map(str::parse::<u64>)
        .transpose()
        .context("invalid external MCP request: seconds must be a number")?
        .unwrap_or(LONGEST_APPROVAL_WAIT_SECONDS)
        .min(LONGEST_APPROVAL_WAIT_SECONDS);
    let status = wait_for_approval(call.cli(), call.id(), Duration::from_secs(seconds))?;
    Ok((200, ApprovalStatus { status }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenRequest {
    /// Not an enum: OAuth has an error of its own for one it doesn't know.
    grant_type: String,
}

fn token_route(call: &Call) -> Answer<Granted> {
    let mut store = fenced(call)?;
    let TokenRequest { grant_type } = call.body()?;
    let granted = match grant_type.as_str() {
        "authorization_code" => redeem_code(&mut store, &call.body()?)?,
        "refresh_token" => refresh(&mut store, &call.body()?)?,
        other => {
            return refuse(
                400,
                "unsupported_grant_type",
                format!("unsupported grant type {other}"),
            );
        }
    };
    Ok((200, granted))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NewClient {
    client_name: Option<String>,
    /// As the client sent it: whatever is wrong with it is `invalid_redirect_uri`.
    #[serde(default)]
    redirect_uris: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Client {
    client_id: String,
    client_name: String,
    redirect_uris: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisteredClient {
    #[serde(flatten)]
    client: Client,
    created_at: u64,
}

fn register_client(store: &mut WorkspaceStore, request: &NewClient) -> Result<RegisteredClient> {
    let name = request
        .client_name
        .as_deref()
        .unwrap_or("MCP client")
        .trim()
        .to_owned();
    if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) {
        return refuse(
            400,
            "invalid_client_metadata",
            "client_name must be 1 to 100 printable characters",
        );
    }
    let uris = request
        .redirect_uris
        .as_array()
        .filter(|uris| !uris.is_empty() && uris.len() <= 5)
        .and_then(|uris| {
            uris.iter()
                .map(|uri| uri.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        });
    let Some(uris) = uris else {
        return refuse(
            400,
            "invalid_redirect_uri",
            "redirect_uris must list 1 to 5 URIs",
        );
    };
    if let Some(refused) = uris.iter().find(|uri| !allowed_redirect_uri(uri)) {
        eprintln!("adm external MCP refused a client registration redirecting to {refused:?}");
        return refuse(
            400,
            "invalid_redirect_uri",
            format!(
                "redirect URI {refused} is not allowed: only {CLAUDE_REDIRECT_URI} and loopback http://localhost or http://127.0.0.1 callbacks are"
            ),
        );
    }
    let id = random_id();
    let created_at = now();
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    transaction.execute(
        "INSERT INTO external_mcp_clients(client_id,client_name,redirect_uris,created_at) VALUES(?1,?2,?3,?4)",
        params![id, name, serde_json::to_string(&uris)?, created_at as i64],
    )?;
    transaction.commit()?;
    eprintln!("adm external MCP registered client {name:?} ({id})");
    Ok(RegisteredClient {
        client: Client {
            client_id: id,
            client_name: name,
            redirect_uris: uris,
        },
        created_at,
    })
}

fn client(store: &WorkspaceStore, id: &str) -> Result<Option<Client>> {
    store
        .connection
        .query_row(
            "SELECT client_name,redirect_uris FROM external_mcp_clients WHERE client_id=?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .map(|(name, uris)| {
            Ok(Client {
                client_id: id.to_owned(),
                client_name: name,
                redirect_uris: serde_json::from_str(&uris)?,
            })
        })
        .transpose()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalRequest {
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    state: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PendingApproval {
    approval_id: String,
    user_code: String,
    client_name: String,
    redirect_host: String,
    expires_at: u64,
}

fn create_approval(
    store: &mut WorkspaceStore,
    request: &ApprovalRequest,
) -> Result<PendingApproval> {
    let ApprovalRequest {
        client_id,
        redirect_uri,
        code_challenge: challenge,
        state,
    } = request;
    let Some(client) = client(store, client_id)? else {
        return refuse(400, "invalid_client", "unknown client_id");
    };
    let registered = client
        .redirect_uris
        .iter()
        .any(|uri| redirect_matches(uri, redirect_uri));
    if !registered || !allowed_redirect_uri(redirect_uri) {
        return refuse(
            400,
            "invalid_redirect_uri",
            "redirect_uri is not one this client registered",
        );
    }
    if challenge.len() != 43
        || !challenge
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return refuse(
            400,
            "invalid_request",
            "code_challenge must be an S256 PKCE challenge",
        );
    }
    if state.as_ref().is_some_and(|state| state.len() > 1024) {
        return refuse(400, "invalid_request", "state is too long");
    }
    let id = random_id();
    let created_at = now();
    let expires_at = created_at + APPROVAL_SECONDS;
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let mut code = user_code();
    // Codes are unique for good; retry the rare collision.
    while transaction
        .query_row(
            "SELECT 1 FROM external_mcp_approvals WHERE user_code=?1",
            [&code],
            |_| Ok(()),
        )
        .optional()?
        .is_some()
    {
        code = user_code();
    }
    transaction.execute(
        "INSERT INTO external_mcp_approvals(id,user_code,client_id,redirect_uri,code_challenge,state,status,created_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,'pending',?7,?8)",
        params![id, code, client_id, redirect_uri, challenge, state, created_at as i64, expires_at as i64],
    )?;
    transaction.commit()?;
    eprintln!(
        "adm external MCP approval {id} pending for client {} ({client_id}) redirecting to {}",
        Value::from(client.client_name.as_str()),
        redirect_host(redirect_uri)
    );
    Ok(PendingApproval {
        approval_id: id,
        user_code: shown_code(&code),
        client_name: client.client_name,
        redirect_host: redirect_host(redirect_uri),
        expires_at,
    })
}

#[derive(Deserialize)]
struct TypedCode {
    code: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Approved {
    approval_id: String,
    client_name: String,
    redirect_host: String,
}

fn approve(store: &mut WorkspaceStore, TypedCode { code: typed }: &TypedCode) -> Result<Approved> {
    let code = typed
        .chars()
        .filter(|c| !matches!(c, '-' | ' '))
        .collect::<String>()
        .to_ascii_uppercase();
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let found = transaction
        .query_row(
            "SELECT a.id,a.status,a.expires_at,c.client_name,a.redirect_uri FROM external_mcp_approvals a JOIN external_mcp_clients c ON c.client_id=a.client_id WHERE a.user_code=?1",
            [&code],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)? as u64, row.get::<_, String>(3)?, row.get::<_, String>(4)?)),
        )
        .optional()?;
    let Some((id, status, expires_at, client_name, redirect_uri)) = found else {
        return refuse(
            404,
            "UNKNOWN_APPROVAL_CODE",
            format!("no pending approval has code {typed}; check the code on the sign-in page"),
        );
    };
    if status != "pending" {
        return refuse(
            409,
            "APPROVAL_NOT_PENDING",
            format!("code {typed} was already approved"),
        );
    }
    if expires_at <= now() {
        return refuse(
            410,
            "APPROVAL_EXPIRED",
            format!("code {typed} expired; connect again from Claude for a new code"),
        );
    }
    transaction.execute(
        "UPDATE external_mcp_approvals SET status='approved',approved_at=?2 WHERE id=?1",
        params![id, now() as i64],
    )?;
    transaction.commit()?;
    notify_approval_changed();
    eprintln!("adm external MCP approval {id} approved for client {client_name:?}");
    Ok(Approved {
        approval_id: id,
        client_name,
        redirect_host: redirect_host(&redirect_uri),
    })
}

/// `pending`, `approved`, `expired`, or `redeemed` once its code was issued.
fn approval_status(store: &WorkspaceStore, id: &str) -> Result<Option<String>> {
    Ok(store
        .connection
        .query_row(
            "SELECT status,expires_at FROM external_mcp_approvals WHERE id=?1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)),
        )
        .optional()?
        .map(|(status, expires_at)| match status.as_str() {
            "pending" | "approved" if expires_at <= now() => "expired".to_owned(),
            "pending" | "approved" => status,
            _ => "redeemed".to_owned(),
        }))
}

#[derive(Serialize)]
struct ApprovalStatus {
    status: String,
}

/// Long-poll: answers when the approval leaves `pending`, expires, or after `wait`.
fn wait_for_approval(cli: &Cli, id: &str, wait: Duration) -> Result<String> {
    let deadline = Instant::now() + wait;
    loop {
        let generation = *EXTERNAL_MCP_APPROVAL_SIGNAL
            .0
            .lock()
            .expect("external MCP approval signal lock");
        let store = cli.store()?;
        let Some(status) = approval_status(&store, id)? else {
            return refuse(404, "UNKNOWN_APPROVAL", "unknown approval");
        };
        let expires_at = store.connection.query_row(
            "SELECT expires_at FROM external_mcp_approvals WHERE id=?1",
            [id],
            |row| row.get::<_, i64>(0),
        )? as u64;
        drop(store);
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_secs(expires_at.saturating_sub(now())));
        if status != "pending" || remaining.is_zero() {
            return Ok(if status == "pending" && expires_at <= now() {
                "expired".to_owned()
            } else {
                status
            });
        }
        let guard = EXTERNAL_MCP_APPROVAL_SIGNAL
            .0
            .lock()
            .expect("external MCP approval signal lock");
        if *guard != generation {
            continue;
        }
        let _ = EXTERNAL_MCP_APPROVAL_SIGNAL
            .1
            .wait_timeout(guard, remaining)
            .expect("external MCP approval signal wait");
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssuedCode {
    code_hash: Hash,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Redirect {
    redirect_uri: String,
    state: Option<String>,
}

fn issue_code(
    store: &mut WorkspaceStore,
    id: &str,
    IssuedCode {
        code_hash: Hash(code_hash),
    }: &IssuedCode,
) -> Result<Redirect> {
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let found = transaction
        .query_row(
            "SELECT status,expires_at,redirect_uri,state FROM external_mcp_approvals WHERE id=?1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? as u64,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    let Some((status, expires_at, redirect_uri, state)) = found else {
        return refuse(404, "UNKNOWN_APPROVAL", "unknown approval");
    };
    if expires_at <= now() {
        return refuse(410, "APPROVAL_EXPIRED", "the approval expired");
    }
    if status != "approved" {
        return refuse(
            409,
            "APPROVAL_NOT_APPROVED",
            format!("the approval is {status}, not approved"),
        );
    }
    transaction.execute(
        "UPDATE external_mcp_approvals SET status='issued',code_hash=?2,code_expires_at=?3 WHERE id=?1",
        params![id, code_hash, (now() + AUTHORIZATION_CODE_SECONDS) as i64],
    )?;
    transaction.commit()?;
    notify_approval_changed();
    Ok(Redirect {
        redirect_uri,
        state,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Redemption {
    code_hash: Hash,
    client_id: String,
    redirect_uri: String,
    code_verifier: String,
    access_hash: Hash,
    refresh_hash: Hash,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Granted {
    grant_id: String,
    expires_in: u64,
}

impl Granted {
    fn new(grant_id: String) -> Self {
        Self {
            grant_id,
            expires_in: ACCESS_TOKEN_SECONDS,
        }
    }
}

fn redeem_code(store: &mut WorkspaceStore, request: &Redemption) -> Result<Granted> {
    let Redemption {
        code_hash: Hash(code_hash),
        client_id,
        redirect_uri,
        code_verifier: verifier,
        access_hash: Hash(access_hash),
        refresh_hash: Hash(refresh_hash),
    } = request;
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let found = transaction
        .query_row(
            "SELECT id,status,client_id,redirect_uri,code_challenge,code_expires_at,approved_at FROM external_mcp_approvals WHERE code_hash=?1",
            [code_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<i64>>(5)?.unwrap_or(0) as u64,
                    row.get::<_, Option<i64>>(6)?.unwrap_or(0) as u64,
                ))
            },
        )
        .optional()?;
    let Some((
        approval_id,
        status,
        approved_client,
        approved_redirect,
        challenge,
        code_expires,
        approved_at,
    )) = found
    else {
        return invalid_grant("unknown authorization code");
    };
    if status == "used" {
        // A replayed code: whatever it was exchanged for is revoked too.
        transaction.execute(
            "UPDATE external_mcp_grants SET revoked_at=?2 WHERE approval_id=?1 AND revoked_at IS NULL",
            params![approval_id, now() as i64],
        )?;
        transaction.commit()?;
        eprintln!(
            "adm external MCP authorization code of approval {approval_id} was reused; its grant is revoked"
        );
        return invalid_grant("authorization code was already used");
    }
    // One attempt per code, whatever its outcome.
    transaction.execute(
        "UPDATE external_mcp_approvals SET status='used' WHERE id=?1",
        [&approval_id],
    )?;
    let refusal = if code_expires <= now() {
        Some("authorization code expired")
    } else if approved_client != *client_id {
        Some("authorization code was issued to another client")
    } else if approved_redirect != *redirect_uri {
        Some("redirect_uri does not match the authorization request")
    } else if !pkce_matches(verifier, &challenge) {
        Some("code_verifier does not match the code challenge")
    } else {
        None
    };
    if let Some(refusal) = refusal {
        transaction.commit()?;
        eprintln!(
            "adm external MCP refused a token exchange for approval {approval_id}: {refusal}"
        );
        return invalid_grant(refusal);
    }
    let grant_id = random_id();
    let issued = now();
    transaction.execute(
        "INSERT INTO external_mcp_grants(id,client_id,approval_id,approved_at,last_used_at,access_hash,access_expires_at,refresh_hash) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![grant_id, client_id, approval_id, approved_at as i64, issued as i64, access_hash, (issued + ACCESS_TOKEN_SECONDS) as i64, refresh_hash],
    )?;
    transaction.commit()?;
    eprintln!("adm external MCP granted {grant_id} to client {client_id}");
    Ok(Granted::new(grant_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rotation {
    refresh_hash: Hash,
    client_id: String,
    access_hash: Hash,
    new_refresh_hash: Hash,
}

fn refresh(store: &mut WorkspaceStore, request: &Rotation) -> Result<Granted> {
    let Rotation {
        refresh_hash: Hash(refresh_hash),
        client_id,
        access_hash: Hash(access_hash),
        new_refresh_hash: Hash(new_refresh_hash),
    } = request;
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let current = transaction
        .query_row(
            "SELECT id,client_id FROM external_mcp_grants WHERE refresh_hash=?1 AND revoked_at IS NULL",
            [refresh_hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    if let Some((grant_id, granted_client)) = current {
        if granted_client != *client_id {
            return invalid_grant("refresh token was issued to another client");
        }
        let issued = now();
        transaction.execute(
            "INSERT INTO external_mcp_spent_refresh_tokens(refresh_hash,grant_id) VALUES(?1,?2)",
            params![refresh_hash, grant_id],
        )?;
        transaction.execute(
            "UPDATE external_mcp_grants SET access_hash=?2,access_expires_at=?3,refresh_hash=?4,last_used_at=?5 WHERE id=?1",
            params![grant_id, access_hash, (issued + ACCESS_TOKEN_SECONDS) as i64, new_refresh_hash, issued as i64],
        )?;
        transaction.commit()?;
        return Ok(Granted::new(grant_id));
    }
    let spent = transaction
        .query_row(
            "SELECT grant_id FROM external_mcp_spent_refresh_tokens WHERE refresh_hash=?1",
            [refresh_hash],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(grant_id) = spent {
        transaction.execute(
            "UPDATE external_mcp_grants SET revoked_at=?2 WHERE id=?1 AND revoked_at IS NULL",
            params![grant_id, now() as i64],
        )?;
        transaction.commit()?;
        eprintln!("adm external MCP grant {grant_id} revoked: a spent refresh token was reused");
        return invalid_grant(
            "refresh token was already used; the grant is revoked, connect again",
        );
    }
    invalid_grant("unknown or revoked refresh token")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PresentedToken {
    access_hash: Hash,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Verified {
    grant_id: String,
    client_id: String,
    client_name: String,
}

fn verify(
    store: &mut WorkspaceStore,
    PresentedToken {
        access_hash: Hash(access_hash),
    }: &PresentedToken,
) -> Result<Verified> {
    let found = store
        .connection
        .query_row(
            "SELECT g.id,g.client_id,c.client_name,g.access_expires_at,g.revoked_at FROM external_mcp_grants g JOIN external_mcp_clients c ON c.client_id=g.client_id WHERE g.access_hash=?1",
            [access_hash],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)? as u64,
                    row.get::<_, Option<i64>>(4)?,
                ))
            },
        )
        .optional()?;
    let refusal = match &found {
        None => "unknown access token",
        Some((_, _, _, _, Some(_))) => "the grant was revoked",
        Some((_, _, _, expires_at, None)) if *expires_at <= now() => "access token expired",
        Some(_) => "",
    };
    if !refusal.is_empty() {
        return refuse(403, "EXTERNAL_MCP_TOKEN_INVALID", refusal);
    }
    let (grant_id, client_id, client_name, _, _) = found.expect("checked above");
    store.connection.execute(
        "UPDATE external_mcp_grants SET last_used_at=?2 WHERE id=?1",
        params![grant_id, now() as i64],
    )?;
    Ok(Verified {
        grant_id,
        client_id,
        client_name,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    id: String,
    client_id: String,
    client_name: String,
    approved_at: i64,
    last_used_at: i64,
}

fn grants(store: &WorkspaceStore) -> Result<Vec<Grant>> {
    let mut statement = store.connection.prepare(
        "SELECT g.id,g.client_id,c.client_name,g.approved_at,g.last_used_at FROM external_mcp_grants g JOIN external_mcp_clients c ON c.client_id=g.client_id WHERE g.revoked_at IS NULL ORDER BY g.approved_at,g.id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(Grant {
            id: row.get(0)?,
            client_id: row.get(1)?,
            client_name: row.get(2)?,
            approved_at: row.get(3)?,
            last_used_at: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Revoked {
    id: String,
    client_name: String,
    revoked: bool,
}

fn revoke(store: &mut WorkspaceStore, id: &str) -> Result<Revoked> {
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    ensure_store_fence(&transaction, store.fencing_token)?;
    let name = transaction
        .query_row(
            "SELECT c.client_name FROM external_mcp_grants g JOIN external_mcp_clients c ON c.client_id=g.client_id WHERE g.id=?1 AND g.revoked_at IS NULL",
            [id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(name) = name else {
        return refuse(
            404,
            "UNKNOWN_GRANT",
            format!("no connected MCP client has ID {id}; list them with adm external-mcp clients"),
        );
    };
    transaction.execute(
        "UPDATE external_mcp_grants SET revoked_at=?2 WHERE id=?1",
        params![id, now() as i64],
    )?;
    transaction.commit()?;
    eprintln!("adm external MCP grant {id} ({name:?}) revoked by the operator");
    Ok(Revoked {
        id: id.to_owned(),
        client_name: name,
        revoked: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_claude_and_loopback_redirects_are_allowed() {
        assert!(allowed_redirect_uri(CLAUDE_REDIRECT_URI));
        assert!(allowed_redirect_uri("http://localhost/callback"));
        assert!(allowed_redirect_uri("http://127.0.0.1:43123/callback"));
        for refused in [
            "https://claude.ai/api/mcp/auth_callback/x",
            "http://claude.ai/api/mcp/auth_callback",
            "http://localhost.evil.example/callback",
            "http://127.0.0.1@evil.example/callback",
            "http://localhost:80x/callback",
            "http://localhost",
            "https://localhost/callback",
        ] {
            assert!(!allowed_redirect_uri(refused), "{refused}");
        }
        assert!(redirect_matches(
            "http://localhost/callback",
            "http://localhost:50123/callback"
        ));
        assert!(!redirect_matches(
            "http://localhost/callback",
            "http://localhost:50123/other"
        ));
    }

    #[test]
    fn public_urls_are_https_mcp_endpoints() {
        validate_public_url("https://adm.example.com/mcp").unwrap();
        validate_public_url("https://adm.example.com:8443/mcp").unwrap();
        for refused in [
            "http://adm.example.com/mcp",
            "https://adm.example.com",
            "https://adm.example.com/",
            "https://adm.example.com/mcp/",
            "https://adm.example.com/mcp?x=1",
            "https://user@adm.example.com/mcp",
        ] {
            assert!(validate_public_url(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn utc_renders_unix_seconds() {
        assert_eq!(utc(0), "1970-01-01 00:00Z");
        assert_eq!(utc(1_765_459_800), "2025-12-11 13:30Z");
    }

    /// A token request that the server gave up on can still succeed here, and
    /// then the client's refresh token is spent for nothing (ADM-233).
    #[test]
    fn the_server_waits_for_a_token_longer_than_the_database_can_hold_it_up() {
        let server = include_str!("../packages/external-mcp/src/oauth.ts");
        let limit = server
            .lines()
            .find_map(|line| {
                line.strip_prefix("const TOKEN_TIMEOUT_MS = ")?
                    .strip_suffix(';')
            })
            .expect("TOKEN_TIMEOUT_MS in oauth.ts")
            .replace('_', "");
        let limit = Duration::from_millis(limit.parse().unwrap());
        // Opening the store and the token's own change, and time for the rest.
        let longest = 2 * crate::workspaces::BUSY_TIMEOUT + Duration::from_secs(5);
        assert!(
            limit >= longest,
            "the external MCP server gives up on a token after {limit:?}, but the lifecycle can take {longest:?}: raise TOKEN_TIMEOUT_MS"
        );
    }

    thread_local! {
        /// Another connection's write, held open until the code under test
        /// has to wait for it.
        static HELD_WRITE: std::cell::RefCell<Option<rusqlite::Connection>> =
            const { std::cell::RefCell::new(None) };
    }

    fn request<T: serde::de::DeserializeOwned>(body: Value) -> T {
        serde_json::from_value(body).unwrap()
    }

    fn answer(answer: impl Serialize) -> Result<Value> {
        Ok(serde_json::to_value(answer)?)
    }

    /// Runs `change` while another connection holds a write, which commits
    /// only when SQLite tells `change` to wait. A transaction that reads
    /// before it asks for the write lock is never told to wait: SQLite fails
    /// its first write at once (ADM-229).
    fn during_another_write(
        directory: &std::path::Path,
        store: &mut WorkspaceStore,
        change: impl FnOnce(&mut WorkspaceStore) -> Result<Value>,
    ) -> Result<Value> {
        let other = rusqlite::Connection::open(directory.join("workspaces.sqlite")).unwrap();
        other
            .execute_batch(
                "BEGIN IMMEDIATE; UPDATE lifecycle_owner SET fencing_token=fencing_token;",
            )
            .unwrap();
        HELD_WRITE.set(Some(other));
        store
            .connection
            .busy_handler(Some(|_| {
                HELD_WRITE
                    .take()
                    .is_some_and(|other| other.execute_batch("COMMIT").is_ok())
            }))
            .unwrap();
        let answer = change(store);
        assert!(HELD_WRITE.take().is_none(), "the change never had to wait");
        answer
    }

    #[test]
    fn every_oauth_change_waits_for_another_write_instead_of_failing() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = WorkspaceStore::open(directory.path()).unwrap();
        let mut run = |change: &dyn Fn(&mut WorkspaceStore) -> Result<Value>| {
            during_another_write(directory.path(), &mut store, change)
        };
        let hash = |digit: &str| digit.repeat(64);
        // RFC 7636's example pair.
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

        let client = run(&|store| {
            answer(register_client(
                store,
                &request(json!({"clientName":"Claude","redirectUris":[CLAUDE_REDIRECT_URI]})),
            )?)
        })
        .unwrap();
        let mut connect = |code_hash: &str, access: &str, refresh_hash: &str| -> String {
            let approval = run(&|store| {
                answer(create_approval(store,
                    &request(json!({"clientId":client["clientId"],"redirectUri":CLAUDE_REDIRECT_URI,"codeChallenge":challenge})))?)
            }).unwrap();
            run(&|store| {
                answer(approve(
                    store,
                    &request(json!({"code":approval["userCode"]})),
                )?)
            })
            .unwrap();
            run(&|store| {
                answer(issue_code(
                    store,
                    approval["approvalId"].as_str().unwrap(),
                    &request(json!({"codeHash":code_hash})),
                )?)
            })
            .unwrap();
            let granted = run(&|store| {
                answer(redeem_code(store,
                    &request(json!({"codeHash":code_hash,"clientId":client["clientId"],"redirectUri":CLAUDE_REDIRECT_URI,"codeVerifier":verifier,"accessHash":access,"refreshHash":refresh_hash})))?)
            }).unwrap();
            granted["grantId"].as_str().unwrap().to_owned()
        };
        connect(&hash("1"), &hash("2"), &hash("3"));
        let second = connect(&hash("4"), &hash("5"), &hash("6"));

        let rotate = |store: &mut WorkspaceStore| {
            answer(refresh(
                store,
                &request(
                    json!({"refreshHash":hash("3"),"clientId":client["clientId"],"accessHash":hash("7"),"newRefreshHash":hash("8")}),
                ),
            )?)
        };
        run(&rotate).unwrap();
        // The same token again: the whole grant goes, its new tokens too.
        assert_eq!(
            run(&rotate).unwrap_err().downcast::<Refusal>().unwrap(),
            Refusal::new(400, "invalid_grant").because(
                "refresh token was already used; the grant is revoked, connect again".into()
            )
        );

        run(&|store| answer(revoke(store, &second)?)).unwrap();
        assert!(grants(&store).unwrap().is_empty());
        let refused = verify(&mut store, &request(json!({"accessHash":hash("7")})))
            .err()
            .unwrap();
        assert_eq!(
            refused.downcast::<Refusal>().unwrap(),
            Refusal::new(403, "EXTERNAL_MCP_TOKEN_INVALID").because("the grant was revoked".into())
        );
    }
}
