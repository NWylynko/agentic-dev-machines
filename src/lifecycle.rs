//! Durable lifecycle operation receipts shared by CLI, bots, and Herdr.

use crate::token_digest::TokenDigest;
use crate::workspaces::{Workspace, WorkspaceStore};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{IpAddr, TcpListener, TcpStream},
    sync::{Arc, Condvar, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

/// Bound on collecting every runtime's activity for one directory read. Healthy
/// reads take ~0.25 s live, so one hung runtime delays a list by at most this.
const RUNTIME_STATUS_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_RUNTIME_STATUS_BYTES: u64 = 64 * 1024;
const UPDATE_MAINTENANCE_SECONDS: u64 = 300;
const UPDATE_MAINTENANCE_ACK_TIMEOUT: Duration = Duration::from_secs(25);
static RUNTIME_MAINTENANCE_SIGNAL: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());
pub const INSTALLATION_GUIDE: &str = "https://github.com/NWylynko/agentic-dev-machines/blob/main/docs/installation.md#in-cluster-lifecycle-owner";

pub fn setup_guidance(cli: &crate::Cli) -> String {
    format!(
        "Run `adm setup` to install the controller and configure its supervised connection. For manual installations, check the adm-lifecycle Deployment and Service in namespace {}. Manifest: {} (targets adm-system; adapt it for a custom namespace). For the default local endpoint, supervise `kubectl -n {} port-forward service/adm-lifecycle 7433:7433`. Manual authentication uses ADM_LIFECYCLE_URL and ADM_LIFECYCLE_TOKEN_FILE. Installation: {INSTALLATION_GUIDE}",
        cli.lifecycle_namespace,
        cli.project_dir
            .join("deploy/lifecycle/control-plane.yaml")
            .display(),
        cli.lifecycle_namespace,
    )
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OperationRequest {
    Create {
        #[serde(rename = "operationId")]
        operation_id: String,
        spec: Box<CreateIntent>,
    },
    Delete {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
    },
    Update {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        image: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace_image: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        repositories_image: Option<String>,
        /// The client's workspace timezone; absent keeps the workspace's own.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timezone: Option<String>,
    },
    /// Scales it to 0 once its agent's work is done, or at once with `force`
    /// (ADM-68, `src/workspace_power.rs`).
    Stop {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        #[serde(default)]
        force: bool,
        /// The lifecycle's own stop of an idle agent (ADM-198); never
        /// accepted from a caller.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        idle: bool,
    },
    Start {
        #[serde(rename = "operationId")]
        operation_id: String,
        #[serde(rename = "workspaceId")]
        workspace_id: String,
        /// Delivered once it is ready.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt: Option<crate::workspace_power::WaitingPrompt>,
    },
}

/// Caller-owned creation choices only. Identity, namespace, phase, timestamps,
/// and error state are always allocated by the lifecycle owner.
///
/// Unknown fields are collected, not refused, so a request stored by an older
/// release still loads (TASK-95); `request_from_json` refuses them on the API.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CreateIntent {
    pub name: String,
    pub role: String,
    pub image: String,
    #[serde(default = "crate::workspaces::default_workspace_image")]
    pub workspace_image: String,
    #[serde(default = "crate::workspaces::default_repositories_image")]
    pub repositories_image: String,
    pub storage_class: String,
    pub storage_size: String,
    pub cpu: String,
    pub memory: String,
    pub agent_enabled: bool,
    #[serde(default)]
    pub allow_node_local_storage: bool,
    pub repositories: bool,
    /// Accepted and ignored: callers before the repository registry sent a
    /// per-workspace catalog (TASK-112).
    #[serde(default, rename = "catalog", skip_serializing)]
    pub ignored_catalog: Option<Value>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default = "default_cwd")]
    pub cwd: String,
    pub model: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default)]
    pub credential_env: Vec<crate::workspaces::CredentialEnvRef>,
    #[serde(default)]
    pub herdr_space: Option<String>,
    /// The managing bot. Operators may name it; admission stores its immutable
    /// ID (`resolve_create_manager`), and a bot's createAgent always names itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager: Option<String>,
    /// `pi` (default) or `claude`: which agent works in the workspace (TASK-141).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// A Claude Code agent's initial task (TASK-141).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// A Claude Code agent's effort level (TASK-312); admission fills it from
    /// default-claude-effort and refuses it for other harnesses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The installation MCP connectors this workspace gets (`adm create
    /// --mcp`, TASK-230), exactly; none asks for the default ones (ADM-218).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connectors: Option<Vec<String>>,
    /// Connectors to add to the default ones (`adm create --with-mcp`, ADM-218).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub with_connectors: Option<Vec<String>>,
    /// What admission gave the workspace (`connectors::admit_create_connectors`).
    /// Never part of the request, so sending a create again after the defaults
    /// changed is still the same request.
    #[serde(skip)]
    pub admitted_connectors: Option<Vec<String>>,
    /// The Tracker ticket a coding agent works on; its project and priority
    /// place the agent in Kueue's line (ADM-184).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// Starts outside the agent queue (`adm create --skip-queue`, ADM-197);
    /// refused from a bot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skip_queue: bool,
    #[serde(flatten, skip_serializing)]
    pub unknown_fields: serde_json::Map<String, Value>,
}

fn default_cwd() -> String {
    "/repos".into()
}

impl CreateIntent {
    pub fn from_workspace(workspace: &Workspace) -> Self {
        Self {
            name: workspace.name.clone(),
            role: workspace.role.clone(),
            image: workspace.image.clone(),
            workspace_image: workspace.workspace_image.clone(),
            repositories_image: workspace.repositories_image.clone(),
            storage_class: workspace.storage_class.clone(),
            storage_size: workspace.storage_size.clone(),
            cpu: workspace.cpu.clone(),
            memory: workspace.memory.clone(),
            agent_enabled: workspace.agent_enabled,
            allow_node_local_storage: workspace.allow_node_local_storage,
            repositories: workspace.repositories,
            ignored_catalog: None,
            repository: workspace.repository.clone(),
            branch: workspace.branch.clone(),
            base: workspace.base.clone(),
            cwd: workspace.cwd.clone(),
            model: workspace.model.clone(),
            timezone: workspace.timezone.clone(),
            credential_env: workspace.credential_env.clone(),
            herdr_space: workspace.herdr_space.clone(),
            manager: workspace.manager.clone(),
            harness: workspace.harness.clone(),
            prompt: workspace.prompt.clone(),
            effort: workspace.effort.clone(),
            connectors: workspace.connectors.clone(),
            with_connectors: None,
            admitted_connectors: None,
            ticket: workspace.ticket.clone(),
            skip_queue: workspace.skip_queue,
            unknown_fields: serde_json::Map::new(),
        }
    }

    pub(crate) fn allocate(self, operation_id: &str) -> Result<Workspace> {
        crate::workspaces::validate_name(&self.name)?;
        let harness = crate::claude_agents::admit_harness(self.harness, &self.prompt)?;
        let agent_enabled = harness.as_deref() != Some(crate::claude_agents::NO_AGENT_HARNESS);
        // None on a workspace means every connector, so never store it here.
        let connectors = self
            .admitted_connectors
            .context("create was not given its MCP connectors at admission")?;
        ensure!(
            self.role == "coding" || self.manager.is_none(),
            "only coding workspaces have a manager bot"
        );
        ensure!(
            self.role == "coding" || self.role == "bot",
            "role must be coding or bot"
        );
        ensure!(
            self.role != "bot" || !self.repositories,
            "repositories are only supported for coding workspaces"
        );
        if let Some(ticket) = &self.ticket {
            ensure!(
                self.role == "coding",
                "a ticket is only for coding agents; bots don't wait in the agent queue"
            );
            crate::agent_queue::validate_ticket(ticket)?;
        }
        ensure!(
            self.role == "coding" || !self.skip_queue,
            "--skip-queue is only for coding workspaces; bots don't wait in the agent queue"
        );
        if let Some(repository) = &self.repository {
            ensure!(
                self.role == "coding",
                "repository is only supported for coding workspaces"
            );
            crate::workspaces::validate_repository_ref(repository)?;
        }
        crate::workspaces::validate_repository_selection(
            self.repository.as_deref(),
            self.branch.as_deref(),
            self.base.as_deref(),
        )?;
        let mut credential_names = std::collections::HashSet::new();
        for reference in &self.credential_env {
            ensure!(
                !reference.name.is_empty()
                    && reference.name.as_bytes()[0].is_ascii_uppercase()
                    && reference.name.bytes().all(|byte| byte.is_ascii_uppercase()
                        || byte.is_ascii_digit()
                        || byte == b'_'),
                "credential environment name must be a valid uppercase environment variable"
            );
            ensure!(
                !reference.secret_name.is_empty()
                    && reference.secret_name.len() <= 63
                    && reference
                        .secret_name
                        .bytes()
                        .all(|byte| byte.is_ascii_lowercase()
                            || byte.is_ascii_digit()
                            || byte == b'-')
                    && reference.secret_name.as_bytes()[0].is_ascii_lowercase()
                    && reference.secret_name.as_bytes()[reference.secret_name.len() - 1]
                        .is_ascii_alphanumeric(),
                "credential Secret name must be a lowercase DNS name"
            );
            ensure!(
                !reference.key.is_empty()
                    && reference
                        .key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)),
                "credential Secret key is invalid"
            );
            ensure!(
                credential_names.insert(&reference.name),
                "each credential environment name may be specified only once"
            );
        }
        ensure!(self.agent_enabled, "workspace agents are always enabled");
        let expected_cwd = self
            .repository
            .as_ref()
            .map_or("/repos".to_owned(), |repository| {
                format!("/repos/{repository}")
            });
        ensure!(
            self.cwd == expected_cwd,
            "cwd must match the selected repository or /repos"
        );
        ensure!(
            !self.repositories || (self.role == "coding" && self.repository.is_none()),
            "the repositories sidecar is only supported for coding workspaces without --repo"
        );
        ensure!(
            !self.image.trim().is_empty()
                && !self.workspace_image.trim().is_empty()
                && !self.repositories_image.trim().is_empty()
                && !self.storage_size.trim().is_empty()
                && !self.cpu.trim().is_empty()
                && !self.memory.trim().is_empty(),
            "image and resource values must be non-empty"
        );
        ensure!(
            self.role != "coding" || !self.storage_class.is_empty(),
            "coding workspaces need a StorageClass"
        );
        ensure!(
            self.model.as_ref().is_none_or(|model| model["provider"]
                .as_str()
                .is_some_and(|s| !s.is_empty())
                && model["id"].as_str().is_some_and(|s| !s.is_empty())),
            "model must contain provider and id"
        );
        if let Some(timezone) = &self.timezone {
            crate::setup::validate_timezone(timezone)?;
        }
        ensure!(
            self.model.as_ref().is_none_or(|model| {
                model.as_object().is_some_and(|model| {
                    model.len() == 2 && model.contains_key("provider") && model.contains_key("id")
                })
            }),
            "model accepts only provider and id"
        );
        let id = uuid::Uuid::new_v4().simple().to_string();
        Ok(Workspace {
            id: id.clone(),
            name: self.name,
            role: self.role,
            namespace: format!("adm-{}", &id[..16]),
            phase: "provisioning".into(),
            creation_operation_id: Some(operation_id.to_owned()),
            deletion_operation_id: None,
            runtime_status: None,
            image: self.image,
            workspace_image: self.workspace_image,
            repositories_image: self.repositories_image,
            storage_class: self.storage_class,
            storage_size: self.storage_size,
            cpu: self.cpu,
            memory: self.memory,
            agent_enabled,
            allow_node_local_storage: self.allow_node_local_storage,
            repositories: self.repositories,
            repository_bases: None,
            repository: self.repository,
            branch: self.branch,
            base: self.base,
            cwd: self.cwd,
            model: self.model,
            timezone: self.timezone,
            credential_env: self.credential_env,
            herdr_space: self.herdr_space,
            manager: self.manager,
            previous_managers: Vec::new(),
            harness,
            prompt: self.prompt,
            effort: self.effort,
            connectors: Some(connectors),
            ticket: self.ticket,
            skip_queue: self.skip_queue,
            queue: None,
            stopped_at: None,
            stop_operation_id: None,
            stop_scaling: false,
            idle_stop: false,
            waiting_prompts: 0,
            created_at: crate::workspaces::now(),
            last_error: None,
        })
    }
}

impl OperationRequest {
    pub fn operation_id(&self) -> &str {
        match self {
            Self::Create { operation_id, .. }
            | Self::Delete { operation_id, .. }
            | Self::Update { operation_id, .. }
            | Self::Stop { operation_id, .. }
            | Self::Start { operation_id, .. } => operation_id,
        }
    }

