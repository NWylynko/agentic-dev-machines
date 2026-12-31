//! The lifecycle API's core routes: health, operations, workspaces, an
//! update's maintenance window, and what a workspace's own Pod asks
//! (ADM-166). `lifecycle_http.rs` is the server that calls them.

use crate::{
    lifecycle::{
        MAX_UPDATE_MAINTENANCE_SECONDS, OperationReceipt, OperationRequest, admit,
        authorize_runtime, authorize_runtime_caller, authorize_workspace_action,
        enrich_runtime_status, lifecycle_unavailable, notify_runtime_maintenance_changed,
        request_from_json, revoke_lease_of_moved_workspace, revoke_leases_of_gone_pods,
        update_locks, wait_for_runtime_maintenance,
    },
    lifecycle_http::{
        Answer, Api, BadBody, Call, NoSuchPath, Refusal, operator, pod, pod_without_control, public,
    },
    workspace_power::{STARTING, STOPPING},
    workspaces::{RuntimeMaintenanceAck, Workspace, WorkspaceStore},
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

pub(crate) fn routes() -> Router<Arc<Api>> {
    let (get, post, put) = (Method::GET, Method::POST, Method::PUT);
    Router::new()
        .route("/health", public(&get, health))
        .route("/v1/operations", operator(&post, admit_operation))
        .route("/v1/operations/{id}", operator(&get, operation))
        .route("/v1/workspaces", operator(&get, workspaces))
        .route("/v1/workspaces/{id}", operator(&get, workspace))
        .route("/v1/workspaces/{id}/resize", operator(&post, resize))
        .route("/v1/workspaces/{id}/rename", operator(&post, rename))
        .route("/v1/workspaces/{id}/herdr", operator(&put, bind_herdr))
        .route(
            "/v1/runtime/maintenance/extend",
            operator(&post, extend_maintenance),
        )
        .route(
            "/v1/runtime/maintenance/await",
            operator(&post, await_maintenance),
        )
        .route(
            "/v1/runtime/maintenance/complete",
            operator(&post, complete_maintenance),
        )
        .route(
            "/v1/runtime/maintenance/cancel",
            operator(&post, cancel_maintenance),
        )
        .route("/v1/runtime/workspaces", pod(&get, directory))
        .route(
            "/v1/runtime/bots",
            pod(&get, crate::bot_messages::list_bots),
        )
        .route("/v1/runtime/operations", pod(&post, admit_bot_operation))
        .route("/v1/runtime/operations/{id}", pod(&get, bot_operation))
        .route(
            "/v1/workspaces/{id}/runtime/message",
            pod(&post, crate::manager_messages::deliver_message),
        )
        .route(
            "/v1/workspaces/{id}/runtime/adopt",
            pod(&post, crate::manager_messages::adopt_agent),
        )
        .route(
            "/v1/workspaces/{id}/runtime/authorize",
            pod_without_control(&post, authorize_action),
        )
        .route(
            "/v1/workspaces/{id}/runtime/lease",
            pod_without_control(&post, claim_lease),
        )
        .route(
            "/v1/workspaces/{id}/runtime/lease/renew",
            pod_without_control(&post, renew_lease),
        )
        .route(
            "/v1/workspaces/{id}/runtime/lease/ack",
            pod_without_control(&post, acknowledge_maintenance),
        )
        .route(
            "/v1/workspaces/{id}/runtime/check",
            pod_without_control(&post, check_lease),
        )
        .route(
            "/v1/workspaces/{id}/runtime/idle-stop",
            pod(&post, stop_idle_agent),
        )
}

// --- Health ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Health {
    status: &'static str,
    service: &'static str,
    /// Left out once the Lease is lost: another lifecycle may own it.
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_epoch: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// The external MCP's readiness compares its own release with this (ADM-182).
    release: Option<String>,
}

