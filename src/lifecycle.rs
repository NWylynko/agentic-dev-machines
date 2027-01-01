//! Durable lifecycle operation receipts shared by CLI, bots, and Herdr.

use crate::cluster::{KubernetesApiUnavailable, LIST_READ_LIMIT, READ_LIMIT, ask};
use crate::lifecycle_http::Call;
use crate::token_digest::TokenDigest;
use crate::workspaces::{Workspace, WorkspaceStore};
use anyhow::{Context, Result, ensure};
use k8s_openapi::api::{
    authentication::v1::{TokenReview, TokenReviewSpec},
    core::v1::Pod,
};
use kube::{
    Api, ResourceExt,
    api::{DynamicObject, ListParams, PostParams},
    core::{ApiResource, GroupVersionKind},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::Read,
    net::IpAddr,
    sync::{Arc, Condvar, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

/// Bound on collecting every runtime's activity for one directory read, connecting
/// included. Healthy reads take ~0.25 s live, so one hung runtime delays a list by at
/// most this. On a node without spare CPU a runtime can need over a second (ADM-323).
const RUNTIME_STATUS_TIMEOUT: Duration = Duration::from_secs(3);
/// A list that takes longer logs where the time went.
const SLOW_LIST: Duration = Duration::from_secs(1);
const MAX_RUNTIME_STATUS_BYTES: u64 = 64 * 1024;
pub(crate) const MAX_UPDATE_MAINTENANCE_SECONDS: u64 = 300;
const UPDATE_MAINTENANCE_ACK_TIMEOUT: Duration = Duration::from_secs(25);
static RUNTIME_MAINTENANCE_SIGNAL: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());
pub(crate) const WORKSPACE_PODS: &str = "app.kubernetes.io/managed-by=adm";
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
        /// Give a bot a browser Pod of its own (ADM-405); omitted when false so
        /// an older lifecycle during `adm update` accepts requests without it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        browser: bool,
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
    /// The bot whose Pod sent this create (`admit_bot_operation`, ADM-264).
    /// Never part of the request: a spec that names it is refused as unknown.
    #[serde(skip)]
    pub created_by_bot: Option<String>,
    /// The connector that only this bot gets (`src/bot_maker.rs`, ADM-386).
    /// Never part of the request, like the bot above.
    #[serde(skip)]
    pub own_connector: Option<crate::bot_maker::OwnConnector>,
    /// The template admission fills this create from (`src/templates.rs`, ADM-84).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// Where admission took the image from, when the create named none and its
    /// repository did (`src/dev_images.rs`, ADM-303); refused from a caller.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_from: Option<String>,
    /// The template's hidden MCP tools, as CONNECTOR:TOOL; refused from a caller.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hidden_tools: Vec<String>,
    /// The Tracker ticket a coding agent works on; its project and priority
    /// place the agent in Kueue's line (ADM-184).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// Starts outside the agent queue (`adm create --skip-queue`, ADM-197);
    /// refused from a bot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skip_queue: bool,
    /// A bot without control over agents and other bots (`src/no_control.rs`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_control: bool,
    /// A bot with its own isolated browser Pod (`adm create --role bot --browser`, ADM-404).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub browser: bool,
    /// The `adm-code` image of that browser Pod, filled in by the lifecycle
    /// from `ADM_CODE_IMAGE` at admission. Never part of the request: a spec
    /// that names it is refused as unknown.
    #[serde(skip)]
    pub browser_image: Option<String>,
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
            created_by_bot: None,
            own_connector: None,
            template: workspace.template.clone(),
            image_from: None,
            hidden_tools: workspace.hidden_tools.clone(),
            ticket: workspace.ticket.clone(),
            skip_queue: workspace.skip_queue,
            no_control: workspace.no_control,
            browser: workspace.browser_image.is_some(),
            browser_image: None,
            unknown_fields: serde_json::Map::new(),
        }
    }

    pub(crate) fn allocate(self, operation_id: &str) -> Result<Workspace> {
        crate::workspaces::validate_name(&self.name)?;
        let harness = crate::claude_agents::admit_harness(self.harness, &self.prompt)?;
        ensure!(
            self.role == "coding" || harness.as_deref() != Some(crate::claude_agents::AGY_HARNESS),
            "harness agy is only for coding workspaces; bots cannot run on agy yet: pass --harness pi or claude"
        );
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
        crate::no_control::require_bot(&self.role, self.no_control)?;
        crate::workspaces::require_bot_for_browser(&self.role, self.browser)?;
        ensure!(
            !self.browser || self.browser_image.is_some(),
            "create with --browser was not given its browser image at admission"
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
            created_by_bot: self.created_by_bot,
            harness,
            prompt: self.prompt,
            effort: self.effort,
            connectors: Some(connectors),
            own_connector: self.own_connector,
            template: self.template,
            hidden_tools: self.hidden_tools,
            ticket: self.ticket,
            ticket_url: None,
            skip_queue: self.skip_queue,
            no_control: self.no_control,
            browser_image: self.browser_image,
            queue: None,
            lost_node: None,
            stopped_at: None,
            stop_operation_id: None,
            stop_scaling: false,
            idle_stop: false,
            waiting_prompts: 0,
            created_at: crate::workspaces::now(),
            last_error: None,
            refused_prompt: None,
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

pub(crate) fn notify_runtime_maintenance_changed() {
    let mut generation = RUNTIME_MAINTENANCE_SIGNAL
        .0
        .lock()
        .expect("runtime maintenance signal lock");
    *generation = generation.wrapping_add(1);
    RUNTIME_MAINTENANCE_SIGNAL.1.notify_all();
}

pub(crate) fn wait_for_runtime_maintenance(
    cli: &crate::Cli,
    maintenance_id: &str,
) -> Result<Vec<String>> {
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

/// How the error of a workspace starts whose Pod nobody read.
pub(crate) const PODS_NOT_LISTED: &str = "Kubernetes did not list the workspace Pods";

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
    // From the start, so a stop during start-up doesn't wait either.
    let owner = Arc::new(Mutex::new(None::<(crate::Cli, crate::lease::LeaseFence)>));
    let stopping = owner.clone();
    crate::termination::exit_on_sigterm(move || {
        let owner = stopping.lock().unwrap_or_else(|p| p.into_inner()).take();
        // Work in progress is replayed by the next lifecycle, as after a crash.
        if let Some((cli, fence)) = owner {
            let error = crate::lease::hand_over(&cli, &fence);
            eprintln!("adm lifecycle stopped, Lease not released: {error}");
        }
    })?;
    let fence = crate::lease::acquire(&cli)?;
    *owner.lock().unwrap_or_else(|p| p.into_inner()) =
        Some((cli.clone_for_lifecycle(), fence.clone()));
    cli.lifecycle_fence = Some(fence);
    let token_file = cli
        .lifecycle_token_file
        .as_deref()
        .context("lifecycle service requires --lifecycle-token-file")?;
    let token = fs::read_to_string(token_file).context("read lifecycle bearer token")?;
    let token = token.trim();
    ensure!(!token.is_empty(), "lifecycle bearer token file is empty");
    let token = TokenDigest::of(token);
    let listener = std::net::TcpListener::bind((bind, port)).context("bind lifecycle service")?;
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
    crate::published_releases::spawn_watcher(cli.clone_for_lifecycle());
    // Keeps workspaces from the addresses of nodes that join (ADM-161).
    crate::workspace_egress::spawn_cluster_watchers(&cli);
    // Puts a dead node's agents back in line (ADM-250).
    crate::lost_agents::spawn_lost_agent_watcher(cli.clone_for_lifecycle(), wake.clone());
    // Claude boots that the last lifecycle turned away (ADM-195).
    crate::turned_away::remember_all_running(&cli)?;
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
    let release = crate::client_release::lifecycle_release_from_env();
    eprintln!("adm lifecycle ready on {address}");
    crate::lifecycle_http::serve(
        listener,
        crate::lifecycle_http::Api {
            cli,
            wake,
            operator: token,
            release,
        },
    )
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
            let run_again = run_operation(&cli, &operation_id);
            crate::workspace_power::notify_power_changed();
            // However it ended, starts that waited for the slot it got run now
            // (ADM-280): they find the agent up, or try it themselves.
            match cli
                .store()
                .and_then(|store| store.overtaken_starts(&operation_id))
            {
                Ok(starts) => starts.into_iter().for_each(|start| {
                    let _ = wake.send(start);
                }),
                Err(error) => eprintln!(
                    "adm lifecycle: starts that waited with operation {operation_id} were not woken: {error:#}"
                ),
            }
            let mut active = active_operations.lock().unwrap_or_else(|p| p.into_inner());
            active.running.remove(&operation_id);
            if active.again.remove(&operation_id) || run_again {
                let _ = wake.send(operation_id);
            }
        });
    }
}