    pub fn workspace_id(&self) -> Option<&str> {
        match self {
            Self::Create { .. } => None,
            Self::Delete { workspace_id, .. }
            | Self::Update { workspace_id, .. }
            | Self::Stop { workspace_id, .. }
            | Self::Start { workspace_id, .. } => Some(workspace_id),
        }
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Create { .. } => "create",
            Self::Delete { .. } => "delete",
            Self::Update { .. } => "update",
            Self::Stop { .. } => "stop",
            Self::Start { .. } => "start",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationReceipt {
    pub operation_id: String,
    pub kind: String,
    pub status: String,
    pub workspace_id: String,
    pub accepted_at: u64,
    pub updated_at: u64,
    pub stage: Option<String>,
    pub last_error: Option<String>,
    pub timings: Value,
    pub fencing_token: u64,
    /// Older updates of the same workspace this update replaced (TASK-163).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supersedes: Vec<String>,
    /// The newer update that replaced this one (status `superseded`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
}

/// Long enough to ride out a lifecycle restart or the loss of the lifecycle node
/// (TASK-91): runners stop on rejection, and on their own deadline only after
/// five minutes without the lifecycle.
const RUNTIME_LEASE_SECONDS: u64 = 300;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeLeaseRequest {
    holder: String,
    #[serde(rename = "fencingToken")]
    fencing_token: Option<u64>,
    #[serde(rename = "maintenanceId")]
    maintenance_id: Option<String>,
    #[serde(rename = "expiresAt")]
    expires_at: Option<u64>,
    /// `idle-stop`: how long the runner has seen its agent idle (ADM-198).
    #[serde(rename = "idleSeconds")]
    idle_seconds: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeMaintenanceRequest {
    #[serde(rename = "maintenanceId")]
    maintenance_id: String,
    #[serde(
        rename = "durationSeconds",
        default = "default_update_maintenance_seconds"
    )]
    duration_seconds: u64,
}

fn default_update_maintenance_seconds() -> u64 {
    UPDATE_MAINTENANCE_SECONDS
}

pub(crate) fn notify_runtime_maintenance_changed() {
    let mut generation = RUNTIME_MAINTENANCE_SIGNAL
        .0
        .lock()
        .expect("runtime maintenance signal lock");
    *generation = generation.wrapping_add(1);
    RUNTIME_MAINTENANCE_SIGNAL.1.notify_all();
}

fn wait_for_runtime_maintenance(cli: &crate::Cli, maintenance_id: &str) -> Result<Vec<String>> {
    let deadline = Instant::now() + UPDATE_MAINTENANCE_ACK_TIMEOUT;
    loop {
        cli.check_lifecycle_fence()?;
        let generation = *RUNTIME_MAINTENANCE_SIGNAL
            .0
            .lock()
            .expect("runtime maintenance signal lock");
        let missing = cli
            .store()?
            .unacknowledged_runtime_maintenance(maintenance_id)?;
        if missing.is_empty() {
            return Ok(missing);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(missing);
        }
        let guard = RUNTIME_MAINTENANCE_SIGNAL
            .0
            .lock()
            .expect("runtime maintenance signal lock");
        if *guard != generation {
            continue;
        }
        let _ = RUNTIME_MAINTENANCE_SIGNAL
            .1
            .wait_timeout(guard, remaining)
            .expect("runtime maintenance signal wait");
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RuntimeAuthorizeRequest {
    action: String,
}

#[derive(Clone)]
struct RuntimeStatusTarget {
    index: usize,
    workspace_id: String,
    ip: IpAddr,
}

/// Durably admits or replays one lifecycle operation. The request body is
/// stored with the receipt so a reused key cannot point at another workspace.
pub fn admit(store: &mut WorkspaceStore, request: &OperationRequest) -> Result<OperationReceipt> {
    ensure!(
        uuid::Uuid::parse_str(request.operation_id()).is_ok(),
        "operationId must be a UUID"
    );
    match request {
        OperationRequest::Create { spec, .. } => {
            ensure!(!spec.name.is_empty(), "create request needs a name");
        }
        OperationRequest::Start {
            prompt: Some(prompt),
            ..
        } if prompt.message.trim().is_empty() || prompt.request_id.is_empty() => {
            anyhow::bail!("a start's prompt needs a message and a requestId")
        }
        OperationRequest::Delete { workspace_id, .. }
        | OperationRequest::Stop { workspace_id, .. }
        | OperationRequest::Start { workspace_id, .. } => {
            ensure!(
                uuid::Uuid::parse_str(workspace_id).is_ok(),
                "workspaceId must be an immutable workspace UUID"
            );
        }
        OperationRequest::Update {
            workspace_id,
            image,
            timezone,
            ..
        } => {
            ensure!(
                uuid::Uuid::parse_str(workspace_id).is_ok(),
                "workspaceId must be an immutable workspace UUID"
            );
            ensure!(!image.trim().is_empty(), "update request needs an image");
            if let Some(timezone) = timezone {
                crate::setup::validate_timezone(timezone)?;
            }
        }
    }
    store.admit_lifecycle_operation(request)
}

/// A request from the HTTP API: fields this release does not know are refused.
pub fn request_from_json(value: &Value) -> Result<OperationRequest> {
    let request: OperationRequest =
        serde_json::from_value(value.clone()).context("invalid lifecycle operation request")?;
    if let OperationRequest::Create { spec, .. } = &request
        && let Some(field) = spec.unknown_fields.keys().next()
    {
        anyhow::bail!("invalid lifecycle operation request: unknown field `{field}` in spec");
    }
    ensure!(
        !matches!(request, OperationRequest::Stop { idle: true, .. }),
        "only the lifecycle stops an agent for being idle"
    );
    Ok(request)
}

/// A request stored by this or an older release (TASK-95). Fields a later
/// release removed are ignored, so an old receipt always loads.
pub fn stored_request_from_str(encoded: &str) -> Result<OperationRequest> {
    serde_json::from_str(encoded).context("stored lifecycle operation request")
}

pub fn serve(mut cli: crate::Cli, bind: &str, port: u16) -> Result<()> {
    cli.lifecycle_fence = Some(crate::lease::acquire(&cli)?);
    let token_file = cli
        .lifecycle_token_file
        .as_deref()
        .context("lifecycle service requires --lifecycle-token-file")?;
    let token = fs::read_to_string(token_file).context("read lifecycle bearer token")?;
    let token = token.trim();
    ensure!(!token.is_empty(), "lifecycle bearer token file is empty");
    let token = TokenDigest::of(token);
    let listener = TcpListener::bind((bind, port)).context("bind lifecycle service")?;
    // Port 0 lets the system pick one; the ready line below says which.
    let address = listener
        .local_addr()
        .context("read lifecycle service address")?;
    let (wake, work) = mpsc::channel::<String>();
    let worker_cli = cli.clone_for_lifecycle();
    let worker_wake = wake.clone();
    thread::spawn(move || run_operations(worker_cli, work, worker_wake));
    // Replay interrupted work, and failed work that can still succeed, before
    // accepting new requests (TASK-95). One line per operation, so a restart's
    // replays can be checked.
    let (replays, finished) = cli.store()?.startup_replays()?;
    for operation in finished {
        eprintln!(
            "adm lifecycle: {} {} for workspace {} ({}) is already ready; marked it completed",
            operation.kind,
            operation.operation_id,
            operation.workspace_name,
            operation.workspace_id
        );
    }
    for operation in replays {
        eprintln!(
            "adm lifecycle: replaying {} {} {} ({}) (attempt {})",
            operation.operation_id,
            operation.kind,
            operation.workspace_name,
            operation.workspace_id,
            operation.attempt
        );
        let _ = wake.send(operation.operation_id);
    }
    // Starts queued coding agents once Kueue admits them (ADM-184).
    crate::agent_queue::spawn_admission_watcher(cli.clone_for_lifecycle(), wake.clone());
    // After the first store open above, which creates the database.
    let bases_cli = cli.clone_for_lifecycle();
    thread::spawn(move || {
        if let Err(error) = bases_cli
            .store()
            .and_then(|store| crate::repo_registry::prepare_missing_repository_bases(&store))
        {
            eprintln!("adm repository bases startup preparation failed: {error:#}");
        }
    });
    let release: Arc<Option<String>> =
        Arc::new(crate::client_release::lifecycle_release_from_env());
    eprintln!("adm lifecycle ready on {address}");
    for incoming in listener.incoming() {
        let mut stream = incoming?;
        let request_cli = cli.clone_for_lifecycle();
        let request_wake = wake.clone();
        let request_release = release.clone();
        thread::spawn(move || {
            if let Err(error) = handle_http(
                &request_cli,
                &request_wake,
                &token,
                request_release.as_deref(),
                &mut stream,
            ) {
                eprintln!("adm lifecycle request failed: {error:#}");
            }
        });
    }
    Ok(())
}

/// Operations a worker is running, and those woken again meanwhile.
#[derive(Default)]
struct ActiveOperations {
    running: HashSet<String>,
    again: HashSet<String>,
}

/// One lock per workspace that update workers hold while they run, so at
/// most one update of a workspace runs at a time (TASK-163): a newer update
/// waits for a superseded one to notice and stop.
#[derive(Clone, Default)]
pub(crate) struct UpdateLocks(Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>);

/// The process's one set: update workers and `adm resize` share it.
pub(crate) fn update_locks() -> &'static UpdateLocks {
    static LOCKS: std::sync::OnceLock<UpdateLocks> = std::sync::OnceLock::new();
    LOCKS.get_or_init(UpdateLocks::default)
}

/// A receipt with any size warnings from admission (TASK-310).
fn with_warnings(mut receipt: Value, warnings: Vec<String>) -> Value {
    if !warnings.is_empty() {
        receipt["warnings"] = serde_json::json!(warnings);
    }
    receipt
}

impl UpdateLocks {
    pub(crate) fn of(&self, workspace_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        locks.entry(workspace_id.to_owned()).or_default().clone()
    }
}

/// Stops an operation a newer one superseded (TASK-163), before it changes
/// anything more. Workers check between steps; one already inside a kubectl
/// call finishes that call first.
pub(crate) fn ensure_operation_current(cli: &crate::Cli) -> Result<()> {
    let Some(operation_id) = cli.lifecycle_operation_id.as_deref() else {
        return Ok(());
    };
    let receipt = cli.store()?.lifecycle_operation(operation_id)?;
    if let Some(newer) = receipt.superseded_by {
        anyhow::bail!(
            "{} operation {operation_id} was superseded by operation {newer}",
            receipt.kind
        );
    }
    Ok(())
}

/// At most this many operations work at once. One that only waits for a Pod
/// doesn't count (ADM-221), so slow image pulls never hold up other operations.
const WORKERS: usize = 4;
static BUSY_WORKERS: (Mutex<usize>, Condvar) = (Mutex::new(0), Condvar::new());
thread_local! {
    /// Whether this thread's operation counts as one of `BUSY_WORKERS`.
    static HOLDS_WORKER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn take_worker() {
    let mut busy = BUSY_WORKERS.0.lock().unwrap_or_else(|p| p.into_inner());
    while *busy >= WORKERS {
        busy = BUSY_WORKERS.1.wait(busy).unwrap_or_else(|p| p.into_inner());
    }
    *busy += 1;
}

fn free_worker() {
    *BUSY_WORKERS.0.lock().unwrap_or_else(|p| p.into_inner()) -= 1;
    BUSY_WORKERS.1.notify_one();
}

/// Runs a wait of the current operation without holding a worker.
pub(crate) fn without_worker<T>(wait: impl FnOnce() -> T) -> T {
    struct Again;
    impl Drop for Again {
        fn drop(&mut self) {
            take_worker();
        }
    }
    let _again = HOLDS_WORKER.get().then(|| {
        free_worker();
        Again
    });
    wait()
}

/// Starts each operation that `wake` names, in order, on its own thread once a
/// worker is free.
fn run_operations(cli: crate::Cli, work: mpsc::Receiver<String>, wake: mpsc::Sender<String>) {
    let active_operations = Arc::new(Mutex::new(ActiveOperations::default()));
    for operation_id in work {
        let mut active = active_operations.lock().unwrap_or_else(|p| p.into_inner());
        if !active.running.insert(operation_id.clone()) {
            // Woken while it runs (Kueue admitted a queued agent just as its
            // create recorded the wait): run it again once this run ends.
            active.again.insert(operation_id);
            continue;
        }
        drop(active);
        // A stop may wait hours for its agent's work, and a start for a stop:
        // they never hold a worker (ADM-68).
        let holds_worker = !cli
            .store()
            .and_then(|store| store.lifecycle_operation(&operation_id))
            .is_ok_and(|receipt| crate::workspace_power::is_power_operation(&receipt.kind));
        if holds_worker {
            take_worker();
        }
        let mut cli = cli.clone_for_lifecycle();
        cli.lifecycle_operation_id = Some(operation_id.clone());
        let wake = wake.clone();
        let active_operations = active_operations.clone();
        thread::spawn(move || {
            struct Worker;
            impl Drop for Worker {
                fn drop(&mut self) {
                    if HOLDS_WORKER.get() {
                        free_worker();
                    }
                }
            }
            HOLDS_WORKER.set(holds_worker);
            let _worker = Worker;
            run_operation(&cli, &operation_id);
            crate::workspace_power::notify_power_changed();
            let mut active = active_operations.lock().unwrap_or_else(|p| p.into_inner());
            active.running.remove(&operation_id);
            if active.again.remove(&operation_id) {
                let _ = wake.send(operation_id);
            }
        });
    }
}

fn run_operation(cli: &crate::Cli, operation_id: &str) {
    // Held until the outcome is recorded, so a newer update of the same
    // workspace starts only once this one has finished or stopped.
    let update_lock = cli
        .store()
        .and_then(|store| store.lifecycle_operation(operation_id))
        .ok()
        .filter(|receipt| receipt.kind == "update")
        .map(|receipt| update_locks().of(&receipt.workspace_id));
    let _update_guard = update_lock.as_ref().map(|lock| match lock.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => {
            without_worker(|| lock.lock().unwrap_or_else(|p| p.into_inner()))
        }
    });
    let outcome = (|| -> Result<()> {
        cli.check_lifecycle_fence()?;
        let store = cli.store()?;
        let receipt = store.lifecycle_operation(operation_id)?;
        if receipt.status == "completed" || receipt.status == "superseded" {
            return Ok(());
        }
        store.update_lifecycle_operation(operation_id, "running", "reconciling", None)?;
        let (_, encoded) = store
            .pending_lifecycle_operations()?
            .into_iter()
            .find(|(id, _)| id == operation_id)
            .context("operation disappeared before worker admission")?;
        let request = stored_request_from_str(&encoded)?;
        let workspace = match request {
            OperationRequest::Create { .. } => {
                let existing = cli.store()?.find(&receipt.workspace_id);
                match existing {
                    Ok(workspace) if workspace.phase == "ready" => workspace,
                    Ok(workspace) => crate::workspaces::create_persisted(cli, workspace)?,
                    Err(_) => {
                        anyhow::bail!("admitted workspace {} is missing", receipt.workspace_id)
                    }
                }
            }
            OperationRequest::Delete { workspace_id, .. } => {
                let workspace = cli.store()?.find(&workspace_id)?;
                if workspace.phase == "deleted" {
                    workspace
                } else {
                    crate::workspaces::destroy(cli, &workspace_id)?
                }
            }
            OperationRequest::Update { workspace_id, .. } => {
                crate::workspaces::upgrade_persisted(cli, &workspace_id)?
            }
            OperationRequest::Stop {
                workspace_id,
                force,
                idle,
                ..
            } => crate::workspace_power::stop_persisted(cli, &workspace_id, force, idle)?,
            OperationRequest::Start { workspace_id, .. } => {
                crate::workspace_power::start_persisted(cli, &workspace_id)?
            }
        };
        ensure!(
            workspace.id == receipt.workspace_id,
            "lifecycle operation workspace identity changed"
        );
        cli.check_lifecycle_fence()?;
        // A create waiting for a Kueue slot stays open (ADM-184): the
        // admission watcher sends it back here once Kueue admits it.
        let (status, stage) = if workspace.phase == crate::agent_queue::QUEUED {
            (crate::agent_queue::QUEUED, "waiting for a slot")
        } else {
            ("completed", workspace.phase.as_str())
        };
        cli.store()?
            .update_lifecycle_operation(operation_id, status, stage, None)?;
        Ok(())
    })();
    if let Err(error) = outcome {
        let superseded_by = if cli.check_lifecycle_fence().is_ok()
            && let Ok(mut store) = cli.store()
        {
            store
                .record_operation_failure(operation_id, &format!("{error:#}"))
                .ok()
                .flatten()
        } else {
            None
        };
        match superseded_by {
            // Replaced by a newer operation (TASK-163): not a failure, and the
            // workspace's last_error is the newer one's business.
            Some(newer) => {
                let by = cli
                    .store()
                    .and_then(|store| store.lifecycle_operation(&newer))
                    .map_or_else(|_| "another".to_owned(), |receipt| receipt.kind);
                eprintln!(
                    "adm lifecycle operation {operation_id} stopped: superseded by {by} operation {newer}"
                );
            }
            None => eprintln!("adm lifecycle operation {operation_id} failed: {error:#}"),
        }
    }
}

fn handle_http(
    cli: &crate::Cli,
    wake: &mpsc::Sender<String>,
    token: &TokenDigest,
    release: Option<&str>,
    stream: &mut TcpStream,
) -> Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut first_line = String::new();
    reader.read_line(&mut first_line)?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");
    let mut content_length = 0usize;
    let mut authorization = String::new();
    let mut client_release = None;
    let mut release_update = false;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line)?;
        if line == "\r\n" || line.is_empty() {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(value) = lower.strip_prefix("content-length:") {
            content_length = value.trim().parse()?;
        }
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            if name == crate::client_release::RELEASE_HEADER {
                client_release = Some(value.trim().to_owned());
            }
            if name == crate::client_release::RELEASE_UPDATE_HEADER {
                release_update = true;
            }
        }
        if lower.starts_with("authorization:") {
            authorization = line
                .split_once(':')
                .map_or("", |(_, value)| value.trim())
                .to_owned();
        }
    }
    ensure!(content_length <= 1024 * 1024, "request body exceeds 1 MiB");
    let mut bytes = vec![0; content_length];
    reader.read_exact(&mut bytes)?;
    let public_health = method == "GET" && path == "/health";
    let runtime_route = is_runtime_auth_route(method, path) && authorization.starts_with("Bearer ");
    // provider-auth, in this Pod (ADM-217).
    let claude_login_push = crate::claude_login::is_claude_login_push(method, path)
        && stream.peer_addr()?.ip().is_loopback();
    let operator = authorization
        .strip_prefix("Bearer ")
        .is_some_and(|bearer| token.is_of(bearer));
    let other_release = (operator && !public_health)
        .then(|| {
            crate::client_release::reject_other_client_release(
                release,
                client_release.as_deref(),
                release_update,
            )
        })
        .flatten();
    let response = if let Some(message) = other_release {
        Ok((
            426,
            serde_json::json!({"error":{"code":"CLIENT_RELEASE_MISMATCH","message":message}}),
        ))
    } else if public_health || operator || runtime_route || claude_login_push {
        route(cli, wake, method, path, &bytes, &authorization)
    } else {
        Ok((
            401,
            serde_json::json!({"error":{"code":"UNAUTHORIZED","message":"valid lifecycle bearer token required"}}),
        ))
    };
    let (status, body) = match response {
        // The external MCP's readiness compares its own release with this
        // (ADM-182); public like the rest of /health.
        Ok((status, mut body)) if public_health => {
            body["release"] = serde_json::json!(release);
            (status, body)
        }
        Ok((status, body)) => (status, body),
        Err(error) => {
            let message = format!("{error:#}");
            let (status, code) = runtime_http_error_status(&error, &message);
            (
                status,
                serde_json::json!({"error":{"code":code,"message":message}}),
            )
        }
    };
    let body = serde_json::to_vec(&body)?;
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        409 => "Conflict",
        410 => "Gone",
        426 => "Upgrade Required",
        403 => "Forbidden",
        503 => "Service Unavailable",
        _ => "Internal Server Error",
    };
    write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(&body)?;
    Ok(())
}