fn health(call: &Call) -> Answer<Health> {
    let cli = call.cli();
    let mut health = Health {
        status: "unavailable",
        service: "adm-lifecycle",
        owner_epoch: None,
        error: None,
        release: call.release().map(str::to_owned),
    };
    if let Err(error) = cli.check_lifecycle_fence() {
        health.error = Some(format!("lifecycle Lease ownership lost: {error:#}"));
        return Ok((503, health));
    }
    health.owner_epoch = cli
        .lifecycle_fence
        .as_ref()
        .map(crate::lease::LeaseFence::epoch);
    // The same store path as every other route: a database that fails or
    // hangs here fails or times out the probe, and kubelet restarts the Pod.
    if let Err(error) = cli.store() {
        health.error = Some(format!("lifecycle database unavailable: {error:#}"));
        return Ok((503, health));
    }
    health.status = "ok";
    Ok((200, health))
}

// --- Operations -----------------------------------------------------------------------

#[derive(Serialize)]
pub(crate) struct Admitted {
    #[serde(flatten)]
    receipt: OperationReceipt,
    /// About the size asked for (TASK-310) and the repository's image (ADM-303).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
    /// The image the create's repository named, and where (ADM-303).
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<String>,
}

/// What admission fills in on a create, for either caller, before it is read
/// as an `OperationRequest`.
struct Prepared {
    request: Value,
    /// No harness was named, so the installation's default applies.
    default_harness: bool,
    warnings: Vec<String>,
}

fn prepare_operation(call: &Call, store: &WorkspaceStore) -> Result<Prepared> {
    let mut request: Value = call.body()?;
    crate::templates::apply(store, &mut request)?;
    let mut warnings = crate::dev_images::apply(store, &mut request)?;
    let filled = fill_create(call.cli(), store, &mut request);
    let FilledCreate {
        default_harness,
        warnings: about_size,
    } = crate::templates::explain(request["spec"]["template"].as_str(), filled)?;
    warnings.extend(about_size);
    Ok(Prepared {
        request,
        default_harness,
        warnings,
    })
}

pub(crate) struct FilledCreate {
    /// No harness was named, so the installation's default applies.
    pub(crate) default_harness: bool,
    warnings: Vec<String>,
}

/// Fills a create from the installation's defaults and checks its harness's
/// options and its size; also how a template is checked (ADM-84).
pub(crate) fn fill_create(
    cli: &crate::Cli,
    store: &WorkspaceStore,
    request: &mut Value,
) -> Result<FilledCreate> {
    let default_harness = crate::settings::apply_default_harness(store, request)?;
    crate::installation_defaults::apply_to_request(store, request)?;
    crate::models::admit_create_model(store, request)?;
    crate::models::admit_create_effort(store, request)?;
    let warnings = crate::workspace_size::admit_create(cli, request)?;
    Ok(FilledCreate {
        default_harness,
        warnings,
    })
}

fn admit_and_wake(
    call: &Call,
    store: &mut WorkspaceStore,
    request: &OperationRequest,
    warnings: Vec<String>,
) -> Answer<Admitted> {
    let receipt = admit(store, request)?;
    if let Some(reason) = match request {
        OperationRequest::Stop { .. } => Some("agy workspace stopped"),
        OperationRequest::Delete { .. } => Some("agy workspace destroyed"),
        _ => None,
    } && store
        .find(&receipt.workspace_id)
        .is_ok_and(|workspace| crate::is_agy(&workspace))
    {
        crate::agy_gateway::recheck(call.cli(), reason);
    }
    crate::workspace_power::end_superseded_drain(store, &receipt.workspace_id)?;
    if receipt.status != "completed" {
        call.wake(&receipt.operation_id);
    }
    let image = match request {
        OperationRequest::Create { spec, .. } => spec
            .image_from
            .as_ref()
            .map(|from| format!("{} (from {from})", spec.image)),
        _ => None,
    };
    Ok((
        202,
        Admitted {
            receipt,
            warnings,
            image,
        },
    ))
}

fn admit_operation(call: &Call) -> Answer<Admitted> {
    call.cli().check_lifecycle_fence()?;
    let mut store = call.cli().store()?;
    let mut prepared = prepare_operation(call, &store)?;
    crate::manager_messages::resolve_create_manager(&store, &mut prepared.request)?;
    let mut request = request_from_json(&prepared.request).map_err(BadBody::from)?;
    if let OperationRequest::Create { spec, .. } = &mut request {
        crate::claude_agents::require_no_agent_options(spec, prepared.default_harness)?;
        crate::claude_agents::require_harness_login(spec.harness.as_deref())?;
        crate::claude_agents::require_model_login(spec)?;
        crate::connectors::admit_create_connectors(spec)?;
        crate::client_release::apply_browser_image(spec)?;
    }
    admit_and_wake(call, &mut store, &request, prepared.warnings)
}