/// Returns whether to run it again: Kueue admitted the agent, or another
/// operation moved the workspace on, after this one looked and before it was
/// recorded as `queued`, so nothing was there to wake.
fn run_operation(cli: &crate::Cli, operation_id: &str) -> bool {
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
    let outcome = (|| -> Result<bool> {
        cli.check_lifecycle_fence()?;
        let store = cli.store()?;
        let receipt = store.lifecycle_operation(operation_id)?;
        if receipt.status == "completed" || receipt.status == "superseded" {
            return Ok(false);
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
                    Ok(workspace) if matches!(&*workspace.phase, "deleting" | "deleted") => {
                        anyhow::bail!("workspace was destroyed before its create finished")
                    }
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
        if workspace.phase != crate::agent_queue::QUEUED {
            cli.store()?.update_lifecycle_operation(
                operation_id,
                "completed",
                &workspace.phase,
                None,
            )?;
            return Ok(false);
        }
        // One waiting for a Kueue slot stays open (ADM-184): the admission
        // watcher sends it back here once Kueue admits it.
        Ok(!cli.store()?.leave_queued(operation_id)?
            || crate::agent_queue::admitted(cli, &workspace).unwrap_or_else(|error| {
                eprintln!("adm lifecycle: {}: {error:#}", workspace.name);
                false
            }))
    })();
    let error = match outcome {
        Ok(run_again) => return run_again,
        Err(error) => error,
    };
    // Its workspace's node died: it is woken again to start over (ADM-250).
    if crate::lost_agents::interrupted(cli, operation_id).unwrap_or(false)
        && let Ok(store) = cli.store()
        && store
            .update_lifecycle_operation(operation_id, "accepted", "accepted", None)
            .is_ok()
    {
        eprintln!("adm lifecycle operation {operation_id} starts over: {error:#}");
        return false;
    }
    let superseded_by = if cli.check_lifecycle_fence().is_ok()
        && let Ok(mut store) = cli.store()
    {
        if error.is::<crate::refused_prompt::StartedButRefused>() {
            // The workspace didn't fail: it keeps the refusal itself (ADM-322).
            let _ = store.update_lifecycle_operation(
                operation_id,
                "failed",
                "failed",
                Some(&format!("{error:#}")),
            );
            None
        } else {
            store
                .record_operation_failure(operation_id, &format!("{error:#}"))
                .ok()
                .flatten()
        }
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
    false
}

/// The lifecycle can't answer right now, whatever the request: it lost its
/// ownership, or another write held its database past the busy timeout
/// (ADM-229). Callers read a 4xx as final, and a runner as a lost fence.
pub(crate) fn lifecycle_unavailable(error: &anyhow::Error) -> bool {
    error.is::<crate::lease::LifecycleOwnershipLost>()
        || error
            .downcast_ref::<rusqlite::Error>()
            .and_then(rusqlite::Error::sqlite_error_code)
            == Some(rusqlite::ErrorCode::DatabaseBusy)
}

pub(crate) fn runtime_http_error_status(
    error: &anyhow::Error,
    message: &str,
) -> (u16, &'static str) {
    if lifecycle_unavailable(error) {
        (503, "LIFECYCLE_UNAVAILABLE")
    } else if error.is::<crate::provider_auth_routes::ProviderAuthUnavailable>() {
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
    {
        (410, "WORKSPACE_UNAVAILABLE")
    } else {
        (400, "INVALID_REQUEST")
    }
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

pub(crate) fn enrich_runtime_status(cli: &crate::Cli, workspaces: &mut [Workspace]) -> Result<()> {
    if !workspaces
        .iter()
        .any(|workspace| workspace.phase != "deleted")
    {
        return Ok(());
    }
    let started = Instant::now();
    // Real bytes on disk per workspace (work + scratch, per copy) from
    // Longhorn, and the CPU and memory in use from metrics-server, read
    // alongside the Pods and runtimes (TASK-87, TASK-114, ADM-265).
    let (reads, disk, without_longhorn, usage) = thread::scope(|scope| {
        let without_longhorn = scope.spawn(|| {
            timed(|| crate::longhorn_storage::runs_without_longhorn_within(cli, LIST_READ_LIMIT))
        });
        let disk = scope.spawn(|| {
            timed(|| crate::longhorn_storage::namespace_disk_use_within(cli, LIST_READ_LIMIT))
        });
        let usage = scope.spawn(|| timed(|| namespace_usage(cli)));
        let reads = enrich_pods_and_runtimes(cli, workspaces);
        (reads, disk.join(), without_longhorn.join(), usage.join())
    });
    let (disk, disk_took) = disk.unwrap_or_else(|_| {
        let error = anyhow::anyhow!("Longhorn disk read panicked");
        (Err(error), Duration::ZERO)
    });
    let (without_longhorn, class_took) = without_longhorn.unwrap_or((false, Duration::ZERO));
    let (usage, usage_took) = usage.unwrap_or_else(|_| {
        let error = anyhow::anyhow!("metrics read panicked");
        (Err(error), Duration::ZERO)
    });
    if without_longhorn {
        show_waits_for_nodes(cli, workspaces, &reads.evicted);
    }
    // A queued agent has no Pod yet: its activity is its place in line.
    let ((), queue_took) = timed(|| crate::agent_queue::show_places_in_line(cli, workspaces));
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
            _ if without_longhorn => {
                status["diskUnavailable"] =
                    serde_json::json!(crate::longhorn_storage::NEEDS_LONGHORN);
            }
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
        match &usage {
            // None yet for a Pod that just started, and never for one that isn't there.
            Ok(totals) => {
                if let Some((cpu, memory)) = totals.get(&workspace.namespace) {
                    status["cpuCores"] = serde_json::json!(cpu);
                    status["memoryBytes"] = serde_json::json!(*memory as u64);
                }
            }
            Err(error) => status["usageError"] = serde_json::json!(format!("{error:#}")),
        }
    }
    crate::published_releases::show_versions(workspaces);
    let took = started.elapsed();
    if took > SLOW_LIST {
        let count = workspaces.iter().filter(|w| w.phase != "deleted").count();
        let runtimes = match (reads.asked, reads.unanswered.len()) {
            (0, _) => "no runtime was asked".to_owned(),
            (asked, 0) => format!("all {asked} runtimes answered"),
            (asked, silent) => format!(
                "{silent} of {asked} runtimes gave no answer: {}",
                reads.unanswered.join(", ")
            ),
        };
        eprintln!(
            "adm lifecycle: slow list: {:.1} s for {count} workspaces: Pods {:.1} s, then runtimes {:.1} s, then queue {:.1} s; meanwhile disks {:.1} s, metrics {:.1} s, storage class {:.1} s; {runtimes}",
            took.as_secs_f64(),
            reads.pods_took.as_secs_f64(),
            reads.runtimes_took.as_secs_f64(),
            queue_took.as_secs_f64(),
            disk_took.as_secs_f64(),
            usage_took.as_secs_f64(),
            class_took.as_secs_f64(),
        );
    }
    Ok(())
}

/// Says which node holds the files of a workspace that doesn't answer, when
/// that node is down (ADM-295). A read that fails leaves the list as it was.
fn show_waits_for_nodes(
    cli: &crate::Cli,
    workspaces: &mut [Workspace],
    evicted: &HashMap<String, Vec<Pod>>,
) {
    let mut silent: Vec<&mut Workspace> = workspaces
        .iter_mut()
        .filter(|w| !["deleted", "stopped", "queued"].contains(&w.phase.as_str()))
        .filter(|w| {
            evicted.contains_key(&w.id)
                || w.runtime_status
                    .as_ref()
                    // With an error of its own, its Pod wasn't read, or failed.
                    .is_some_and(|status| {
                        status["activity"]["status"] == "unavailable" && status["error"].is_null()
                    })
        })
        .collect();
    if silent.is_empty() {
        return;
    }
    let Some(waiting) = waiting_for_nodes(cli) else {
        return;
    };
    for workspace in &mut silent {
        let Some(nodes) = waiting.get(&workspace.namespace) else {
            continue;
        };
        if let Some(pods) = evicted.get(&workspace.id) {
            let there = |pod: &Pod| {
                let node = pod.spec.as_ref().and_then(|spec| spec.node_name.as_ref());
                node.is_some_and(|node| nodes.contains(node))
            };
            if !pods.iter().all(there) {
                continue;
            }
            let mut status = pod_runtime_status(&serde_json::json!(pods[0]));
            status["selectedModel"] = Value::Null;
            workspace.runtime_status = Some(status);
        }
        if let Some(status) = &mut workspace.runtime_status {
            status["ready"] = Value::Bool(false);
            status["waitsForNodes"] = serde_json::json!(nodes);
            status["activity"] = serde_json::json!({
                "status":"unavailable",
                "error":crate::node_files::explain(nodes),
            });
        }
    }
}

/// The nodes that a workspace's files are on, when all of them are down.
/// `None` also with Longhorn, and when that can't be read.
pub(crate) fn waits_for_nodes(cli: &crate::Cli, workspace: &Workspace) -> Option<Vec<String>> {
    if !crate::longhorn_storage::runs_without_longhorn(cli) {
        return None;
    }
    waiting_for_nodes(cli)?.remove(&workspace.namespace)
}

/// The same by namespace, for every workspace.
fn waiting_for_nodes(cli: &crate::Cli) -> Option<BTreeMap<String, Vec<String>>> {
    use k8s_openapi::api::core::v1::{Node, PersistentVolume};
    fn all<T>(cli: &crate::Cli, what: &str) -> Result<Vec<T>>
    where
        T: kube::Resource<DynamicType = ()> + Clone + std::fmt::Debug + serde::de::DeserializeOwned,
    {
        let list = ask(cli, LIST_READ_LIMIT, what, async |client| {
            Api::<T>::all(client).list(&ListParams::default()).await
        })?;
        Ok(list.items)
    }
    let (nodes, volumes) = thread::scope(|scope| {
        let nodes = scope.spawn(|| all::<Node>(cli, "list nodes"));
        let volumes = all::<PersistentVolume>(cli, "list volumes");
        (nodes.join(), volumes)
    });
    let (Ok(Ok(nodes)), Ok(volumes)) = (nodes, volumes) else {
        return None;
    };
    let is_up = |node: &Node| {
        crate::failover::ready_condition(node).is_some_and(|ready| ready.status == "True")
    };
    Some(crate::node_files::waiting_for_nodes(
        &volumes, &nodes, is_up,
    ))
}

/// The Pods being deleted, when `pods` are what the eviction from a dead node
/// leaves (ADM-295): those, and at most one new Pod that no node has taken.
fn evicted(pods: &[&Pod]) -> Option<Vec<Pod>> {
    let (leaving, new): (Vec<&Pod>, Vec<&Pod>) = pods
        .iter()
        .partition(|pod| pod.metadata.deletion_timestamp.is_some());
    let taken = |pod: &&Pod| {
        pod.spec
            .as_ref()
            .is_some_and(|spec| spec.node_name.is_some())
    };
    (!leaving.is_empty() && new.len() <= 1 && !new.iter().any(taken))
        .then(|| leaving.into_iter().cloned().collect())
}

fn timed<T>(read: impl FnOnce() -> T) -> (T, Duration) {
    let started = Instant::now();
    let value = read();
    (value, started.elapsed())
}

/// What a list's Pods and runtimes took, for the line a slow list logs.
struct PodAndRuntimeReads {
    pods_took: Duration,
    runtimes_took: Duration,
    /// How many runtimes were asked for their status.
    asked: usize,
    /// The names of those that didn't answer.
    unanswered: Vec<String>,
    /// By workspace ID, the Pods that may have been evicted from a dead node.
    evicted: HashMap<String, Vec<Pod>>,
}

/// CPU cores and memory bytes each workspace uses now, from metrics-server:
/// all its Pods and containers, so its Docker engine and `/repos` count too.
fn namespace_usage(cli: &crate::Cli) -> Result<HashMap<String, (f64, f64)>> {
    let kind = GroupVersionKind::gvk("metrics.k8s.io", "v1beta1", "PodMetrics");
    let metrics = ask(cli, LIST_READ_LIMIT, "read Pod metrics", async |client| {
        let kind = ApiResource::from_gvk_with_plural(&kind, "pods");
        Api::<DynamicObject>::all_with(client, &kind)
            .list(&ListParams::default().labels(WORKSPACE_PODS))
            .await
    })?;
    let mut totals: HashMap<String, (f64, f64)> = HashMap::new();
    for pod in metrics {
        let Some(namespace) = pod.namespace() else {
            continue;
        };
        let total = totals.entry(namespace).or_default();
        for container in pod.data["containers"].as_array().into_iter().flatten() {
            total.0 += crate::workspace_size::quantity(&container["usage"]["cpu"]);
            total.1 += crate::workspace_size::quantity(&container["usage"]["memory"]);
        }
    }
    Ok(totals)
}

fn enrich_pods_and_runtimes(cli: &crate::Cli, workspaces: &mut [Workspace]) -> PodAndRuntimeReads {
    let started = Instant::now();
    let pods = crate::cluster::pods(cli, LIST_READ_LIMIT, None, WORKSPACE_PODS);
    let mut reads = PodAndRuntimeReads {
        pods_took: started.elapsed(),
        runtimes_took: Duration::ZERO,
        asked: 0,
        unanswered: Vec::new(),
        evicted: HashMap::new(),
    };
    match pods {
        Ok(pods) => {
            let mut requests = Vec::new();
            for (index, workspace) in workspaces
                .iter_mut()
                .enumerate()
                .filter(|(_, workspace)| workspace.phase != "deleted")
            {
                let matches = pods
                    .iter()
                    .filter(|pod| is_pod_of(pod, workspace))
                    .collect::<Vec<_>>();
                if matches.len() == 1 {
                    let mut status = pod_runtime_status(&serde_json::json!(matches[0]));
                    status["activity"] = serde_json::json!({"status":"unavailable","error":"runtime status has not been queried"});
                    status["selectedModel"] = Value::Null;
                    match pod_ip(matches[0]) {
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
                    if let Some(pods) = evicted(&matches) {
                        reads.evicted.insert(workspace.id.clone(), pods);
                    }
                    workspace.runtime_status = Some(
                        serde_json::json!({"error":"multiple Pods match the canonical workspace ID","activity":{"status":"unavailable","error":"multiple Pods match the canonical workspace ID"},"selectedModel":null}),
                    );
                }
            }
            // The runtimes' own time: a slow Pod list uses none of it (ADM-315).
            let asked_at = Instant::now();
            reads.asked = requests.len();
            reads.unanswered = collect_runtime_status(
                cli,
                workspaces,
                requests,
                asked_at + RUNTIME_STATUS_TIMEOUT,
            );
            reads.runtimes_took = asked_at.elapsed();
        }
        Err(error) => {
            let cause =
                format!("{PODS_NOT_LISTED}, so no agent was asked for its status: {error:#}")
                    .chars()
                    .take(2000)
                    .collect::<String>();
            for workspace in workspaces
                .iter_mut()
                .filter(|workspace| workspace.phase != "deleted")
            {
                workspace.runtime_status = Some(
                    serde_json::json!({"error":cause,"activity":{"status":"unavailable","error":cause},"selectedModel":null}),
                );
            }
        }
    }
    reads
}

/// A runtime whose status a list couldn't read.
struct UnreadRuntime {
    /// It answered, but not with a status.
    answered: bool,
    cause: String,
}

/// Fills in each runtime's status. Returns the names of those that didn't answer.
fn collect_runtime_status(
    cli: &crate::Cli,
    workspaces: &mut [Workspace],
    requests: Vec<RuntimeStatusTarget>,
    deadline: Instant,
) -> Vec<String> {
    let client = match reqwest::blocking::Client::builder().build() {
        Ok(client) => client,
        Err(_) => {
            mark_runtime_status_unavailable(
                workspaces,
                &requests,
                "runtime status HTTP client is unavailable",
            );
            return requests
                .iter()
                .map(|target| workspaces[target.index].name.clone())
                .collect();
        }
    };
    let mut unanswered = Vec::new();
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
                        Err(UnreadRuntime {
                            answered: false,
                            cause: format!(
                                "runtime status collection exceeded its {}-second deadline",
                                RUNTIME_STATUS_TIMEOUT.as_secs()
                            ),
                        }),
                    ));
                    return;
                }
                let endpoint = format!(
                    "http://{host}:{}/v1/workspaces/{}/runtime-status",
                    cli.runtime_status_port, target.workspace_id
                );
                let not_a_status = |cause| UnreadRuntime {
                    answered: true,
                    cause,
                };
                let result = client
                    .get(endpoint)
                    .timeout(remaining)
                    .send()
                    // `{:#}` keeps the source chain (timeout, refused, DNS, ...);
                    // reqwest's own message only says "error sending request".
                    .map_err(|error| UnreadRuntime {
                        answered: false,
                        cause: format!(
                            "runtime status request failed: {:#}",
                            anyhow::Error::new(error)
                        ),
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
                            return Err(not_a_status(format!(
                                "runtime status returned HTTP {status}{reported}"
                            )));
                        }
                        let mut body = Vec::new();
                        response
                            .take(MAX_RUNTIME_STATUS_BYTES + 1)
                            .read_to_end(&mut body)
                            .map_err(|error| UnreadRuntime {
                                answered: false,
                                cause: format!(
                                    "read runtime status response failed: {:#}",
                                    anyhow::Error::new(error)
                                ),
                            })?;
                        if body.len() as u64 > MAX_RUNTIME_STATUS_BYTES {
                            return Err(not_a_status(
                                "runtime status response exceeded 64 KiB".to_owned(),
                            ));
                        }
                        serde_json::from_slice::<Value>(&body).map_err(|_| {
                            not_a_status("runtime status response is invalid JSON".to_owned())
                        })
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
                        // The Claude limits (ADM-320). Wrong numbers are only
                        // left out: they say nothing about the agent.
                        if let Some(usage) = report
                            .get("claudeUsage")
                            .and_then(crate::claude_usage::checked)
                        {
                            status["claudeUsage"] = usage;
                        }
                        if let Some(browser) = report.get("browser") {
                            status["browser"] = browser.clone();
                        }
                        if let Some(agents_file) = report.get("agentsFile") {
                            status["agentsFile"] = agents_file.clone();
                        }
                        // The armed or failed wakeup (ADM-192); none clears it.
                        status["wakeup"] = report.get("wakeup").cloned().unwrap_or(Value::Null);
                        // Loops that wait or failed (ADM-202); none clears them.
                        status["loops"] = report.get("loops").cloned().unwrap_or(Value::Null);
                        // When ADM last emptied a bot's chat (ADM-201).
                        if let Some(clears) = report.get("clears") {
                            status["clears"] = clears.clone();
                        }
                        if let Some(idle) = report.get("idle") {
                            status["idle"] = idle.clone();
                        }
                        // Since the agent last worked, bots too (ADM-263).
                        if let Some(seconds) = report.get("idleSeconds") {
                            status["idleSeconds"] = seconds.clone();
                        }
                        // What it waits for with its turn over (ADM-307).
                        if let Some(waits_for) = report.get("waitsFor") {
                            status["waitsFor"] = waits_for.clone();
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
                Err(unread) => {
                    if !unread.answered {
                        unanswered.push(workspaces[index].name.clone());
                    }
                    set_runtime_activity_unavailable(&mut workspaces[index], &unread.cause);
                }
            }
        }
    });
    unanswered.sort();
    unanswered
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