/// The lifecycle can't answer right now, whatever the request: it lost its
/// ownership, or another write held its database past the busy timeout
/// (ADM-229). Callers read a 4xx as final, and a runner as a lost fence.
fn lifecycle_unavailable(error: &anyhow::Error) -> bool {
    error.is::<crate::lease::LifecycleOwnershipLost>()
        || error
            .downcast_ref::<rusqlite::Error>()
            .and_then(rusqlite::Error::sqlite_error_code)
            == Some(rusqlite::ErrorCode::DatabaseBusy)
}

fn runtime_http_error_status(error: &anyhow::Error, message: &str) -> (u16, &'static str) {
    if lifecycle_unavailable(error) {
        (503, "LIFECYCLE_UNAVAILABLE")
    } else if error.is::<ProviderAuthUnavailable>() {
        (503, "PROVIDER_AUTH_UNAVAILABLE")
    } else if error.is::<KubernetesApiUnavailable>() {
        (503, "KUBERNETES_API_UNAVAILABLE")
    } else if message.contains("is stopping and takes no new work") {
        (409, "WORKSPACE_STOPPING")
    } else if message.contains("choose its conversation") {
        (409, "CONVERSATION_REQUIRED")
    } else if message.contains("operationId was already used") {
        (409, "OPERATION_CONFLICT")
    } else if message.contains("not authorized for workspace")
        || message.contains("not authorized for lifecycle operations")
        || message.contains("not authorized to create this workspace role")
        || message.contains("not authorized to delete this workspace role")
        || message.contains("held by another pod")
        || message.contains("runtime lease fencing token is stale")
        || message.contains("runtime status is restricted to its own workspace")
        || message.contains("bash execution is restricted to the owning coding workspace")
        || message.contains("project resources are restricted to the owning coding workspace")
        || message.contains("shared agents file is restricted to coding workspaces")
        || message.contains("the GitHub login is restricted to coding workspaces")
        || message.contains("the Infisical login is restricted to coding workspaces")
        || message.contains("is not one of this workspace's connectors")
        || message.contains("wrong audience")
        || message.contains("not bound to a Pod")
    {
        (403, "RUNTIME_FORBIDDEN")
    } else if message.contains("deleting")
        || message.contains("lease expired")
        || message.contains("lease is not held")
        || (message.contains("manager bot") && message.contains("is not running"))
    {
        (410, "WORKSPACE_UNAVAILABLE")
    } else {
        (400, "INVALID_REQUEST")
    }
}

fn is_runtime_auth_route(method: &str, path: &str) -> bool {
    (method == "GET" && path == "/v1/runtime/workspaces")
        || (method == "POST" && path == "/v1/runtime/operations")
        || (method == "POST"
            && matches!(
                path,
                "/v1/provider-auth/resolve"
                    | "/v1/provider-auth/catalog"
                    | "/v1/runtime/connectors/catalog"
                    | "/v1/runtime/connectors/token"
            ))
        || (method == "GET" && path == "/v1/runtime/agents-file")
        || is_claude_credentials_route(method, path)
        || (method == "GET" && path == "/v1/runtime/repos/token")
        || is_runtime_infisical_route(method, path)
        || (method == "GET" && path == "/v1/runtime/repos/registry")
        || (method == "POST" && path == "/v1/runtime/repos/rejected")
        || (method == "POST" && path.starts_with("/v1/runtime/repos/opened/"))
        || crate::manager_messages::is_agent_message_route(method, path)
        || crate::manager_messages::is_adopt_agent_route(method, path)
        || (method == "POST"
            && path
                .strip_prefix("/v1/workspaces/")
                .and_then(|path| path.split_once("/runtime/"))
                .is_some_and(|(_, endpoint)| {
                    matches!(
                        endpoint,
                        "authorize" | "lease" | "lease/renew" | "lease/ack" | "check" | "idle-stop"
                    )
                }))
        || (method == "GET"
            && path
                .strip_prefix("/v1/runtime/operations/")
                .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()))
}

pub fn request(
    url: &str,
    token_file: Option<&std::path::Path>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let token = token_file
        .map(|path| fs::read_to_string(path).context("read lifecycle bearer token file"))
        .transpose()?;
    request_with_token(url, token.as_deref().map(str::trim), method, path, body)
}

pub fn request_wait(
    url: &str,
    token_file: Option<&std::path::Path>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let token = token_file
        .map(|path| fs::read_to_string(path).context("read lifecycle bearer token file"))
        .transpose()?;
    request_with_token_wait(url, token.as_deref().map(str::trim), method, path, body)
}

/// How long one command reuses the token it read: most make several requests
/// within a second (each read is a kubectl process), while `adm port` runs for
/// hours and must notice a new token.
const KUBERNETES_TOKEN_REUSE: std::time::Duration = std::time::Duration::from_secs(30);

/// The operator token for a client's requests, read from its Secret.
pub fn client_token(cli: &crate::Cli) -> Result<String> {
    type Read = (std::time::Instant, [String; 3], String);
    static LAST: std::sync::Mutex<Option<Read>> = std::sync::Mutex::new(None);
    let source = [
        cli.kubectl.clone(),
        cli.kubeconfig_reference()?,
        cli.lifecycle_namespace.clone(),
    ];
    let mut last = LAST
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((read_at, from, token)) = last.as_ref()
        && read_at.elapsed() < KUBERNETES_TOKEN_REUSE
        && *from == source
    {
        return Ok(token.clone());
    }
    let token = kubernetes_token(cli)?;
    *last = Some((std::time::Instant::now(), source, token.clone()));
    Ok(token)
}

pub fn kubernetes_token(cli: &crate::Cli) -> Result<String> {
    let bytes = crate::workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "get",
            "secret",
            "adm-lifecycle-token",
            "-o",
            "go-template={{index .data \"token\" | base64decode}}",
        ],
        None,
    )
    .context("read lifecycle credential from Kubernetes using the selected host kubeconfig")?;
    let token = String::from_utf8(bytes).context("lifecycle credential must be UTF-8")?;
    let token = token.trim();
    ensure!(
        !token.is_empty(),
        "lifecycle credential in Kubernetes is empty"
    );
    Ok(token.to_owned())
}

pub fn request_with_token(
    url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    request_with_token_timeout(
        url,
        token,
        method,
        path,
        body,
        Some(std::time::Duration::from_secs(30)),
    )
}

pub fn request_with_token_wait(
    url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    request_with_token_timeout(url, token, method, path, body, None)
}

fn request_with_token_timeout(
    url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&Value>,
    timeout: Option<std::time::Duration>,
) -> Result<Value> {
    let client =
        reqwest::blocking::Client::builder().connect_timeout(std::time::Duration::from_secs(5));
    // No timeout means none: reqwest's own default would cut waits, such as a
    // login waiting for the user to enter a device code, at 30s.
    let client = client.timeout(timeout).build()?;
    let method = reqwest::Method::from_bytes(method.as_bytes())?;
    let mut request = client.request(method, format!("{}{path}", url.trim_end_matches('/')));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    let request = crate::client_release::with_client_release_headers(request);
    let response = request.send().context(
        "lifecycle service unavailable; run `adm doctor` for control-plane installation and connection steps",
    )?;
    let status = response.status();
    let text = response.text()?;
    let value: Value = if text.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&text)?
    };
    if !status.is_success() {
        let message = value["error"]["message"].as_str().unwrap_or(&text);
        if status == reqwest::StatusCode::UNAUTHORIZED {
            anyhow::bail!(
                "lifecycle service {status}: {message}. Run `adm setup` to configure the controller connection. Manual connections use ADM_LIFECYCLE_TOKEN_FILE (or --lifecycle-token-file), a protected file containing the same token as the controller's adm-lifecycle-token Secret. Installation: {INSTALLATION_GUIDE}"
            );
        }
        anyhow::bail!("lifecycle service {status}: {message}",);
    }
    Ok(value)
}