fn no_such_operation() -> anyhow::Error {
    Refusal::new(404, "OPERATION_NOT_FOUND").into()
}

fn operation(call: &Call) -> Answer<OperationReceipt> {
    let receipt = call.cli().store()?.lifecycle_operation(call.id());
    Ok((200, receipt.map_err(|_| no_such_operation())?))
}

// --- Workspaces -----------------------------------------------------------------------

fn workspaces(call: &Call) -> Answer<Vec<Workspace>> {
    let mut workspaces = call.cli().store()?.list(true)?;
    enrich_runtime_status(call.cli(), &mut workspaces)?;
    Ok((200, workspaces))
}

fn workspace(call: &Call) -> Answer<Workspace> {
    // By ID only; `find` takes a name too.
    let found = call.cli().store()?.find(call.id());
    let mut workspace = found
        .ok()
        .filter(|workspace| workspace.id == call.id())
        .ok_or_else(|| Refusal::new(404, "WORKSPACE_NOT_FOUND"))?;
    enrich_runtime_status(call.cli(), std::slice::from_mut(&mut workspace))?;
    Ok((200, workspace))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ResizeRequest {
    cpu: Option<String>,
    memory: Option<String>,
}

/// TASK-310: changes a ready workspace's limits in place. One at a time with
/// the workspace's updates, which re-render its Pods.
fn resize(call: &Call) -> Answer<crate::workspace_size::Resized> {
    call.cli().check_lifecycle_fence()?;
    let request: ResizeRequest = call.body()?;
    let mut store = call.cli().store()?;
    let lock = update_locks().of(call.id());
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let resized = crate::workspace_size::resize(
        call.cli(),
        &mut store,
        call.id(),
        request.cpu.as_deref(),
        request.memory.as_deref(),
    )?;
    Ok((200, resized))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RenameRequest {
    name: String,
}

/// ADM-86: another name for a workspace, whose ID stays the same.
fn rename(call: &Call) -> Answer<Workspace> {
    call.cli().check_lifecycle_fence()?;
    let request: RenameRequest = call.body()?;
    let renamed = call
        .cli()
        .store()?
        .rename_workspace(call.id(), &request.name)?;
    Ok((200, renamed))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HerdrBinding {
    /// None unbinds.
    space_id: Option<String>,
}

fn bind_herdr(call: &Call) -> Answer<Workspace> {
    call.cli().check_lifecycle_fence()?;
    let binding: HerdrBinding = call.body()?;
    let bound = call
        .cli()
        .store()?
        .bind_herdr_space(call.id(), binding.space_id.as_deref());
    match bound {
        Ok(workspace) => Ok((200, workspace)),
        Err(error) if lifecycle_unavailable(&error) => Err(error),
        Err(error) => Err(Refusal::new(404, "WORKSPACE_NOT_FOUND")
            .because(format!("{error:#}"))
            .into()),
    }
}

// --- An update's maintenance window ---------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MaintenanceWindow {
    maintenance_id: String,
    #[serde(default = "longest_maintenance")]
    duration_seconds: u64,
}

fn longest_maintenance() -> u64 {
    MAX_UPDATE_MAINTENANCE_SECONDS
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaintenanceExtended {
    maintenance_id: String,
    expires_at: u64,
    workspace_ids: Vec<String>,
}

fn extend_maintenance(call: &Call) -> Answer<MaintenanceExtended> {
    call.cli().check_lifecycle_fence()?;
    let window: MaintenanceWindow = call.body()?;
    ensure!(
        window.duration_seconds <= MAX_UPDATE_MAINTENANCE_SECONDS,
        "controller update maintenance cannot exceed {MAX_UPDATE_MAINTENANCE_SECONDS} seconds"
    );
    let mut store = call.cli().store()?;
    revoke_leases_of_gone_pods(call.cli(), &mut store)?;
    let (expires_at, workspace_ids) =
        store.extend_runtime_leases(&window.maintenance_id, window.duration_seconds)?;
    notify_runtime_maintenance_changed();
    Ok((
        200,
        MaintenanceExtended {
            maintenance_id: window.maintenance_id,
            expires_at,
            workspace_ids,
        },
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaintenanceReady {
    maintenance_id: String,
    ready: bool,
}

/// Stays open until every runtime has acknowledged the window, or 25 s.
fn await_maintenance(call: &Call) -> Answer<MaintenanceReady> {
    call.cli().check_lifecycle_fence()?;
    let window: MaintenanceWindow = call.body()?;
    let missing = wait_for_runtime_maintenance(call.cli(), &window.maintenance_id)?;
    ensure!(
        missing.is_empty(),
        "workspace runtimes did not acknowledge controller update maintenance: {}",
        missing.join(", ")
    );
    Ok((
        200,
        MaintenanceReady {
            maintenance_id: window.maintenance_id,
            ready: true,
        },
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaintenanceCompleted {
    maintenance_id: String,
    completed: bool,
    expires_at: u64,
}

fn complete_maintenance(call: &Call) -> Answer<MaintenanceCompleted> {
    call.cli().check_lifecycle_fence()?;
    let window: MaintenanceWindow = call.body()?;
    let expires_at = call
        .cli()
        .store()?
        .complete_runtime_maintenance(&window.maintenance_id)?;
    notify_runtime_maintenance_changed();
    Ok((
        200,
        MaintenanceCompleted {
            maintenance_id: window.maintenance_id,
            completed: true,
            expires_at,
        },
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MaintenanceCancelled {
    maintenance_id: String,
    cancelled: bool,
}

/// A failed `adm update` releases its window here instead of leaving it to
/// expire: it no longer needs every runtime's ack (TASK-92).
fn cancel_maintenance(call: &Call) -> Answer<MaintenanceCancelled> {
    call.cli().check_lifecycle_fence()?;
    let window: MaintenanceWindow = call.body()?;
    let cancelled = call
        .cli()
        .store()?
        .cancel_runtime_maintenance(&window.maintenance_id)?;
    notify_runtime_maintenance_changed();
    eprintln!(
        "adm lifecycle cancelled controller maintenance window {} (was open: {cancelled})",
        window.maintenance_id
    );
    Ok((
        200,
        MaintenanceCancelled {
            maintenance_id: window.maintenance_id,
            cancelled,
        },
    ))
}

// --- What a bot asks ------------------------------------------------------------------

/// The bot this request comes from; `refused_for` is what others may not do.
fn calling_bot(call: &Call, store: &WorkspaceStore, refused_for: &str) -> Result<Workspace> {
    let caller = authorize_runtime_caller(call, store)?;
    ensure!(
        caller.role == "bot",
        "runtime caller is not authorized for {refused_for}"
    );
    Ok(caller)
}

/// A coding workspace as bots see it, without its private configuration.
#[derive(Serialize)]
struct DirectoryEntry {
    id: String,
    name: String,
    role: String,
    phase: String,
    namespace: String,
    harness: String,
    manager: Option<String>,
    stopped_at: Option<u64>,
    idle_stop: bool,
    waiting_prompts: u64,
    runtime_status: Option<Value>,
}

fn directory(call: &Call) -> Answer<Vec<DirectoryEntry>> {
    call.cli().check_lifecycle_fence()?;
    let store = call.cli().store()?;
    calling_bot(call, &store, "workspace directory")?;
    let mut workspaces = store.list(true)?;
    workspaces.retain(|workspace| {
        workspace.role == "coding" && workspace.phase != "deleting" && workspace.phase != "deleted"
    });
    enrich_runtime_status(call.cli(), &mut workspaces)?;
    let directory = workspaces
        .into_iter()
        .map(|workspace| DirectoryEntry {
            id: workspace.id,
            name: workspace.name,
            role: workspace.role,
            phase: workspace.phase,
            namespace: workspace.namespace,
            harness: workspace.harness.unwrap_or_else(|| "pi".into()),
            manager: workspace.manager,
            stopped_at: workspace.stopped_at,
            idle_stop: workspace.idle_stop,
            waiting_prompts: workspace.waiting_prompts,
            runtime_status: workspace.runtime_status,
        })
        .collect();
    Ok((200, directory))
}

fn admit_bot_operation(call: &Call) -> Answer<Admitted> {
    call.cli().check_lifecycle_fence()?;
    let mut store = call.cli().store()?;
    let bot = calling_bot(call, &store, "lifecycle operations")?;
    let mut prepared = prepare_operation(call, &store)?;
    if prepared.request["kind"] == "create" {
        crate::client_release::apply_release_images_to_bot_create(&mut prepared.request["spec"])?;
        // The creating bot manages the agent (TASK-140), whatever the spec says.
        prepared.request["spec"]["manager"] = Value::String(bot.id.clone());
    }
    let mut request = request_from_json(&prepared.request).map_err(BadBody::from)?;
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
            spec.created_by_bot = Some(bot.id);
            crate::claude_agents::refuse_no_agent_from_bot(spec, prepared.default_harness)?;
            // Nobody types to a bot's agent: Claude and agy start on the task.
            crate::claude_agents::require_initial_task(spec)?;
            crate::claude_agents::require_harness_login(spec.harness.as_deref())?;
            crate::claude_agents::require_model_login(spec)?;
            crate::connectors::admit_create_connectors(spec)?;
        }
        OperationRequest::Delete { workspace_id, .. } => ensure!(
            store.find(workspace_id)?.role == "coding",
            "runtime caller is not authorized to delete this workspace role"
        ),
        OperationRequest::Stop { workspace_id, .. }
        | OperationRequest::Start { workspace_id, .. } => ensure!(
            store.find(workspace_id)?.role == "coding",
            "runtime caller is not authorized for lifecycle operations on a bot"
        ),
        OperationRequest::Update { .. } => anyhow::bail!(
            "runtime callers cannot update workspace images; use `adm update-workspace`"
        ),
    }
    admit_and_wake(call, &mut store, &request, prepared.warnings)
}

fn bot_operation(call: &Call) -> Answer<OperationReceipt> {
    if uuid::Uuid::parse_str(call.id()).is_err() {
        return Err(NoSuchPath.into());
    }
    call.cli().check_lifecycle_fence()?;
    let store = call.cli().store()?;
    calling_bot(call, &store, "lifecycle operations")?;
    let receipt = store
        .lifecycle_operation(call.id())
        .map_err(|_| no_such_operation())?;
    if store.find(&receipt.workspace_id)?.role != "coding" {
        return Err(no_such_operation());
    }
    Ok((200, receipt))
}

// --- What a workspace's own Pod asks --------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActionRequest {
    action: String,
}

/// The answer to `runtime/authorize`; a refusal is an error.
#[derive(Serialize)]
pub(crate) struct Authorized {
    allowed: bool,
    /// The workspace is stopping: no new goal or loop.
    #[serde(skip_serializing_if = "Option::is_none")]
    stopping: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agent: Option<Speaker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bot: Option<Speaker>,
    /// The bot's owner speaks, through a service with the bot's key (ADM-379).
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<bool>,
    /// Before a prompt: the refused one on record, which the runner names when
    /// its agent has taken this one (ADM-322).
    #[serde(rename = "refusedPrompt", skip_serializing_if = "Option::is_none")]
    refused_prompt: Option<i64>,
}

/// Who a message to a bot comes from: an agent (TASK-140) or a bot (ADM-185).
#[derive(Clone, Serialize)]
pub(crate) struct Speaker {
    pub(crate) id: String,
    pub(crate) name: String,
}

impl Authorized {
    /// The lifecycle's own call to a runner.
    pub(crate) fn call() -> Self {
        Self {
            allowed: true,
            stopping: None,
            agent: None,
            bot: None,
            owner: None,
            refused_prompt: None,
        }
    }

    pub(crate) fn message_from_agent(agent: Speaker) -> Self {
        Self {
            agent: Some(agent),
            ..Self::call()
        }
    }

    pub(crate) fn message_from_owner() -> Self {
        Self {
            owner: Some(true),
            ..Self::call()
        }
    }

    pub(crate) fn message_from_bot(bot: Speaker) -> Self {
        Self {
            bot: Some(bot),
            ..Self::call()
        }
    }
}

fn authorize_action(call: &Call) -> Answer<Authorized> {
    call.cli().check_lifecycle_fence()?;
    let ActionRequest { action } = call.body()?;
    let (id, authorization) = (call.id(), call.authorization());
    if let Some(authorized) =
        crate::workspace_power::authorize_lifecycle_call(authorization, id, &action).or_else(|| {
            crate::manager_messages::authorize_agent_message_delivery(authorization, id, &action)
        })
    {
        return Ok((200, authorized?));
    }
    ensure!(
        action != "message",
        "runtime caller is not authorized for workspace {id}: agent messages arrive only through the lifecycle"
    );
    let mut store = call.cli().store()?;
    let target = authorize_workspace_action(call, &store, &action)?;
    let mut stopping = target.phase == STOPPING;
    // New work for an agent the lifecycle is stopping because it was idle: it
    // isn't any more (ADM-198).
    if stopping
        && matches!(
            action.as_str(),
            "prompt" | "resume" | "bash" | "goal" | "loop"
        )
        && let Some(start) = crate::workspace_power::cancel_idle_stop(&mut store, &target)?
    {
        call.wake(&start);
        stopping = false;
    }
    ensure!(
        !stopping || !matches!(action.as_str(), "prompt" | "resume" | "bash"),
        "workspace {} is stopping and takes no new work; adm start {} cancels a stop that still waits",
        target.name,
        target.name
    );
    // Ending a goal or loop is how a stop gets done, so the runner refuses
    // only new ones.
    Ok((
        200,
        Authorized {
            stopping: Some(stopping),
            refused_prompt: target
                .refused_prompt
                .filter(|_| action == "prompt")
                .map(|refused| refused.id),
            ..Authorized::call()
        },
    ))
}

/// What a runner sends about its lease; each route needs its own part of it.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeaseRequest {
    /// The runner's Pod UID.
    holder: String,
    fencing_token: Option<u64>,
    maintenance_id: Option<String>,
    expires_at: Option<u64>,
    /// `idle-stop`: how long the runner has seen its agent idle (ADM-198).
    idle_seconds: Option<u64>,
}

/// The request, once its token is that of the Pod it names, in this workspace.
fn from_holder(call: &Call) -> Result<(LeaseRequest, WorkspaceStore)> {
    call.cli().check_lifecycle_fence()?;
    let request: LeaseRequest = call.body()?;
    ensure!(
        uuid::Uuid::parse_str(&request.holder).is_ok(),
        "holder must be a Pod UID"
    );
    authorize_runtime(call, &request.holder)?;
    Ok((request, call.cli().store()?))
}

/// A start still delivers the prompts that waited for it: the runner resumes
/// no turn of its own before them (ADM-68).
fn is_starting(store: &WorkspaceStore, id: &str) -> Result<bool> {
    Ok(store.find(id)?.phase == STARTING)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Lease {
    workspace_id: String,
    holder: String,
    fencing_token: u64,
    expires_at: u64,
    starting: bool,
}

fn claim_lease(call: &Call) -> Answer<Lease> {
    let (request, mut store) = from_holder(call)?;
    let id = call.id();
    ensure!(
        request.fencing_token.is_none(),
        "lease acquisition must not include fencingToken"
    );
    let claim = match store.claim_runtime_lease(id, &request.holder, RUNTIME_LEASE_SECONDS) {
        Err(error) if format!("{error:#}").contains("held by another pod") => {
            revoke_lease_of_moved_workspace(call.cli(), &mut store, id, &request.holder)?;
            store.claim_runtime_lease(id, &request.holder, RUNTIME_LEASE_SECONDS)
        }
        claim => claim,
    };
    let (fencing_token, expires_at) = claim?;
    crate::workspace_power::notify_power_changed();
    Ok((
        200,
        Lease {
            workspace_id: id.to_owned(),
            holder: request.holder,
            fencing_token,
            expires_at,
            starting: is_starting(&store, id)?,
        },
    ))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RenewedLease {
    #[serde(flatten)]
    lease: Lease,
    /// An update's window the runner has to acknowledge.
    maintenance_id: Option<String>,
    /// How long the agent may sit idle; none never stops it (ADM-198).
    idle_stop_after_seconds: Option<u64>,
    /// How long a bot may sit idle before its chat is emptied (ADM-201).
    idle_clear_after_seconds: Option<u64>,
    /// The workspace's name now, since `adm rename` changes it (ADM-86).
    name: String,
}

fn renew_lease(call: &Call) -> Answer<RenewedLease> {
    let (request, mut store) = from_holder(call)?;
    let id = call.id();
    let fencing_token = request
        .fencing_token
        .context("lease renewal needs fencingToken")?;
    let expires_at =
        store.renew_runtime_lease(id, &request.holder, fencing_token, RUNTIME_LEASE_SECONDS)?;
    let maintenance_id = store.runtime_maintenance_for_lease(id, &request.holder, fencing_token)?;
    let workspace = store.find(id)?;
    let idle_stop_after_seconds = crate::workspace_power::idle_stop_limit(&store, &workspace)?;
    let idle_clear_after_seconds = crate::workspace_power::idle_clear_limit(&store, &workspace)?;
    notify_runtime_maintenance_changed();
    crate::workspace_power::notify_power_changed();
    Ok((
        200,
        RenewedLease {
            lease: Lease {
                workspace_id: id.to_owned(),
                holder: request.holder,
                fencing_token,
                expires_at,
                starting: is_starting(&store, id)?,
            },
            maintenance_id,
            idle_stop_after_seconds,
            idle_clear_after_seconds,
            name: workspace.name,
        },
    ))
}

#[derive(Serialize)]
struct Acknowledgement {
    acknowledged: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

fn acknowledge_maintenance(call: &Call) -> Answer<Acknowledgement> {
    let (request, mut store) = from_holder(call)?;
    let id = call.id();
    let fencing_token = request
        .fencing_token
        .context("maintenance acknowledgement needs fencingToken")?;
    let maintenance_id = request
        .maintenance_id
        .context("maintenance acknowledgement needs maintenanceId")?;
    let expires_at = request
        .expires_at
        .context("maintenance acknowledgement needs expiresAt")?;
    let acknowledged = store.acknowledge_runtime_maintenance(
        id,
        &request.holder,
        fencing_token,
        &maintenance_id,
        expires_at,
    )?;
    let reason = match acknowledged {
        RuntimeMaintenanceAck::Acknowledged => {
            notify_runtime_maintenance_changed();
            None
        }
        RuntimeMaintenanceAck::WindowEnded => {
            eprintln!(
                "adm lifecycle runtime maintenance ack for ended window {maintenance_id} from workspace {id} holder {} answered window-ended; its lease stays valid",
                request.holder
            );
            Some("window-ended")
        }
    };
    Ok((
        200,
        Acknowledgement {
            acknowledged: reason.is_none(),
            reason,
        },
    ))
}

#[derive(Serialize)]
struct LeaseCheck {
    valid: bool,
}

fn check_lease(call: &Call) -> Answer<LeaseCheck> {
    let (request, mut store) = from_holder(call)?;
    let fencing_token = request
        .fencing_token
        .context("runtime check needs fencingToken")?;
    store.check_runtime_lease(call.id(), &request.holder, fencing_token)?;
    Ok((200, LeaseCheck { valid: true }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdleStop {
    /// None when the stop is not due after all.
    operation_id: Option<String>,
}

/// ADM-198: the runner has seen its agent idle for the whole
/// `coding-agent-idle-stop` period, on a lease renewal.
fn stop_idle_agent(call: &Call) -> Answer<IdleStop> {
    let (request, mut store) = from_holder(call)?;
    let id = call.id();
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
    let operation_id = if maintenance {
        None
    } else {
        crate::workspace_power::admit_idle_stop(&mut store, id, idle_seconds)?
    };
    if let Some(operation_id) = &operation_id {
        if store
            .find(id)
            .is_ok_and(|workspace| crate::is_agy(&workspace))
        {
            crate::agy_gateway::recheck(call.cli(), "agy workspace idle stop");
        }
        call.wake(operation_id);
    }
    Ok((200, IdleStop { operation_id }))
}

/// Long enough to ride out a lifecycle restart or the loss of the lifecycle node
/// (TASK-91): runners stop on rejection, and on their own deadline only after
/// five minutes without the lifecycle.
const RUNTIME_LEASE_SECONDS: u64 = 300;