/// A runtime's armed or failed wakeup (ADM-192, `runtimeScheduleReport` in
/// packages/runner/src/main.ts).
fn valid_wakeup_report(wakeup: &Value) -> bool {
    wakeup.as_object().is_some_and(|object| {
        object.keys().all(|key| {
            ["status", "at", "target", "reason", "error", "waitingFor"].contains(&key.as_str())
        })
    }) && ["pending", "failed"].contains(&wakeup["status"].as_str().unwrap_or(""))
        && wakeup["at"].as_u64().is_some()
        && ["pi", "claude"].contains(&wakeup["target"].as_str().unwrap_or(""))
        && wakeup["reason"]
            .as_str()
            .is_some_and(|reason| reason.chars().count() <= 1000)
        && ["error", "waitingFor"].iter().all(|key| {
            wakeup.get(key).is_none_or(|text| {
                text.as_str()
                    .is_some_and(|text| text.chars().count() <= 2000)
            })
        })
}

/// Loops whose run waits or failed (ADM-202, `runtimeScheduleReport` in
/// packages/runner/src/main.ts).
fn valid_loops_report(loops: &Value) -> bool {
    loops.as_array().is_some_and(|loops| {
        loops.len() <= 16
            && loops.iter().all(|entry| {
                ["id", "prompt"].iter().all(|key| entry[key].is_string())
                    && ["prompt", "waitingFor", "error"].iter().all(|key| {
                        entry.get(key).is_none_or(|text| {
                            text.as_str()
                                .is_some_and(|text| text.chars().count() <= 500)
                        })
                    })
            })
    })
}