fn route(
    cli: &crate::Cli,
    wake: &mpsc::Sender<String>,
    method: &str,
    path: &str,
    body: &[u8],
    authorization: &str,
) -> Result<(u16, Value)> {
    if method == "GET" && path == "/health" {
        if let Err(error) = cli.check_lifecycle_fence() {
            return Ok((
                503,
                serde_json::json!({"status":"unavailable","service":"adm-lifecycle","error":format!("lifecycle Lease ownership lost: {error:#}")}),
            ));
        }
        // The same store path as every other route: a database that fails or
        // hangs here fails or times out the probe, and kubelet restarts the Pod.
        if let Err(error) = cli.store() {
            return Ok((
                503,
                serde_json::json!({"status":"unavailable","service":"adm-lifecycle","ownerEpoch":cli.lifecycle_fence.as_ref().map(crate::lease::LeaseFence::epoch),"error":format!("lifecycle database unavailable: {error:#}")}),
            ));
        }
        return Ok((
            200,
            serde_json::json!({"status":"ok","service":"adm-lifecycle","ownerEpoch":cli.lifecycle_fence.as_ref().map(crate::lease::LeaseFence::epoch)}),
        ));
    }
    // Operator routes of the external MCP's OAuth state (TASK-238).
    if let Some(response) = crate::external_mcp::route(cli, method, path, body)? {
        return Ok(response);
    }
    if let Some(response) = crate::image_builds::operator_route(cli, method, path, body) {
        return response;
    }
    if let Some(response) = crate::update_check::operator_route(cli, method, path, body) {
        return response;
    }
    if crate::claude_login::is_claude_login_push(method, path) {
        return crate::claude_login::push_claude_login(cli);
    }
    let mut store = cli.store()?;
    if method == "POST" && path == "/v1/runtime/maintenance/extend" {
        cli.check_lifecycle_fence()?;
        let request: RuntimeMaintenanceRequest = serde_json::from_slice(body)?;
        ensure!(
            request.duration_seconds <= UPDATE_MAINTENANCE_SECONDS,
            "controller update maintenance cannot exceed {UPDATE_MAINTENANCE_SECONDS} seconds"
        );
        revoke_leases_of_gone_pods(cli, &mut store)?;
        let (expires_at, workspace_ids) =
            store.extend_runtime_leases(&request.maintenance_id, request.duration_seconds)?;
        notify_runtime_maintenance_changed();
        return Ok((
            200,
            serde_json::json!({"maintenanceId":request.maintenance_id,"expiresAt":expires_at,"workspaceIds":workspace_ids}),
        ));
    }
    if method == "POST" && path == "/v1/runtime/maintenance/await" {
        cli.check_lifecycle_fence()?;
        let request: RuntimeMaintenanceRequest = serde_json::from_slice(body)?;
        let missing = wait_for_runtime_maintenance(cli, &request.maintenance_id)?;
        ensure!(
            missing.is_empty(),
            "workspace runtimes did not acknowledge controller update maintenance: {}",
            missing.join(", ")
        );
        return Ok((
            200,
            serde_json::json!({"maintenanceId":request.maintenance_id,"ready":true}),
        ));
    }
    if method == "POST" && path == "/v1/runtime/maintenance/complete" {
        cli.check_lifecycle_fence()?;
        let request: RuntimeMaintenanceRequest = serde_json::from_slice(body)?;
        let expires_at = store.complete_runtime_maintenance(&request.maintenance_id)?;
        notify_runtime_maintenance_changed();
        return Ok((
            200,
            serde_json::json!({"maintenanceId":request.maintenance_id,"completed":true,"expiresAt":expires_at}),
        ));
    }
    // A failed `adm update` releases its window here instead of leaving it to
    // expire: it no longer needs every runtime's ack (TASK-92).
    if method == "POST" && path == "/v1/runtime/maintenance/cancel" {
        cli.check_lifecycle_fence()?;
        let request: RuntimeMaintenanceRequest = serde_json::from_slice(body)?;
        let cancelled = store.cancel_runtime_maintenance(&request.maintenance_id)?;
        notify_runtime_maintenance_changed();
        eprintln!(
            "adm lifecycle cancelled controller maintenance window {} (was open: {cancelled})",
            request.maintenance_id
        );
        return Ok((
            200,
            serde_json::json!({"maintenanceId":request.maintenance_id,"cancelled":cancelled}),
        ));
    }
    if path.starts_with("/v1/provider-auth/")
        || path == "/v1/connectors"
        || path.starts_with("/v1/connectors/")
        || path.starts_with("/v1/runtime/connectors/")
        || path == "/v1/agents-file"
        || path == "/v1/runtime/agents-file"
        || path.starts_with("/v1/repos/")
        || path.starts_with("/v1/runtime/repos/")
        || path.starts_with("/v1/infisical/")
        || path.starts_with("/v1/runtime/infisical/")
        || is_claude_credentials_route(method, path)
    {
        cli.check_lifecycle_fence()?;
    }
    if let Some(result) = crate::settings::operator_route(cli, &mut store, method, path, body) {
        return result;
    }
    if let Some(result) = crate::repo_registry::operator_route(&mut store, method, path, body) {
        return result;
    }
    if crate::manager_messages::is_agent_message_route(method, path) {
        cli.check_lifecycle_fence()?;
        drop(store);
        return crate::manager_messages::deliver_agent_message(
            cli,
            wake,
            path,
            body,
            authorization,
        );
    }
    if crate::manager_messages::is_adopt_agent_route(method, path) {
        cli.check_lifecycle_fence()?;
        drop(store);
        return crate::manager_messages::adopt_agent(cli, path, authorization);
    }
    if method == "GET" && path == "/v1/runtime/repos/registry" {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        ensure!(
            caller.role == "coding",
            "the GitHub login is restricted to coding workspaces"
        );
        return Ok((
            200,
            crate::repo_registry::sidecar_catalog(&store, caller.repository_bases.is_some())?,
        ));
    }
    if method == "POST" && path.starts_with("/v1/runtime/repos/opened/") {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        ensure!(
            caller.role == "coding",
            "repository bases are restricted to coding workspaces"
        );
        return Ok((
            200,
            crate::repo_registry::record_opened(&mut store, &caller.id, path)?,
        ));
    }
    // The cluster's GitHub login goes only to coding Pods (their git, gh and
    // repositories sidecar share one Pod identity). Bots are refused here,
    // before the authority is asked (TASK-111).
    if is_runtime_repos_route(method, path) {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        ensure!(
            caller.role == "coding",
            "the GitHub login is restricted to coding workspaces"
        );
        return proxy_provider_auth(method, path, body);
    }
    // The installation's Infisical machine identity (TASK-138): short-lived
    // access tokens for coding Pods' shells; bots run no shells.
    if is_runtime_infisical_route(method, path) {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        ensure!(
            caller.role == "coding",
            "the Infisical login is restricted to coding workspaces"
        );
        return proxy_provider_auth(method, path, body);
    }
    // Claude Code's shared login (TASK-90): an access token, never the refresh
    // token. For any workspace's Pod, because bots run Claude too.
    if is_claude_credentials_route(method, path) {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        return proxy_provider_auth(method, path, body);
    }
    if method == "GET" && path == "/v1/runtime/agents-file" {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        ensure!(
            caller.role == "coding",
            "shared agents file is restricted to coding workspaces"
        );
        return proxy_provider_auth(method, path, body);
    }
    if method == "POST"
        && matches!(
            path,
            "/v1/provider-auth/resolve"
                | "/v1/provider-auth/catalog"
                | "/v1/runtime/connectors/catalog"
                | "/v1/runtime/connectors/token"
        )
    {
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            crate::workspace_power::has_running_pod(&caller.phase),
            "workspace lifecycle is not active for provider requests"
        );
        // A workspace sees and gets tokens for only its own connectors
        // (TASK-230); one from before ADM-218 may have no list, which is all.
        if path == "/v1/runtime/connectors/token" {
            crate::connectors::require_runtime_connector(&caller.connectors, body)?;
        }
        let response = proxy_provider_auth(method, path, body)?;
        if path == "/v1/runtime/connectors/catalog" {
            return crate::connectors::restrict_runtime_catalog(&caller.connectors, response);
        }
        return Ok(response);
    }
    if path.starts_with("/v1/provider-auth/")
        || path == "/v1/connectors"
        || path.starts_with("/v1/connectors/")
        || path == "/v1/agents-file"
        || path.starts_with("/v1/repos/")
        || path.starts_with("/v1/infisical/")
    {
        let (status, response) = proxy_provider_auth(method, path, body)?;
        if method == "POST" && path == "/v1/repos/logout" && status == 200 {
            crate::registry_pull::remove_registry_pull_secrets(cli)?;
        }
        return Ok((status, response));
    }
    if method == "GET" && path == "/v1/runtime/workspaces" {
        cli.check_lifecycle_fence()?;
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            caller.role == "bot",
            "runtime caller is not authorized for workspace directory"
        );
        let mut workspaces = store
            .list(true)?
            .into_iter()
            .filter(|workspace| {
                workspace.role == "coding"
                    && workspace.phase != "deleting"
                    && workspace.phase != "deleted"
            })
            .collect::<Vec<_>>();
        enrich_runtime_status(cli, &mut workspaces)?;
        let directory = workspaces
            .into_iter()
            .map(|workspace| {
                serde_json::json!({
                    "id": workspace.id,
                    "name": workspace.name,
                    "role": workspace.role,
                    "phase": workspace.phase,
                    "namespace": workspace.namespace,
                    "harness": workspace.harness.as_deref().unwrap_or("pi"),
                    "manager": workspace.manager,
                    "stopped_at": workspace.stopped_at,
                    "idle_stop": workspace.idle_stop,
                    "waiting_prompts": workspace.waiting_prompts,
                    "runtime_status": workspace.runtime_status,
                })
            })
            .collect::<Vec<_>>();
        return Ok((200, serde_json::Value::Array(directory)));
    }
    if method == "POST" && path == "/v1/runtime/operations" {
        cli.check_lifecycle_fence()?;
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            caller.role == "bot",
            "runtime caller is not authorized for lifecycle operations"
        );
        let mut value: Value = serde_json::from_slice(body)?;
        let defaulted = crate::settings::apply_default_harness(&store, &mut value)?;
        crate::installation_defaults::apply_to_request(&store, &mut value)?;
        crate::models::admit_create_model(&store, &mut value)?;
        crate::models::admit_create_effort(&store, &mut value)?;
        let size_warnings = crate::workspace_size::admit_create(cli, &value)?;
        if value["kind"] == "create" {
            crate::client_release::apply_release_images_to_bot_create(&mut value["spec"])?;
            // The creating bot manages the agent (TASK-140), whatever the spec says.
            value["spec"]["manager"] = Value::String(caller.id.clone());
        }
        let mut request = request_from_json(&value)?;
        match &mut request {
            OperationRequest::Create { spec, .. } => {
                ensure!(
                    spec.role == "coding",
                    "runtime caller is not authorized to create this workspace role"
                );
                // The caller is a bot, so its agent queues (ADM-197): the
                // manager set above decides that, not anything it sent.
                ensure!(
                    !spec.skip_queue,
                    "a bot's agents always wait in the agent queue; only adm create has --skip-queue"
                );
                crate::claude_agents::refuse_no_agent_from_bot(spec, defaulted)?;
                // Nobody types to a bot's agent: its Claude starts on the task.
                crate::claude_agents::require_claude_task(spec)?;
                crate::claude_agents::require_claude_login(spec.harness.as_deref())?;
                crate::claude_agents::require_model_login(spec)?;
                crate::connectors::admit_create_connectors(spec)?;
            }
            OperationRequest::Delete { workspace_id, .. } => {
                let target = store.find(workspace_id)?;
                ensure!(
                    target.role == "coding",
                    "runtime caller is not authorized to delete this workspace role"
                );
            }
            OperationRequest::Stop { workspace_id, .. }
            | OperationRequest::Start { workspace_id, .. } => {
                ensure!(
                    store.find(workspace_id)?.role == "coding",
                    "runtime caller is not authorized for lifecycle operations on a bot"
                );
            }
            OperationRequest::Update { .. } => anyhow::bail!(
                "runtime callers cannot update workspace images; use `adm update-workspace`"
            ),
        }
        let receipt = admit(&mut store, &request)?;
        crate::workspace_power::end_superseded_drain(&store, &receipt.workspace_id)?;
        if receipt.status != "completed" {
            let _ = wake.send(receipt.operation_id.clone());
        }
        return Ok((
            202,
            with_warnings(serde_json::to_value(receipt)?, size_warnings),
        ));
    }
    if let Some(operation_id) = path.strip_prefix("/v1/runtime/operations/")
        && method == "GET"
    {
        cli.check_lifecycle_fence()?;
        let caller = authorize_runtime_caller(cli, &store, authorization)?;
        ensure!(
            caller.role == "bot",
            "runtime caller is not authorized for lifecycle operations"
        );
        return match store.lifecycle_operation(operation_id) {
            Ok(receipt) if store.find(&receipt.workspace_id)?.role == "coding" => {
                Ok((200, serde_json::to_value(receipt)?))
            }
            _ => Ok((
                404,
                serde_json::json!({"error":{"code":"OPERATION_NOT_FOUND"}}),
            )),
        };
    }
    if method == "POST" && path == "/v1/operations" {
        cli.check_lifecycle_fence()?;
        let mut value: Value = serde_json::from_slice(body)?;
        let defaulted = crate::settings::apply_default_harness(&store, &mut value)?;
        crate::installation_defaults::apply_to_request(&store, &mut value)?;
        crate::models::admit_create_model(&store, &mut value)?;
        crate::models::admit_create_effort(&store, &mut value)?;
        let size_warnings = crate::workspace_size::admit_create(cli, &value)?;
        crate::manager_messages::resolve_create_manager(&store, &mut value)?;
        let mut request = request_from_json(&value)?;
        if let OperationRequest::Create { spec, .. } = &mut request {
            crate::claude_agents::require_no_agent_options(spec, defaulted)?;
            crate::claude_agents::require_claude_login(spec.harness.as_deref())?;
            crate::claude_agents::require_model_login(spec)?;
            crate::connectors::admit_create_connectors(spec)?;
        }
        let receipt = admit(&mut store, &request)?;
        crate::workspace_power::end_superseded_drain(&store, &receipt.workspace_id)?;
        if receipt.status != "completed" {
            let _ = wake.send(receipt.operation_id.clone());
        }
        return Ok((
            202,
            with_warnings(serde_json::to_value(receipt)?, size_warnings),
        ));
    }
    if let Some(operation_id) = path.strip_prefix("/v1/operations/")
        && method == "GET"
    {
        return match store.lifecycle_operation(operation_id) {
            Ok(receipt) => Ok((200, serde_json::to_value(receipt)?)),
            Err(_) => Ok((
                404,
                serde_json::json!({"error":{"code":"OPERATION_NOT_FOUND"}}),
            )),
        };
    }
    if method == "GET" && path == "/v1/workspaces" {
        let mut workspaces = store.list(true)?;
        enrich_runtime_status(cli, &mut workspaces)?;
        return Ok((200, serde_json::to_value(workspaces)?));
    }
    if let Some(id) = path.strip_prefix("/v1/workspaces/")
        && method == "GET"
    {
        return match store.find(id) {
            Ok(mut workspace) if workspace.id == id => {
                enrich_runtime_status(cli, std::slice::from_mut(&mut workspace))?;
                Ok((200, serde_json::to_value(workspace)?))
            }
            _ => Ok((
                404,
                serde_json::json!({"error":{"code":"WORKSPACE_NOT_FOUND"}}),
            )),
        };
    }
    // TASK-310: change a ready workspace's limits in place. One at a time
    // with the workspace's updates, which re-render its Pods.
    if let Some(id) = path
        .strip_prefix("/v1/workspaces/")
        .and_then(|path| path.strip_suffix("/resize"))
        && method == "POST"
    {
        cli.check_lifecycle_fence()?;
        let value: Value = serde_json::from_slice(body)?;
        if let Some(field) = value
            .as_object()
            .context("resize request must be an object")?
            .keys()
            .find(|key| !["cpu", "memory"].contains(&key.as_str()))
        {
            anyhow::bail!("resize request has unknown field `{field}`");
        }
        let lock = update_locks().of(id);
        let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let resized = crate::workspace_size::resize(
            cli,
            &mut store,
            id,
            value["cpu"].as_str(),
            value["memory"].as_str(),
        )?;
        return Ok((200, resized));
    }
    // ADM-86: another name for a workspace, whose ID stays the same.
    if let Some(id) = path
        .strip_prefix("/v1/workspaces/")
        .and_then(|path| path.strip_suffix("/rename"))
        && method == "POST"
    {
        #[derive(serde::Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Rename {
            name: String,
        }
        cli.check_lifecycle_fence()?;
        let request: Rename = serde_json::from_slice(body)?;
        let renamed = store.rename_workspace(id, &request.name)?;
        return Ok((200, serde_json::to_value(renamed)?));
    }
    if let Some(id) = path
        .strip_prefix("/v1/workspaces/")
        .and_then(|path| path.strip_suffix("/herdr"))
        && method == "PUT"
    {
        cli.check_lifecycle_fence()?;
        let value: Value = serde_json::from_slice(body)?;
        let space = value["spaceId"].as_str();
        return match store.bind_herdr_space(id, space) {
            Ok(workspace) => Ok((200, serde_json::to_value(workspace)?)),
            Err(error) if lifecycle_unavailable(&error) => Err(error),
            Err(error) => Ok((
                404,
                serde_json::json!({"error":{"code":"WORKSPACE_NOT_FOUND","message":format!("{error:#}")}}),
            )),
        };
    }
    if let Some((id, endpoint)) = path
        .strip_prefix("/v1/workspaces/")
        .and_then(|path| path.split_once("/runtime/"))
    {
        cli.check_lifecycle_fence()?;
        if method == "POST" && endpoint == "authorize" {
            let request: RuntimeAuthorizeRequest = serde_json::from_slice(body)?;
            if let Some(call) =
                crate::workspace_power::authorize_lifecycle_call(authorization, id, &request.action)
            {
                return Ok((200, call?));
            }
            if let Some(delivery) = crate::manager_messages::authorize_agent_message_delivery(
                authorization,
                id,
                &request.action,
            ) {
                return Ok((200, delivery?));
            }
            ensure!(
                request.action != "message",
                "runtime caller is not authorized for workspace {id}: agent messages arrive only through the lifecycle"
            );
            let target =
                authorize_workspace_action(cli, &store, id, &request.action, authorization)?;
            let mut stopping = target.phase == crate::workspace_power::STOPPING;
            // New work for an agent the lifecycle is stopping because it was
            // idle: it isn't any more (ADM-198).
            if stopping
                && matches!(
                    request.action.as_str(),
                    "prompt" | "resume" | "bash" | "goal" | "loop"
                )
                && let Some(start) = crate::workspace_power::cancel_idle_stop(&mut store, &target)?
            {
                let _ = wake.send(start);
                stopping = false;
            }
            ensure!(
                !stopping || !matches!(request.action.as_str(), "prompt" | "resume" | "bash"),
                "workspace {} is stopping and takes no new work; adm start {} cancels a stop that still waits",
                target.name,
                target.name
            );
            // Ending a goal or loop is how a stop gets done, so the runner
            // refuses only new ones.
            return Ok((200, serde_json::json!({"allowed":true,"stopping":stopping})));
        }
        let request: RuntimeLeaseRequest = serde_json::from_slice(body)?;
        ensure!(
            uuid::Uuid::parse_str(&request.holder).is_ok(),
            "holder must be a Pod UID"
        );
        authorize_runtime(cli, id, &request.holder, authorization)?;
        // A start still delivers the prompts that waited for it: the runner
        // resumes no turn of its own before them (ADM-68).
        let is_starting = |store: &crate::workspaces::WorkspaceStore| -> Result<bool> {
            Ok(store.find(id)?.phase == crate::workspace_power::STARTING)
        };
        let lease = match (method, endpoint) {
            ("POST", "lease") => {
                ensure!(
                    request.fencing_token.is_none(),
                    "lease acquisition must not include fencingToken"
                );
                let claim =
                    match store.claim_runtime_lease(id, &request.holder, RUNTIME_LEASE_SECONDS) {
                        Err(error) if format!("{error:#}").contains("held by another pod") => {
                            revoke_lease_of_moved_workspace(cli, &mut store, id, &request.holder)?;
                            store.claim_runtime_lease(id, &request.holder, RUNTIME_LEASE_SECONDS)
                        }
                        claim => claim,
                    };
                let (fencing_token, expires_at) = claim?;
                crate::workspace_power::notify_power_changed();
                serde_json::json!({"workspaceId":id,"holder":request.holder,"fencingToken":fencing_token,"expiresAt":expires_at,"starting":is_starting(&store)?})
            }
            ("POST", "lease/renew") => {
                let fencing_token = request
                    .fencing_token
                    .context("lease renewal needs fencingToken")?;
                let expires_at = store.renew_runtime_lease(
                    id,
                    &request.holder,
                    fencing_token,
                    RUNTIME_LEASE_SECONDS,
                )?;
                let maintenance_id =
                    store.runtime_maintenance_for_lease(id, &request.holder, fencing_token)?;
                let workspace = store.find(id)?;
                let idle_stop_after = crate::workspace_power::idle_stop_limit(&store, &workspace)?;
                notify_runtime_maintenance_changed();
                crate::workspace_power::notify_power_changed();
                serde_json::json!({"workspaceId":id,"holder":request.holder,"fencingToken":fencing_token,"expiresAt":expires_at,"maintenanceId":maintenance_id,"idleStopAfterSeconds":idle_stop_after,"name":workspace.name,"starting":is_starting(&store)?})
            }
            ("POST", "lease/ack") => {
                let fencing_token = request
                    .fencing_token
                    .context("maintenance acknowledgement needs fencingToken")?;
                let acknowledged = store.acknowledge_runtime_maintenance(
                    id,
                    &request.holder,
                    fencing_token,
                    request
                        .maintenance_id
                        .as_deref()
                        .context("maintenance acknowledgement needs maintenanceId")?,
                    request
                        .expires_at
                        .context("maintenance acknowledgement needs expiresAt")?,
                )?;
                match acknowledged {
                    crate::workspaces::RuntimeMaintenanceAck::Acknowledged => {
                        notify_runtime_maintenance_changed();
                        serde_json::json!({"acknowledged":true})
                    }
                    crate::workspaces::RuntimeMaintenanceAck::WindowEnded => {
                        eprintln!(
                            "adm lifecycle runtime maintenance ack for ended window {} from workspace {id} holder {} answered window-ended; its lease stays valid",
                            request.maintenance_id.as_deref().unwrap_or_default(),
                            request.holder
                        );
                        serde_json::json!({"acknowledged":false,"reason":"window-ended"})
                    }
                }
            }
            // ADM-198: the runner has seen its agent idle for the whole
            // `coding-agent-idle-stop` period, on a lease renewal.
            ("POST", "idle-stop") => {
                let fencing_token = request
                    .fencing_token
                    .context("an idle stop needs fencingToken")?;
                store.check_runtime_lease(id, &request.holder, fencing_token)?;
                let idle_seconds = request
                    .idle_seconds
                    .context("an idle stop needs idleSeconds")?;
                let maintenance = store
                    .runtime_maintenance_for_lease(id, &request.holder, fencing_token)?
                    .is_some();
                let stop = if maintenance {
                    None
                } else {
                    crate::workspace_power::admit_idle_stop(&mut store, id, idle_seconds)?
                };
                if let Some(operation_id) = &stop {
                    let _ = wake.send(operation_id.clone());
                }
                serde_json::json!({"operationId":stop})
            }
            ("POST", "check") => {
                let fencing_token = request
                    .fencing_token
                    .context("runtime check needs fencingToken")?;
                store.check_runtime_lease(id, &request.holder, fencing_token)?;
                serde_json::json!({"valid":true})
            }
            _ => return Ok((404, serde_json::json!({"error":{"code":"NOT_FOUND"}}))),
        };
        return Ok((200, lease));
    }
    Ok((404, serde_json::json!({"error":{"code":"NOT_FOUND"}})))
}

/// The lifecycle could not ask Kubernetes to review a runtime token. Runners treat
/// this 503 as lifecycle unavailability and wait, rather than as a fence rejection.
#[derive(Debug)]
struct KubernetesApiUnavailable(String);

impl std::fmt::Display for KubernetesApiUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for KubernetesApiUnavailable {}

#[derive(Debug)]
struct ProviderAuthUnavailable;

impl std::fmt::Display for ProviderAuthUnavailable {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("provider authentication authority is unavailable")
    }
}

impl std::error::Error for ProviderAuthUnavailable {}

pub(crate) fn proxy_provider_auth(method: &str, path: &str, body: &[u8]) -> Result<(u16, Value)> {
    let login_route = path
        .strip_prefix("/v1/provider-auth/login/")
        .is_some_and(|tail| match tail.split_once('/') {
            Some((operation, suffix)) => {
                uuid::Uuid::parse_str(operation).is_ok() && matches!(suffix, "events" | "reply")
            }
            None => uuid::Uuid::parse_str(tail).is_ok(),
        });
    ensure!(
        matches!(
            path,
            "/v1/provider-auth/providers"
                | "/v1/provider-auth/login"
                | "/v1/provider-auth/logout"
                | "/v1/provider-auth/resolve"
                | "/v1/provider-auth/catalog"
        ) || path.starts_with("/v1/provider-auth/login/") && login_route
            || is_connector_route(method, path)
            || is_agents_file_route(method, path)
            || is_claude_credentials_route(method, path)
            || is_repos_route(method, path)
            || is_infisical_route(method, path),
        "unknown provider auth route"
    );
    ensure!(
        matches!(method, "GET" | "POST" | "DELETE")
            || (method == "PUT" && path == "/v1/agents-file"),
        "unsupported provider auth method"
    );
    // A login's events request waits for the user (device code, OAuth page),
    // so it has no timeout; reqwest's default would end it at 30s.
    let client = if path.ends_with("/events") {
        reqwest::blocking::Client::builder().timeout(None).build()?
    } else {
        reqwest::blocking::Client::new()
    };
    let response = client
        .request(
            reqwest::Method::from_bytes(method.as_bytes())?,
            format!(
                "{}{path}",
                std::env::var("ADM_PROVIDER_AUTH_URL")
                    .unwrap_or_else(|_| "http://127.0.0.1:7434".to_owned())
            ),
        )
        .body(body.to_vec())
        .send()
        .map_err(|_| anyhow::Error::new(ProviderAuthUnavailable))?;
    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .map_err(|_| anyhow::Error::new(ProviderAuthUnavailable))?;
    if status >= 500 {
        return Err(anyhow::Error::new(ProviderAuthUnavailable));
    }
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).context("decode provider authentication response")?
    };
    Ok((status, value))
}