/// When ADM last emptied a bot's chat, and why (ADM-201, `runtimeStatusReport`
/// in packages/runner/src/main.ts).
fn valid_clears_report(clears: &Value) -> bool {
    clears.as_array().is_some_and(|clears| {
        clears.len() <= 16
            && clears.iter().all(|clear| {
                clear["at"].as_u64().is_some()
                    && clear["by"].as_str().is_some_and(|by| by.len() <= 32)
                    && clear.get("reason").is_none_or(|reason| {
                        reason
                            .as_str()
                            .is_some_and(|reason| reason.chars().count() <= 500)
                    })
            })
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

/// What an agent with no turn going waits for (ADM-307, `waitsFor` in
/// packages/runner/src/claude-agent.ts).
fn valid_waits_for_report(waits_for: &Value) -> bool {
    waits_for.as_object().is_some_and(|object| {
        object
            .keys()
            .all(|key| ["kind", "seconds", "commands"].contains(&key.as_str()))
    }) && ["command", "answer"].contains(&waits_for["kind"].as_str().unwrap_or(""))
        && waits_for["seconds"].as_u64().is_some()
        && waits_for.get("commands").is_none_or(|commands| {
            commands.as_array().is_some_and(|commands| {
                commands.len() <= 16
                    && commands.iter().all(|command| {
                        command
                            .as_str()
                            .is_some_and(|command| command.chars().count() <= 500)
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
            // Claude Code is coming up (ADM-299).
            "starting",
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
    if let Some(loops) = report.get("loops")
        && !valid_loops_report(loops)
    {
        return false;
    }
    if let Some(clears) = report.get("clears")
        && !valid_clears_report(clears)
    {
        return false;
    }
    if let Some(idle) = report.get("idle")
        && !valid_idle_report(idle)
    {
        return false;
    }
    if report
        .get("idleSeconds")
        .is_some_and(|seconds| seconds.as_u64().is_none())
    {
        return false;
    }
    if let Some(waits_for) = report.get("waitsFor")
        && !valid_waits_for_report(waits_for)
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

/// Whether it is the Pod its agent runs in, and not its Docker engine's.
pub(crate) fn is_pod_of(pod: &Pod, workspace: &Workspace) -> bool {
    pod.metadata.namespace.as_ref() == Some(&workspace.namespace)
        && pod.labels().get("adm.dev/workspace-id") == Some(&workspace.id)
}

pub(crate) fn pod_ip(pod: &Pod) -> Option<IpAddr> {
    pod.status.as_ref()?.pod_ip.as_ref()?.parse().ok()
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
    let mut status = serde_json::json!({
        "podName":pod["metadata"]["name"],
        "podIP":pod["status"]["podIP"],
        "nodeName":pod["spec"]["nodeName"],
        "podPhase":pod["status"]["phase"],
        "ready":ready,
        "containerReason":container_reason,
        "error":if failed { pod["status"]["message"].as_str().or(pod["status"]["reason"].as_str()) } else { None },
    });
    if let Some(restart) = crate::last_restart::of_pod(pod) {
        status["lastRestart"] = restart;
    }
    status
}

/// TASK-91: a workspace whose lease holder Pod no longer exists has moved
/// (adm-failover force deleted it, an eviction, `kubectl delete pod`). Revoke
/// the old holder so the replacement claims now instead of crash-looping until
/// the 300 s lease runs out; a partitioned old runner gets 403 on its next renew.
/// While the holder Pod still exists, nothing is revoked and the claim stays 403.
pub(crate) fn revoke_lease_of_moved_workspace(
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
    let holder_pod_exists = crate::cluster::pods(
        cli,
        READ_LIMIT,
        Some(&workspace.namespace),
        &format!("adm.dev/workspace-id={workspace_id}"),
    )?
    .iter()
    .any(|pod| pod.metadata.uid.as_deref() == Some(holder));
    if holder_pod_exists {
        return Ok(false);
    }
    let revoked = store.revoke_runtime_lease_of_holder(workspace_id, holder, reason)?;
    if revoked && crate::is_agy(&workspace) {
        crate::agy_gateway::recheck(cli, "agy workspace moved");
    }
    Ok(revoked)
}

/// Before a controller update waits for every leased runtime to acknowledge,
/// release the leases whose Pod is gone (a crash loop or a dead node): they
/// can never acknowledge, and they blocked `adm update` for up to a lease's
/// 300 s, including the update that would fix that workspace (2026-12-03).
pub(crate) fn revoke_leases_of_gone_pods(
    cli: &crate::Cli,
    store: &mut WorkspaceStore,
) -> Result<()> {
    for (workspace_id, holder) in store.active_runtime_leases()? {
        if revoke_lease_if_holder_pod_gone(cli, store, &workspace_id, &holder, "holder-pod-gone")? {
            eprintln!(
                "adm lifecycle: revoked runtime lease of workspace {workspace_id} holder {holder}: its Pod is gone, so it cannot acknowledge controller maintenance"
            );
        }
    }
    Ok(())
}

/// The caller is Pod `holder` of the workspace in the route's path.
pub(crate) fn authorize_runtime(call: &Call, holder: &str) -> Result<()> {
    let identity = review_runtime_token(call.cli(), call.authorization())?;
    let workspace = call.cli().store()?.find(call.id())?;
    let expected_user = format!("system:serviceaccount:{}:adm-runtime", workspace.namespace);
    ensure!(
        identity.username == expected_user && identity.pod_uid == holder,
        "runtime caller is not authorized for workspace"
    );
    crate::no_control::refuse(call, &workspace)
}

/// Which Kubernetes ServiceAccount token audience a review asks for. The two
/// audiences never share cache entries (ADM-393).
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum TokenAudience {
    Lifecycle,
    AgyGateway,
}

impl TokenAudience {
    fn as_str(self) -> &'static str {
        match self {
            Self::Lifecycle => "adm-lifecycle",
            Self::AgyGateway => "adm-agy-gateway",
        }
    }
}

/// How long a successful runtime TokenReview is reused, at most; never past the
/// token's own `exp` (TASK-96). Before this every authenticated runtime request
/// started a `kubectl create --raw` TokenReview.
const RUNTIME_IDENTITY_CACHE_SECONDS: u64 = 60;

/// A runtime caller's reviewed identity. `owner_pod_confirmed` records that the
/// Pod named by the token was found in its workspace namespace with the ADM
/// labels; a Pod-bound token stops reviewing once that Pod is deleted.
#[derive(Clone)]
pub(crate) struct RuntimeIdentity {
    token_digest: TokenDigest,
    pub(crate) username: String,
    pub(crate) pod_uid: String,
    owner_pod_confirmed: bool,
}

/// Reviewed runtime identities by `(audience, token SHA-256)`, each with its expiry.
static RUNTIME_IDENTITY_CACHE: Mutex<
    BTreeMap<(TokenAudience, TokenDigest), (RuntimeIdentity, Instant)>,
> = Mutex::new(BTreeMap::new());

/// The `exp` claim of a ServiceAccount JWT. TokenReview has already verified its
/// signature by the time this is read.
fn runtime_token_expiry_unix(token: &str) -> Option<u64> {
    use base64::Engine;
    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token.split('.').nth(1)?)
        .ok()?;
    serde_json::from_slice::<Value>(&claims).ok()?["exp"].as_u64()
}

fn cached_runtime_identity(
    audience: TokenAudience,
    token_digest: &TokenDigest,
) -> Option<RuntimeIdentity> {
    let cache = RUNTIME_IDENTITY_CACHE
        .lock()
        .expect("runtime identity cache lock");
    let (identity, expires_at) = cache.get(&(audience, *token_digest))?;
    (Instant::now() < *expires_at).then(|| identity.clone())
}

fn cache_runtime_identity(audience: TokenAudience, token: &str, identity: &RuntimeIdentity) {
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
            (audience, identity.token_digest),
            (identity.clone(), now + Duration::from_secs(lifetime)),
        );
    }
}

fn confirm_runtime_owner_pod(audience: TokenAudience, token_digest: &TokenDigest) {
    if let Some((identity, _)) = RUNTIME_IDENTITY_CACHE
        .lock()
        .expect("runtime identity cache lock")
        .get_mut(&(audience, *token_digest))
    {
        identity.owner_pod_confirmed = true;
    }
}

fn review_runtime_token(cli: &crate::Cli, authorization: &str) -> Result<RuntimeIdentity> {
    let token = authorization
        .strip_prefix("Bearer ")
        .context("runtime bearer token required")?;
    review_token(cli, token, TokenAudience::Lifecycle)
}

pub(crate) fn review_token(
    cli: &crate::Cli,
    token: &str,
    audience: TokenAudience,
) -> Result<RuntimeIdentity> {
    ensure!(
        !token.is_empty() && !token.contains('\n'),
        "invalid runtime bearer token"
    );
    let token_digest = TokenDigest::of(token);
    if let Some(identity) = cached_runtime_identity(audience, &token_digest) {
        return Ok(identity);
    }
    let expected_audience = audience.as_str();
    let request = TokenReview {
        spec: TokenReviewSpec {
            token: token.to_owned(),
            audiences: Some(vec![expected_audience.to_owned()]),
        },
        ..Default::default()
    };
    let review = ask(cli, READ_LIMIT, "TokenReview failed", async |client| {
        Api::all(client)
            .create(&PostParams::default(), &request)
            .await
    })?;
    let status = review.status.unwrap_or_default();
    ensure!(
        status.authenticated == Some(true),
        "runtime caller is not authorized for workspace"
    );
    ensure!(
        status
            .audiences
            .is_some_and(|audiences| audiences.iter().any(|a| a == expected_audience)),
        "runtime token has the wrong audience"
    );
    let user = status.user.unwrap_or_default();
    let username = user.username.context("runtime identity is missing")?;
    let pod_uid = user
        .extra
        .and_then(|mut extra| extra.remove("authentication.kubernetes.io/pod-uid"))
        .and_then(|uids| uids.into_iter().next())
        .context("runtime ServiceAccount token is not bound to a Pod")?;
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
    cache_runtime_identity(audience, token, &identity);
    Ok(identity)
}

pub(crate) fn authorize_workspace_action(
    call: &Call,
    store: &WorkspaceStore,
    action: &str,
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
    let target = store.find(call.id())?;
    let source = authorize_runtime_caller(call, store)?;
    crate::no_control::refuse_other(&source, &target)?;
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

/// The workspace whose Pod is calling, if it may use this route at all.
pub(crate) fn authorize_runtime_caller(call: &Call, store: &WorkspaceStore) -> Result<Workspace> {
    let token = call
        .authorization()
        .strip_prefix("Bearer ")
        .context("runtime bearer token required")?;
    let source = authorize_pod_token(call.cli(), store, token, TokenAudience::Lifecycle, false)?;
    crate::no_control::refuse(call, &source)?;
    Ok(source)
}

/// Resolves a Pod-bound `adm-runtime` token to its owning workspace and checks
/// that the Pod exists in that workspace's namespace with ADM's labels and
/// holds the workspace's runtime lease. When `require_live_pod` is set, the Pod
/// check is never served from cache and refuses Pods that are being deleted.
pub(crate) fn authorize_pod_token(
    cli: &crate::Cli,
    store: &WorkspaceStore,
    token: &str,
    audience: TokenAudience,
    require_live_pod: bool,
) -> Result<Workspace> {
    let identity = review_token(cli, token, audience)?;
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
    // lookup per reviewed token is enough for normal runtime routes (TASK-96).
    // Gateway admission asks live so a Pod being deleted is refused at once.
    if require_live_pod || !identity.owner_pod_confirmed {
        let live_owner_pods =
            crate::cluster::pods(cli, READ_LIMIT, Some(&source.namespace), WORKSPACE_PODS)?
                .iter()
                .filter(|pod| {
                    is_pod_of(pod, &source)
                        && pod.metadata.uid.as_ref() == Some(pod_uid)
                        && (!require_live_pod || pod.metadata.deletion_timestamp.is_none())
                })
                .count();
        ensure!(
            live_owner_pods == 1,
            "runtime caller is not authorized for workspace"
        );
        if !require_live_pod {
            confirm_runtime_owner_pod(audience, &identity.token_digest);
        }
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
        net::{TcpListener, TcpStream},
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

    #[test]
    fn update_operation_omits_browser_flag_when_false_for_older_lifecycle_compatibility() {
        let plain = OperationRequest::Update {
            operation_id: "55f9ea63-5506-4b39-bab8-49c2fadd0e73".into(),
            workspace_id: "a1a1a1a1a1a14a1a8a1a1a1a1a1a1a1a".into(),
            image: "ghcr.io/example/adm-bot:v9.9.9".into(),
            workspace_image: None,
            repositories_image: None,
            timezone: None,
            browser: false,
        };
        let encoded = serde_json::to_value(&plain).unwrap();
        assert!(encoded.get("browser").is_none(), "{encoded}");
        let decoded: OperationRequest = serde_json::from_value(encoded).unwrap();
        assert!(matches!(
            decoded,
            OperationRequest::Update { browser: false, .. }
        ));

        let with_browser = OperationRequest::Update {
            operation_id: "55f9ea63-5506-4b39-bab8-49c2fadd0e73".into(),
            workspace_id: "a1a1a1a1a1a14a1a8a1a1a1a1a1a1a1a".into(),
            image: "ghcr.io/example/adm-bot:v9.9.9".into(),
            workspace_image: None,
            repositories_image: None,
            timezone: None,
            browser: true,
        };
        let encoded = serde_json::to_value(&with_browser).unwrap();
        assert_eq!(encoded["browser"], true, "{encoded}");
        let decoded: OperationRequest = serde_json::from_value(encoded).unwrap();
        assert!(matches!(
            decoded,
            OperationRequest::Update { browser: true, .. }
        ));
    }
}