/// Installation MCP connector routes served by the shared authority: the
/// token-free runtime catalog and access tokens for Pods, and administration
/// (add, remove, sign-in, logout) for lifecycle-credential callers.
/// The cluster's repository-provider login: operator administration, and the
/// two runtime routes coding Pods use (TASK-111).
fn is_runtime_repos_route(method: &str, path: &str) -> bool {
    (method == "GET" && path == "/v1/runtime/repos/token")
        || (method == "POST" && path == "/v1/runtime/repos/rejected")
}

fn is_repos_route(method: &str, path: &str) -> bool {
    if is_runtime_repos_route(method, path) {
        return true;
    }
    match (method, path) {
        ("GET", "/v1/repos/status")
        | (
            "POST",
            "/v1/repos/login" | "/v1/repos/logout" | "/v1/repos/check" | "/v1/repos/create",
        ) => true,
        _ => path
            .strip_prefix("/v1/repos/login/")
            .is_some_and(|tail| match tail.split_once('/') {
                Some((operation, suffix)) => {
                    method == "GET"
                        && suffix == "events"
                        && uuid::Uuid::parse_str(operation).is_ok()
                }
                None => method == "DELETE" && uuid::Uuid::parse_str(tail).is_ok(),
            }),
    }
}

/// The installation's Infisical machine identity (TASK-138): operator
/// administration and the coding Pods' token route.
fn is_runtime_infisical_route(method: &str, path: &str) -> bool {
    method == "GET" && path == "/v1/runtime/infisical/token"
}

fn is_infisical_route(method: &str, path: &str) -> bool {
    is_runtime_infisical_route(method, path)
        || matches!(
            (method, path),
            ("GET", "/v1/infisical/status")
                | ("POST", "/v1/infisical/login" | "/v1/infisical/logout")
        )
}

fn is_claude_credentials_route(method: &str, path: &str) -> bool {
    method == "POST" && path == "/v1/runtime/claude/credentials"
}

fn is_agents_file_route(method: &str, path: &str) -> bool {
    (matches!(method, "GET" | "PUT") && path == "/v1/agents-file")
        || (method == "GET" && path == "/v1/runtime/agents-file")
}

fn is_connector_route(method: &str, path: &str) -> bool {
    if method == "POST"
        && matches!(
            path,
            "/v1/runtime/connectors/catalog" | "/v1/runtime/connectors/token"
        )
    {
        return true;
    }
    if path == "/v1/connectors" {
        return matches!(method, "GET" | "POST");
    }
    let Some(rest) = path.strip_prefix("/v1/connectors/") else {
        return false;
    };
    let (name, action) = rest.split_once('/').unwrap_or((rest, ""));
    let valid_name = name.len() <= 32
        && name.starts_with(|c: char| c.is_ascii_lowercase())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    valid_name
        && matches!(
            (method, action),
            ("DELETE", "")
                | ("POST", "access")
                | ("POST", "logout")
                | ("POST", "sign-in")
                | ("DELETE", "sign-in")
                | ("POST", "sign-in/complete")
        )
}

fn enrich_runtime_status(cli: &crate::Cli, workspaces: &mut [Workspace]) -> Result<()> {
    if !workspaces
        .iter()
        .any(|workspace| workspace.phase != "deleted")
    {
        return Ok(());
    }
    // Real bytes on disk per workspace (work + scratch, per copy) from
    // Longhorn, read alongside the Pods and runtimes (TASK-87, TASK-114).
    let (result, disk) = thread::scope(|scope| {
        let disk = scope.spawn(|| crate::longhorn_storage::namespace_disk_use_bounded(cli));
        let result = enrich_pods_and_runtimes(cli, workspaces);
        (result, disk.join())
    });
    let disk = disk.unwrap_or_else(|_| Err(anyhow::anyhow!("Longhorn disk read panicked")));
    // A queued agent has no Pod yet: its activity is its place in line.
    crate::agent_queue::show_places_in_line(cli, workspaces);
    crate::workspace_power::show_power_phases(cli, workspaces)?;
    // What a running create, update or destroy is doing (ADM-221).
    let operations = cli.store()?.running_operations()?;
    for workspace in workspaces
        .iter_mut()
        .filter(|workspace| workspace.phase != "deleted")
    {
        let status = workspace
            .runtime_status
            .get_or_insert_with(|| serde_json::json!({}));
        if let Some((kind, stage)) = operations.get(&workspace.id) {
            status["operation"] = serde_json::json!({"kind":kind,"stage":stage});
        }
        match &disk {
            Ok(totals) => {
                status["diskBytes"] = serde_json::json!(
                    totals
                        .iter()
                        .find(|(namespace, _)| *namespace == workspace.namespace)
                        .map_or(0, |(_, bytes)| *bytes)
                );
            }
            Err(error) => status["diskError"] = serde_json::json!(format!("{error:#}")),
        }
    }
    result
}

fn enrich_pods_and_runtimes(cli: &crate::Cli, workspaces: &mut [Workspace]) -> Result<()> {
    let deadline = Instant::now() + RUNTIME_STATUS_TIMEOUT;
    let pods = crate::workspaces::kubectl_bounded(
        cli,
        &[
            "get",
            "pods",
            "--all-namespaces",
            "-l",
            "app.kubernetes.io/managed-by=adm",
            "-o",
            "json",
        ],
        None,
    )
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).context("decode workspace Pod list"));
    match pods {
        Ok(pods) => {
            let mut requests = Vec::new();
            for (index, workspace) in workspaces
                .iter_mut()
                .enumerate()
                .filter(|(_, workspace)| workspace.phase != "deleted")
            {
                let matches = pods["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|pod| {
                        pod["metadata"]["namespace"] == workspace.namespace
                            && pod["metadata"]["labels"]["adm.dev/workspace-id"] == workspace.id
                            && pod["metadata"]["labels"]["app.kubernetes.io/managed-by"] == "adm"
                    })
                    .collect::<Vec<_>>();
                if matches.len() == 1 {
                    let mut status = pod_runtime_status(matches[0]);
                    status["activity"] = serde_json::json!({"status":"unavailable","error":"runtime status has not been queried"});
                    status["selectedModel"] = Value::Null;
                    match matches[0]["status"]["podIP"]
                        .as_str()
                        .and_then(|ip| ip.parse::<IpAddr>().ok())
                    {
                        Some(ip) => requests.push(RuntimeStatusTarget {
                            index,
                            workspace_id: workspace.id.clone(),
                            ip,
                        }),
                        None => {
                            status["activity"] = serde_json::json!({"status":"unavailable","error":"workspace Pod has no valid IP address"});
                        }
                    }
                    workspace.runtime_status = Some(status);
                } else if matches.is_empty() {
                    workspace.runtime_status = Some(
                        serde_json::json!({"podName":null,"nodeName":null,"podPhase":"Missing","ready":false,"activity":{"status":"unavailable","error":"workspace Pod is missing"},"selectedModel":null}),
                    );
                } else {
                    workspace.runtime_status = Some(
                        serde_json::json!({"error":"multiple Pods match the canonical workspace ID","activity":{"status":"unavailable","error":"multiple Pods match the canonical workspace ID"},"selectedModel":null}),
                    );
                }
            }
            collect_runtime_status(cli, workspaces, requests, deadline);
        }
        Err(error) => {
            for workspace in workspaces
                .iter_mut()
                .filter(|workspace| workspace.phase != "deleted")
            {
                workspace.runtime_status = Some(
                    serde_json::json!({"error":format!("runtime status unavailable: {error:#}"),"activity":{"status":"unavailable","error":format!("workspace Pod list unavailable: {error:#}").chars().take(2000).collect::<String>()},"selectedModel":null}),
                );
            }
        }
    }
    Ok(())
}

fn collect_runtime_status(
    cli: &crate::Cli,
    workspaces: &mut [Workspace],
    requests: Vec<RuntimeStatusTarget>,
    deadline: Instant,
) {
    let client = match reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(1))
        .build()
    {
        Ok(client) => client,
        Err(_) => {
            mark_runtime_status_unavailable(
                workspaces,
                &requests,
                "runtime status HTTP client is unavailable",
            );
            return;
        }
    };
    // Every runtime is read at once so a list costs one runtime round trip.
    let (sender, receiver) = mpsc::channel();
    thread::scope(|scope| {
        for target in requests.iter().cloned() {
            let sender = sender.clone();
            let client = client.clone();
            scope.spawn(move || {
                let host = match target.ip {
                    IpAddr::V4(ip) => ip.to_string(),
                    IpAddr::V6(ip) => format!("[{ip}]"),
                };
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    let _ = sender.send((
                        target.index,
                        Err("runtime status collection exceeded its 1-second deadline".to_owned()),
                    ));
                    return;
                }
                let endpoint = format!(
                    "http://{host}:{}/v1/workspaces/{}/runtime-status",
                    cli.runtime_status_port, target.workspace_id
                );
                let result = client
                    .get(endpoint)
                    .timeout(remaining)
                    .send()
                    // `{:#}` keeps the source chain (timeout, refused, DNS, ...);
                    // reqwest's own message only says "error sending request".
                    .map_err(|error| {
                        format!(
                            "runtime status request failed: {:#}",
                            anyhow::Error::new(error)
                        )
                    })
                    .and_then(|response| {
                        let status = response.status();
                        if !status.is_success() {
                            // A runner waiting for its lease says why in its error
                            // body; keep that cause instead of a bare status.
                            let mut body = Vec::new();
                            let _ = response
                                .take(MAX_RUNTIME_STATUS_BYTES)
                                .read_to_end(&mut body);
                            let reported = serde_json::from_slice::<Value>(&body)
                                .ok()
                                .and_then(|value| {
                                    let code = value["error"]["code"].as_str()?.to_owned();
                                    let message = value["error"]["message"].as_str()?.to_owned();
                                    Some(format!(": {code}: {message}"))
                                })
                                .unwrap_or_default();
                            return Err(format!("runtime status returned HTTP {status}{reported}"));
                        }
                        let mut body = Vec::new();
                        response
                            .take(MAX_RUNTIME_STATUS_BYTES + 1)
                            .read_to_end(&mut body)
                            .map_err(|error| {
                                format!(
                                    "read runtime status response failed: {:#}",
                                    anyhow::Error::new(error)
                                )
                            })?;
                        if body.len() as u64 > MAX_RUNTIME_STATUS_BYTES {
                            return Err("runtime status response exceeded 64 KiB".to_owned());
                        }
                        serde_json::from_slice::<Value>(&body)
                            .map_err(|_| "runtime status response is invalid JSON".to_owned())
                    });
                let _ = sender.send((target.index, result));
            });
        }
        drop(sender);
        for (index, result) in receiver {
            match result {
                Ok(report) if valid_runtime_status_report(&report) => {
                    if let Some(status) = workspaces[index].runtime_status.as_mut() {
                        let mut activity =
                            serde_json::json!({"status":report["activity"]["status"]});
                        if let Some(error) = report["activity"]["error"].as_str() {
                            activity["error"] = Value::String(error.chars().take(2000).collect());
                        }
                        if let Some(questions) = report["activity"].get("pendingQuestions") {
                            activity["pendingQuestions"] = questions.clone();
                        }
                        status["activity"] = activity;
                        status["selectedModel"] = report.get("selectedModel")
                            .filter(|model| !model.is_null())
                            .map(|model| serde_json::json!({"provider":model["provider"],"id":model["id"]}))
                            .unwrap_or(Value::Null);
                        // Installation MCP connectors this runtime cannot use.
                        status["connectors"] = report
                            .get("connectors")
                            .cloned()
                            .unwrap_or_else(|| Value::Array(Vec::new()));
                        if let Some(browser) = report.get("browser") {
                            status["browser"] = browser.clone();
                        }
                        if let Some(agents_file) = report.get("agentsFile") {
                            status["agentsFile"] = agents_file.clone();
                        }
                        // The armed or failed wakeup (ADM-192); none clears it.
                        status["wakeup"] = report.get("wakeup").cloned().unwrap_or(Value::Null);
                        if let Some(idle) = report.get("idle") {
                            status["idle"] = idle.clone();
                        }
                        // Claude Code runs here (the in-Pod marker, TASK-240).
                        if report["claudeCode"] == true {
                            status["claudeCode"] = Value::Bool(true);
                        }
                    }
                }
                Ok(_) => set_runtime_activity_unavailable(
                    &mut workspaces[index],
                    "runtime returned an invalid status report",
                ),
                Err(error) => set_runtime_activity_unavailable(&mut workspaces[index], &error),
            }
        }
    });
}

fn valid_agents_file_report(agents_file: &Value) -> bool {
    let Some(object) = agents_file.as_object() else {
        return false;
    };
    if object
        .keys()
        .any(|key| !["source", "status", "revision", "error"].contains(&key.as_str()))
        || agents_file["source"] != "installation"
    {
        return false;
    }
    let revision_ok =
        agents_file["revision"].is_null() || agents_file["revision"].as_u64().is_some();
    let error = agents_file["error"].as_str();
    match agents_file["status"].as_str() {
        Some("current") => {
            agents_file["revision"].as_u64().is_some()
                && error.is_none_or(|error| error.len() <= 2000)
        }
        Some("unavailable") => {
            revision_ok && error.is_some_and(|error| !error.is_empty() && error.len() <= 2000)
        }
        _ => false,
    }
}

/// A runtime's armed or failed wakeup (ADM-192, `runtimeWakeupReport` in
/// packages/runner/src/main.ts).
fn valid_wakeup_report(wakeup: &Value) -> bool {
    wakeup.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| ["status", "at", "target", "reason", "error"].contains(&key.as_str()))
    }) && ["pending", "failed"].contains(&wakeup["status"].as_str().unwrap_or(""))
        && wakeup["at"].as_u64().is_some()
        && ["pi", "claude"].contains(&wakeup["target"].as_str().unwrap_or(""))
        && wakeup["reason"]
            .as_str()
            .is_some_and(|reason| reason.chars().count() <= 1000)
        && wakeup.get("error").is_none_or(|error| {
            error
                .as_str()
                .is_some_and(|error| error.chars().count() <= 2000)
        })
}

/// How long a coding agent has been idle, or what keeps it from counting as
/// idle (ADM-198, packages/runner/src/idle.ts).
fn valid_idle_report(idle: &Value) -> bool {
    idle.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| ["forSeconds", "blockedBy", "stopsAfterSeconds"].contains(&key.as_str()))
    }) && idle["forSeconds"].as_u64().is_some()
        && idle
            .get("stopsAfterSeconds")
            .is_none_or(|limit| limit.as_u64().is_some())
        && idle.get("blockedBy").is_none_or(|reasons| {
            reasons.as_array().is_some_and(|reasons| {
                reasons.len() <= 16
                    && reasons.iter().all(|reason| {
                        reason
                            .as_str()
                            .is_some_and(|reason| reason.chars().count() <= 500)
                    })
            })
        })
}

fn valid_runtime_status_report(report: &Value) -> bool {
    let activity = &report["activity"];
    let status = activity["status"].as_str();
    if !activity.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| ["status", "error", "pendingQuestions"].contains(&key.as_str()))
    }) || !status.is_some_and(|status| {
        // `waiting`: a Claude Code agent is asking a question (TASK-141).
        [
            "needs_model",
            "running",
            "error",
            "idle",
            "unavailable",
            "waiting",
            // A workspace with no agent (harness none, TASK-268).
            "none",
        ]
        .contains(&status)
    }) {
        return false;
    }
    if activity["error"]
        .as_str()
        .is_some_and(|error| error.len() > 2000)
    {
        return false;
    }
    // A waiting Claude Code agent's AskUserQuestion (TASK-161).
    if activity
        .get("pendingQuestions")
        .is_some_and(|questions| status != Some("waiting") || !questions.is_array())
    {
        return false;
    }
    if report
        .get("claudeCode")
        .is_some_and(|claude| !claude.is_boolean())
    {
        return false;
    }
    if let Some(wakeup) = report.get("wakeup")
        && !valid_wakeup_report(wakeup)
    {
        return false;
    }
    if let Some(idle) = report.get("idle")
        && !valid_idle_report(idle)
    {
        return false;
    }
    if let Some(agents_file) = report.get("agentsFile")
        && !valid_agents_file_report(agents_file)
    {
        return false;
    }
    if let Some(browser) = report.get("browser")
        && !browser.as_object().is_some_and(|object| {
            object
                .keys()
                .all(|key| ["status", "error"].contains(&key.as_str()))
        } && ["idle", "connected", "error"].contains(&browser["status"].as_str().unwrap_or(""))
            && browser.get("error").is_none_or(|error| {
                error.as_str().is_some_and(|error| error.len() <= 2000)
            }))
    {
        return false;
    }
    if let Some(connectors) = report.get("connectors")
        && !connectors.as_array().is_some_and(|connectors| {
            connectors.len() <= 64
                && connectors.iter().all(|connector| {
                    connector.as_object().is_some_and(|object| {
                        object
                            .keys()
                            .all(|key| ["name", "status", "error"].contains(&key.as_str()))
                    }) && connector["name"]
                        .as_str()
                        .is_some_and(|name| !name.is_empty() && name.len() <= 32)
                        && connector["status"].as_str().is_some_and(|status| {
                            ["connected", "sign_in_required", "error"].contains(&status)
                        })
                        && connector.get("error").is_none_or(|error| {
                            error.as_str().is_some_and(|error| error.len() <= 2000)
                        })
                })
        })
    {
        return false;
    }
    if let Some(model) = report.get("selectedModel").filter(|model| !model.is_null())
        && (!model.is_object()
            || model["provider"].as_str().is_none_or(str::is_empty)
            || model["id"].as_str().is_none_or(str::is_empty)
            || !model.as_object().is_some_and(|object| {
                object
                    .keys()
                    .all(|key| ["provider", "id"].contains(&key.as_str()))
            }))
    {
        return false;
    }
    true
}

fn mark_runtime_status_unavailable(
    workspaces: &mut [Workspace],
    requests: &[RuntimeStatusTarget],
    cause: &str,
) {
    for target in requests {
        set_runtime_activity_unavailable(&mut workspaces[target.index], cause);
    }
}

fn set_runtime_activity_unavailable(workspace: &mut Workspace, cause: &str) {
    if let Some(status) = workspace.runtime_status.as_mut() {
        status["activity"] = serde_json::json!({"status":"unavailable","error":cause});
        status["selectedModel"] = Value::Null;
    }
}

fn pod_runtime_status(pod: &Value) -> Value {
    let statuses = pod["status"]["containerStatuses"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let ready = pod["status"]["phase"] == "Running"
        && !statuses.is_empty()
        && statuses.iter().all(|status| status["ready"] == true);
    let container_reason = statuses.iter().find_map(|status| {
        status["state"]["waiting"]["reason"]
            .as_str()
            .or_else(|| status["state"]["terminated"]["reason"].as_str())
    });
    let failed = pod["status"]["phase"] == "Failed";
    serde_json::json!({
        "podName":pod["metadata"]["name"],
        "podIP":pod["status"]["podIP"],
        "nodeName":pod["spec"]["nodeName"],
        "podPhase":pod["status"]["phase"],
        "ready":ready,
        "containerReason":container_reason,
        "error":if failed { pod["status"]["message"].as_str().or(pod["status"]["reason"].as_str()) } else { None },
    })
}

/// TASK-91: a workspace whose lease holder Pod no longer exists has moved
/// (adm-failover force deleted it, an eviction, `kubectl delete pod`). Revoke
/// the old holder so the replacement claims now instead of crash-looping until
/// the 300 s lease runs out; a partitioned old runner gets 403 on its next renew.
/// While the holder Pod still exists, nothing is revoked and the claim stays 403.
fn revoke_lease_of_moved_workspace(
    cli: &crate::Cli,
    store: &mut WorkspaceStore,
    workspace_id: &str,
    new_holder: &str,
) -> Result<()> {
    let Some(old_holder) = store.runtime_lease_holder(workspace_id)? else {
        return Ok(());
    };
    if revoke_lease_if_holder_pod_gone(
        cli,
        store,
        workspace_id,
        &old_holder,
        &format!("moved-to:{new_holder}"),
    )? {
        eprintln!(
            "adm lifecycle: revoked runtime lease of workspace {workspace_id} holder {old_holder}: its Pod is gone; Pod {new_holder} takes over"
        );
    }
    Ok(())
}

/// Revokes `holder`'s lease when its Pod no longer exists: nothing is left to
/// fence or to acknowledge. Returns whether it revoked.
fn revoke_lease_if_holder_pod_gone(
    cli: &crate::Cli,
    store: &mut WorkspaceStore,
    workspace_id: &str,
    holder: &str,
    reason: &str,
) -> Result<bool> {
    let workspace = store.find(workspace_id)?;
    let pods: Value = serde_json::from_slice(&crate::workspaces::kubectl(
        cli,
        &[
            "get",
            "pods",
            "-n",
            &workspace.namespace,
            "-l",
            &format!("adm.dev/workspace-id={workspace_id}"),
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode workspace Pod list")?;
    let holder_pod_exists = pods["items"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|pod| pod["metadata"]["uid"] == holder);
    if holder_pod_exists {
        return Ok(false);
    }
    store.revoke_runtime_lease_of_holder(workspace_id, holder, reason)
}

/// Before a controller update waits for every leased runtime to acknowledge,
/// release the leases whose Pod is gone (a crash loop or a dead node): they
/// can never acknowledge, and they blocked `adm update` for up to a lease's
/// 300 s, including the update that would fix that workspace (2026-12-03).
fn revoke_leases_of_gone_pods(cli: &crate::Cli, store: &mut WorkspaceStore) -> Result<()> {
    for (workspace_id, holder) in store.active_runtime_leases()? {
        if revoke_lease_if_holder_pod_gone(cli, store, &workspace_id, &holder, "holder-pod-gone")? {
            eprintln!(
                "adm lifecycle: revoked runtime lease of workspace {workspace_id} holder {holder}: its Pod is gone, so it cannot acknowledge controller maintenance"
            );
        }
    }
    Ok(())
}

fn authorize_runtime(
    cli: &crate::Cli,
    workspace_id: &str,
    holder: &str,
    authorization: &str,
) -> Result<()> {
    let identity = review_runtime_token(cli, authorization)?;
    let workspace = cli.store()?.find(workspace_id)?;
    let expected_user = format!("system:serviceaccount:{}:adm-runtime", workspace.namespace);
    ensure!(
        identity.username == expected_user && identity.pod_uid == holder,
        "runtime caller is not authorized for workspace"
    );
    Ok(())
}

/// How long a successful runtime TokenReview is reused, at most; never past the
/// token's own `exp` (TASK-96). Before this every authenticated runtime request
/// started a `kubectl create --raw` TokenReview.
const RUNTIME_IDENTITY_CACHE_SECONDS: u64 = 60;

/// A runtime caller's reviewed identity. `owner_pod_confirmed` records that the
/// Pod named by the token was found in its workspace namespace with the ADM
/// labels; a Pod-bound token stops reviewing once that Pod is deleted.
#[derive(Clone)]
struct RuntimeIdentity {
    token_digest: TokenDigest,
    username: String,
    pod_uid: String,
    owner_pod_confirmed: bool,
}

/// Reviewed runtime identities by token SHA-256, each with its expiry.
static RUNTIME_IDENTITY_CACHE: Mutex<BTreeMap<TokenDigest, (RuntimeIdentity, Instant)>> =
    Mutex::new(BTreeMap::new());

/// The `exp` claim of a ServiceAccount JWT. TokenReview has already verified its
/// signature by the time this is read.
fn runtime_token_expiry_unix(token: &str) -> Option<u64> {
    use base64::Engine;
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token.split('.').nth(1)?)
        .ok()?;
    serde_json::from_slice::<Value>(&claims).ok()?["exp"].as_u64()
}

fn cached_runtime_identity(token_digest: &TokenDigest) -> Option<RuntimeIdentity> {
    let cache = RUNTIME_IDENTITY_CACHE
        .lock()
        .expect("runtime identity cache lock");
    let (identity, expires_at) = cache.get(token_digest)?;
    (Instant::now() < *expires_at).then(|| identity.clone())
}

fn cache_runtime_identity(token: &str, identity: &RuntimeIdentity) {
    let now_unix = crate::workspaces::now();
    let lifetime =
        runtime_token_expiry_unix(token).map_or(RUNTIME_IDENTITY_CACHE_SECONDS, |expiry| {
            expiry
                .saturating_sub(now_unix)
                .min(RUNTIME_IDENTITY_CACHE_SECONDS)
        });
    let now = Instant::now();
    let mut cache = RUNTIME_IDENTITY_CACHE
        .lock()
        .expect("runtime identity cache lock");
    cache.retain(|_, (_, expires_at)| now < *expires_at);
    if lifetime > 0 {
        cache.insert(
            identity.token_digest,
            (identity.clone(), now + Duration::from_secs(lifetime)),
        );
    }
}

fn confirm_runtime_owner_pod(token_digest: &TokenDigest) {
    if let Some((identity, _)) = RUNTIME_IDENTITY_CACHE
        .lock()
        .expect("runtime identity cache lock")
        .get_mut(token_digest)
    {
        identity.owner_pod_confirmed = true;
    }
}

fn review_runtime_token(cli: &crate::Cli, authorization: &str) -> Result<RuntimeIdentity> {
    let token = authorization
        .strip_prefix("Bearer ")
        .context("runtime bearer token required")?;
    ensure!(
        !token.is_empty() && !token.contains('\n'),
        "invalid runtime bearer token"
    );
    let token_digest = TokenDigest::of(token);
    if let Some(identity) = cached_runtime_identity(&token_digest) {
        return Ok(identity);
    }
    let review_request = serde_json::json!({
        "apiVersion":"authentication.k8s.io/v1",
        "kind":"TokenReview",
        "spec":{"token":token,"audiences":["adm-lifecycle"]}
    });
    let response = crate::workspaces::kubectl(
        cli,
        &[
            "create",
            "--raw",
            "/apis/authentication.k8s.io/v1/tokenreviews",
            "-f",
            "-",
        ],
        Some(&serde_json::to_vec(&review_request)?),
    )
    .map_err(|error| {
        anyhow::Error::new(KubernetesApiUnavailable(format!(
            "TokenReview failed: {error:#}"
        )))
    })?;
    let review: Value = serde_json::from_slice(&response)?;
    ensure!(
        review["status"]["authenticated"] == true,
        "runtime caller is not authorized for workspace"
    );
    ensure!(
        review["status"]["audiences"]
            .as_array()
            .is_some_and(|audiences| audiences.iter().any(|audience| audience == "adm-lifecycle")),
        "runtime token has the wrong audience"
    );
    let username = review["status"]["user"]["username"]
        .as_str()
        .context("runtime identity is missing")?
        .to_owned();
    let pod_uid = review["status"]["user"]["extra"]["authentication.kubernetes.io/pod-uid"][0]
        .as_str()
        .context("runtime ServiceAccount token is not bound to a Pod")?
        .to_owned();
    ensure!(
        uuid::Uuid::parse_str(&pod_uid).is_ok(),
        "runtime ServiceAccount token is not bound to a Pod"
    );
    let identity = RuntimeIdentity {
        token_digest,
        username,
        pod_uid,
        owner_pod_confirmed: false,
    };
    cache_runtime_identity(token, &identity);
    Ok(identity)
}

fn authorize_workspace_action(
    cli: &crate::Cli,
    store: &WorkspaceStore,
    target_id: &str,
    action: &str,
    authorization: &str,
) -> Result<Workspace> {
    ensure!(
        matches!(
            action,
            "read"
                | "prompt"
                | "abort"
                | "resume"
                | "goal"
                | "loop"
                | "model"
                | "delete"
                | "status"
                | "resources"
                | "bash"
        ),
        "unknown runtime action"
    );
    let target = store.find(target_id)?;
    let source = authorize_runtime_caller(cli, store, authorization)?;
    if target.phase == "deleting" || target.phase == "deleted" {
        anyhow::bail!("workspace lifecycle is deleting");
    }
    ensure!(
        action != "status" || source.id == target.id,
        "runtime status is restricted to its own workspace"
    );
    ensure!(
        action != "resources" || (source.id == target.id && target.role == "coding"),
        "project resources are restricted to the owning coding workspace"
    );
    ensure!(
        action != "bash" || bash_action_allowed(&source.id, &source.role, &target.id, &target.role),
        "bash execution is restricted to the owning coding workspace"
    );
    ensure!(
        source.id == target.id || (source.role == "bot" && target.role == "coding"),
        "runtime caller is not authorized for workspace"
    );
    Ok(target)
}

fn bash_action_allowed(
    source_id: &str,
    source_role: &str,
    target_id: &str,
    target_role: &str,
) -> bool {
    source_id == target_id && source_role == "coding" && target_role == "coding"
}

pub(crate) fn authorize_runtime_caller(
    cli: &crate::Cli,
    store: &WorkspaceStore,
    authorization: &str,
) -> Result<Workspace> {
    let identity = review_runtime_token(cli, authorization)?;
    let pod_uid = &identity.pod_uid;
    let (service_account, name) = identity
        .username
        .rsplit_once(':')
        .context("runtime identity is invalid")?;
    ensure!(
        service_account.starts_with("system:serviceaccount:"),
        "runtime identity is invalid"
    );
    ensure!(
        name == "adm-runtime",
        "runtime ServiceAccount is not authorized for workspace"
    );
    let namespace = service_account
        .strip_prefix("system:serviceaccount:")
        .context("runtime identity is invalid")?;
    let source = store
        .list(true)?
        .into_iter()
        .find(|workspace| workspace.namespace == namespace)
        .context("runtime caller is not authorized for workspace")?;
    ensure!(
        source.phase != "deleting" && source.phase != "deleted",
        "runtime caller is not authorized for workspace"
    );
    // A token's Pod and the workspace owning its namespace never change, so one
    // lookup per reviewed token is enough (TASK-96).
    if !identity.owner_pod_confirmed {
        let pods = crate::workspaces::kubectl(
            cli,
            &[
                "get",
                "pods",
                "-n",
                &source.namespace,
                "-l",
                "app.kubernetes.io/managed-by=adm",
                "-o",
                "json",
            ],
            None,
        )?;
        let pods: Value = serde_json::from_slice(&pods).context("decode runtime owner Pod list")?;
        let live_owner_pods = pods["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|pod| {
                pod["metadata"]["namespace"] == source.namespace
                    && pod["metadata"]["uid"] == pod_uid.as_str()
                    && pod["metadata"]["labels"]["adm.dev/workspace-id"] == source.id
                    && pod["metadata"]["labels"]["app.kubernetes.io/managed-by"] == "adm"
            })
            .count();
        ensure!(
            live_owner_pods == 1,
            "runtime caller is not authorized for workspace"
        );
        confirm_runtime_owner_pod(&identity.token_digest);
    }
    store.check_runtime_owner(&source.id, pod_uid)?;
    Ok(source)
}

#[cfg(test)]
mod provider_auth_wait_tests {
    use super::*;
    use clap::Parser;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::mpsc,
        thread,
    };

    #[test]
    fn a_claude_agent_waiting_on_its_question_is_a_valid_activity() {
        // TASK-142: adm list and listAgents show a Claude Code agent's question.
        assert!(valid_runtime_status_report(
            &serde_json::json!({"activity":{"status":"waiting"}})
        ));
        assert!(!valid_runtime_status_report(
            &serde_json::json!({"activity":{"status":"asking"}})
        ));
    }

    #[test]
    fn bash_action_is_limited_to_the_owning_coding_workspace() {
        assert!(bash_action_allowed("code", "coding", "code", "coding"));
        assert!(!bash_action_allowed("bot", "bot", "bot", "bot"));
        assert!(!bash_action_allowed("bot", "bot", "code", "coding"));
        assert!(!bash_action_allowed("code", "coding", "other", "coding"));
        let error = anyhow::anyhow!("bash execution is restricted to the owning coding workspace");
        assert_eq!(
            runtime_http_error_status(&error, &error.to_string()),
            (403, "RUNTIME_FORBIDDEN")
        );
    }

    #[test]
    fn only_sqlites_busy_error_is_a_temporary_database_failure() {
        let sqlite = |code| {
            anyhow::Error::new(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(code),
                Some("database is locked".into()),
            ))
        };
        let status = |error: anyhow::Error| runtime_http_error_status(&error, &error.to_string());
        let unavailable = (503, "LIFECYCLE_UNAVAILABLE");
        assert_eq!(status(sqlite(rusqlite::ffi::SQLITE_BUSY)), unavailable);
        assert_eq!(
            status(sqlite(rusqlite::ffi::SQLITE_BUSY_SNAPSHOT).context("approve")),
            unavailable
        );
        // The type decides, never the text.
        let refused = (400, "INVALID_REQUEST");
        assert_eq!(status(sqlite(rusqlite::ffi::SQLITE_CONSTRAINT)), refused);
        assert_eq!(status(anyhow::anyhow!("database is locked")), refused);
    }

    #[test]
    fn projected_identity_bypass_is_limited_to_exact_runtime_routes() {
        assert!(is_runtime_auth_route("POST", "/v1/provider-auth/resolve"));
        assert!(is_runtime_auth_route("POST", "/v1/provider-auth/catalog"));
        assert!(!is_runtime_auth_route("GET", "/v1/provider-auth/catalog"));
        assert!(is_runtime_auth_route("GET", "/v1/runtime/workspaces"));
        assert!(is_runtime_auth_route("POST", "/v1/runtime/operations"));
        assert!(is_runtime_auth_route(
            "GET",
            "/v1/runtime/operations/00000000-0000-4000-8000-000000000001"
        ));
        assert!(is_runtime_auth_route("GET", "/v1/runtime/agents-file"));
        assert!(is_runtime_auth_route("GET", "/v1/runtime/repos/token"));
        assert!(!is_runtime_auth_route("POST", "/v1/repos/logout"));
        assert!(!is_runtime_auth_route("GET", "/v1/repos/status"));
        assert!(!is_runtime_auth_route("PUT", "/v1/agents-file"));
        assert!(!is_runtime_auth_route("GET", "/v1/agents-file"));
        assert!(!is_runtime_auth_route("POST", "/v1/provider-auth/logout"));
        assert!(!is_runtime_auth_route(
            "GET",
            "/v1/runtime/operations/../../provider-auth/logout"
        ));
        assert!(!is_runtime_auth_route(
            "POST",
            "/v1/runtime/operations/00000000-0000-4000-8000-000000000001"
        ));
    }

    #[test]
    fn arbitrary_pod_bearers_cannot_reach_provider_admin_routes_over_lifecycle_http() {
        let cli = crate::Cli::try_parse_from(["adm", "login"]).unwrap();
        let (wake, _receiver) = mpsc::channel();
        for path in [
            "/v1/provider-auth/logout",
            "/v1/runtime/operations/00000000-0000-4000-8000-000000000001/../provider-auth/logout",
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let client = thread::spawn(move || {
                let mut socket = TcpStream::connect(address).unwrap();
                write!(socket, "POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer arbitrary-pod-token\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}").unwrap();
                let mut response = String::new();
                socket.read_to_string(&mut response).unwrap();
                response
            });
            let (mut stream, _) = listener.accept().unwrap();
            handle_http(
                &cli,
                &wake,
                &TokenDigest::of("lifecycle-admin-secret"),
                None,
                &mut stream,
            )
            .unwrap();
            drop(stream);
            assert!(
                client
                    .join()
                    .unwrap()
                    .starts_with("HTTP/1.1 401 Unauthorized")
            );
        }
    }

    /// The activity `collect_runtime_status` reports for one workspace whose
    /// runner is `answer`, with `limit` to read it in.
    fn collected_activity(
        limit: Duration,
        answer: impl FnOnce(TcpStream) + Send + 'static,
    ) -> Value {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port().to_string();
        let runner = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let count = stream.read(&mut chunk).unwrap();
                assert!(count > 0);
                request.extend_from_slice(&chunk[..count]);
            }
            answer(stream);
        });
        let cli =
            crate::Cli::try_parse_from(["adm", "--runtime-status-port", &port, "list"]).unwrap();
        let id = "a1a1a1a1a1a14a1a8a1a1a1a1a1a1a1a";
        let mut workspaces: Vec<Workspace> = vec![
            serde_json::from_value(serde_json::json!({
                "id":id, "name":"status-test", "role":"coding", "namespace":"adm-status-test",
                "phase":"ready", "image":"adm-dev:test", "storage_class":"test",
                "storage_size":"1Gi", "cpu":"1", "memory":"1Gi", "agent_enabled":true,
                "repositories":false, "catalog":{}, "model":null, "created_at":1,
                "runtime_status":{}
            }))
            .unwrap(),
        ];
        let target = RuntimeStatusTarget {
            index: 0,
            workspace_id: id.into(),
            ip: "127.0.0.1".parse().unwrap(),
        };
        collect_runtime_status(&cli, &mut workspaces, vec![target], Instant::now() + limit);
        runner.join().unwrap();
        workspaces[0].runtime_status.as_ref().unwrap()["activity"].clone()
    }

    #[test]
    fn a_starting_runner_s_own_cause_reaches_its_activity() {
        // Distinguishes a lifecycle the runner cannot reach from an unavailable agent.
        let activity = collected_activity(Duration::from_secs(60), |mut stream| {
            let body = r#"{"error":{"code":"RUNTIME_STARTING","message":"Workspace runtime is waiting for its lifecycle lease: Workspace lifecycle lease request failed: The operation was aborted due to timeout"}}"#;
            write!(stream, "HTTP/1.1 503 Service Unavailable\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        assert_eq!(activity["status"], "unavailable");
        assert_eq!(
            activity["error"],
            "runtime status returned HTTP 503 Service Unavailable: RUNTIME_STARTING: Workspace runtime is waiting for its lifecycle lease: Workspace lifecycle lease request failed: The operation was aborted due to timeout"
        );
    }

    #[test]
    fn a_silent_runner_is_given_up_on_and_its_timeout_is_named() {
        // It never answers: it reads until the lifecycle closes the connection.
        let activity = collected_activity(RUNTIME_STATUS_TIMEOUT, |mut stream| {
            let mut chunk = [0; 1024];
            while stream.read(&mut chunk).is_ok_and(|count| count > 0) {}
        });
        assert_eq!(activity["status"], "unavailable");
        assert!(
            activity["error"]
                .as_str()
                .is_some_and(|error| error.contains("timed out")),
            "the cause names the underlying timeout, not only reqwest's top-level message: {activity}"
        );
    }

    #[test]
    fn provider_login_event_waits_for_browser_completion_without_standard_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (received_tx, received_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let _ = socket.read(&mut request).unwrap();
            received_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            let body = br#"{"event":{"type":"complete"},"done":true}"#;
            write!(
                socket,
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            socket.write_all(body).unwrap();
        });
        let url = format!("http://{address}");
        let client = thread::spawn(move || {
            request_with_token_wait(
                &url,
                Some("synthetic-lifecycle-token"),
                "GET",
                "/v1/provider-auth/login/op/events",
                None,
            )
        });
        received_rx.recv().unwrap();
        release_tx.send(()).unwrap();
        assert_eq!(client.join().unwrap().unwrap()["event"]["type"], "complete");
        server.join().unwrap();
    }
}
