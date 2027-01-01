//! Stop a workspace without destroying it, and start it again (ADM-68).
//!
//! Phases: `ready` → `stopping` → `stopped` → (`queued` →) `starting` →
//! `ready`. Both are durable lifecycle operations. A stop waits until the
//! agent's work is done (its runner's `POST .../drain`), scales both
//! Deployments to 0, waits for the Pods to go, revokes the runtime lease and
//! frees the Kueue slot; the namespace, claim and repository bases PV stay. A
//! start applies the current manifest, so it runs the images recorded last.
//!
//! `stopped_at` is set from `stopped` until the workspace is ready again:
//! `queued` with it is waiting for a slot after a start, not after a create.
//!
//! Prompts for a workspace that isn't up travel on `start` operations and wait
//! in `waiting_prompts`, in order, until its runner takes them.

use crate::{
    Cli,
    lifecycle::{OperationReceipt, OperationRequest, UpdateLocks, ensure_operation_current},
    lifecycle_routes::Authorized,
    token_digest::TokenDigest,
    workspaces::{
        OVERTAKEN_START, READINESS_STAGE, Workspace, WorkspaceStore, kubectl, lifecycle_receipt,
        lifecycle_stage,
    },
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Read, Write},
    net::{IpAddr, Shutdown, SocketAddr, TcpStream},
    sync::{Condvar, LazyLock, Mutex, MutexGuard},
    thread,
    time::Duration,
};

pub const STOPPING: &str = "stopping";
pub const STOPPED: &str = "stopped";
pub const STARTING: &str = "starting";
/// The setting that says how long an agent may be idle before it is stopped.
pub const IDLE_STOP: &str = "coding-agent-idle-stop";
/// How long a bot may be idle before its chat is emptied (ADM-201).
pub const IDLE_CLEAR: &str = "bot-idle-clear";

/// No waiting prompts: left out of a workspace's JSON.
pub fn is_zero(count: &u64) -> bool {
    *count == 0
}

pub const POWER_TABLES: &str = "CREATE TABLE IF NOT EXISTS waiting_prompts(seq INTEGER PRIMARY KEY AUTOINCREMENT,workspace_id TEXT NOT NULL,request_id TEXT NOT NULL,operation_id TEXT NOT NULL,body TEXT NOT NULL,refused TEXT,UNIQUE(workspace_id,request_id));";

/// A runner sends a blank line every 15 s while it drains.
const DRAIN_SILENCE: Duration = Duration::from_secs(45);
/// What `--force` gives a runner to abort its work before the Pod goes anyway.
const FORCED_DRAIN: Duration = Duration::from_secs(30);
/// The runner itself waits up to 60 s for Claude Code.
const AGENT_READY_TIMEOUT: Duration = Duration::from_secs(90);
const PROMPT_TIMEOUT: Duration = Duration::from_secs(60);

/// A prompt carried by a `start`, as the runner's `/input` takes it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitingPrompt {
    pub message: String,
    pub request_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_busy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
}

/// Phases in which a workspace's own Pod may call the lifecycle.
pub fn has_running_pod(phase: &str) -> bool {
    matches!(phase, "provisioning" | "ready" | STOPPING | STARTING)
}

/// Not up, or going down only because it was idle, but a start brings it
/// back: a prompt for it waits.
pub fn needs_start(w: &Workspace) -> bool {
    match w.phase.as_str() {
        STOPPING => w.idle_stop,
        "deleting" | "deleted" => false,
        _ => w.stopped_at.is_some(),
    }
}

pub fn is_power_operation(kind: &str) -> bool {
    matches!(kind, "stop" | "start")
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// --- Signal --------------------------------------------------------------------

/// Bumped when a stop or start ends or is superseded, and when a runner
/// claims or renews its lease (so it can be reached).
static POWER_SIGNAL: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());

pub fn notify_power_changed() {
    *locked(&POWER_SIGNAL.0) += 1;
    POWER_SIGNAL.1.notify_all();
}

fn wait_for_power_change(since: u64) {
    let mut generation = locked(&POWER_SIGNAL.0);
    while *generation == since {
        generation = POWER_SIGNAL
            .1
            .wait(generation)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
    }
}

// --- Admission (inside the store's admission transaction) ------------------------

pub(crate) fn load(connection: &Connection, workspace_id: &str) -> Result<Workspace> {
    let raw: String = connection
        .query_row(
            "SELECT spec FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .with_context(|| format!("workspace not found: {workspace_id}"))?;
    Ok(serde_json::from_str(&raw)?)
}

pub(crate) fn put(connection: &Connection, fence: i64, w: &Workspace) -> Result<()> {
    let changed = connection.execute(
        "UPDATE workspaces SET phase=?2,spec=?3,fencing_token=?4 WHERE id=?1 AND fencing_token<=?4",
        params![w.id, w.phase, serde_json::to_string(w)?, fence],
    )?;
    ensure!(
        changed == 1,
        crate::lease::LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
    );
    Ok(())
}

/// Replaces the workspace's unfinished and failed operations of `kinds` with
/// `operation_id`: they never run again (TASK-163), and a worker still running
/// one stops at its next check.
pub(crate) fn supersede_operations(
    connection: &Connection,
    fence: i64,
    workspace_id: &str,
    kinds: &[&str],
    operation_id: &str,
    by: &str,
) -> Result<()> {
    for kind in kinds {
        connection.execute(
            "UPDATE lifecycle_operations SET status='superseded',stage='superseded',last_error=?4,timings=json_set(timings,'$.supersededBy',?3),updated_at=?5,fencing_token=?6 WHERE workspace_id=?1 AND kind=?2 AND status IN ('accepted','running','queued','failed') AND operation_id!=?3 AND fencing_token<=?6",
            params![
                workspace_id,
                kind,
                operation_id,
                format!("superseded by {by} operation {operation_id}"),
                crate::workspaces::now() as i64,
                fence
            ],
        )?;
    }
    Ok(())
}

/// The workspace's unfinished or failed stop: (operation, status, forced).
fn open_stop(
    connection: &Connection,
    workspace_id: &str,
) -> Result<Option<(String, String, bool)>> {
    Ok(connection
        .query_row(
            "SELECT operation_id,status,COALESCE(json_extract(request,'$.force'),0) FROM lifecycle_operations WHERE workspace_id=?1 AND kind='stop' AND status IN ('accepted','running','failed') ORDER BY rowid DESC LIMIT 1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

/// Returns the pending stop this request joins, if it does: only `--force`
/// replaces a stop that still waits, and any stop replaces the lifecycle's own
/// of an idle agent, which new work would cancel.
pub(crate) fn admit_stop(
    connection: &Connection,
    fence: i64,
    operation_id: &str,
    workspace_id: &str,
    force: bool,
    idle: bool,
) -> Result<Option<String>> {
    let mut w = load(connection, workspace_id)?;
    ensure!(
        !idle || w.phase == "ready",
        "workspace {} is {}, not idle",
        w.name,
        w.phase
    );
    match w.phase.as_str() {
        STOPPED => return Ok(None),
        STOPPING => {
            if let Some((pending, status, forced)) = open_stop(connection, workspace_id)?
                && (w.stop_scaling || (!w.idle_stop && (forced || !force)))
            {
                if status == "failed" {
                    crate::workspaces::reaccept_operation(
                        connection,
                        fence,
                        &pending,
                        workspace_id,
                    )?;
                }
                return Ok(Some(pending));
            }
        }
        "ready" => {}
        _ if w.stopped_at.is_some() && w.phase != "deleting" && w.phase != "deleted" => {}
        "deleting" | "deleted" => bail!("workspace {} is being deleted", w.name),
        phase => bail!(
            "workspace {} is {phase}: it never finished being created, so it can't be stopped; adm destroy {} removes it",
            w.name,
            w.name
        ),
    }
    supersede_operations(
        connection,
        fence,
        workspace_id,
        &["stop", "start"],
        operation_id,
        "stop",
    )?;
    w.phase = STOPPING.into();
    w.idle_stop = idle;
    w.stop_operation_id = Some(operation_id.to_owned());
    w.last_error = None;
    put(connection, fence, &w)?;
    Ok(None)
}

/// Kept until the workspace is up, for `operation_id` to deliver.
pub(crate) fn keep_prompt(
    connection: &Connection,
    workspace_id: &str,
    operation_id: &str,
    prompt: &WaitingPrompt,
) -> Result<()> {
    connection.execute(
        "INSERT INTO waiting_prompts(workspace_id,request_id,operation_id,body) VALUES(?1,?2,?3,?4) ON CONFLICT(workspace_id,request_id) DO NOTHING",
        params![
            workspace_id,
            prompt.request_id,
            operation_id,
            serde_json::to_string(prompt)?
        ],
    )?;
    Ok(())
}

pub(crate) fn admit_start(
    connection: &Connection,
    fence: i64,
    operation_id: &str,
    workspace_id: &str,
    prompt: Option<&WaitingPrompt>,
) -> Result<()> {
    let mut w = load(connection, workspace_id)?;
    ensure!(
        w.phase != "deleting" && w.phase != "deleted",
        "workspace {} is being deleted",
        w.name
    );
    ensure!(
        w.phase == "ready" || w.phase == STOPPING || w.stopped_at.is_some(),
        "workspace {} is {}: it never finished being created, so it can't be started",
        w.name,
        w.phase
    );
    if let Some(prompt) = prompt {
        ensure!(
            w.harness.as_deref() != Some(crate::claude_agents::NO_AGENT_HARNESS),
            "workspace {} has no agent (harness none) to prompt",
            w.name
        );
        ensure!(
            w.harness.as_deref() != Some(crate::claude_agents::CLAUDE_HARNESS)
                || prompt.conversation.is_some(),
            "choose its conversation: {} runs Claude Code and is {}, so its prompt cache is probably cold by the time it takes the prompt. Send it again with conversation \"clear\" (a new, empty conversation; files stay) or \"continue\" (reloads the whole old one)",
            w.name,
            w.phase
        );
        keep_prompt(connection, workspace_id, operation_id, prompt)?;
    }
    let scaling = w.stop_scaling
        && open_stop(connection, workspace_id)?.is_some_and(|(_, status, _)| status != "failed");
    if w.phase == "ready" || scaling {
        // Nothing to undo; past the scale-down the operation waits for `stopped`.
        return Ok(());
    }
    supersede_operations(
        connection,
        fence,
        workspace_id,
        &["stop"],
        operation_id,
        "start",
    )?;
    if w.phase == STOPPING && w.stopped_at.is_none() && !w.stop_scaling {
        w.phase = "ready".into();
    } else if w.phase != crate::agent_queue::QUEUED {
        w.phase = STARTING.into();
        w.stopped_at.get_or_insert_with(crate::workspaces::now);
    }
    w.stop_operation_id = None;
    w.stop_scaling = false;
    w.idle_stop = false;
    w.last_error = None;
    put(connection, fence, &w)
}

/// Destroy wins from every phase: no stop, start or waiting prompt survives.
pub(crate) fn admit_delete(
    connection: &Connection,
    fence: i64,
    operation_id: &str,
    workspace_id: &str,
) -> Result<()> {
    supersede_operations(
        connection,
        fence,
        workspace_id,
        &["stop", "start"],
        operation_id,
        "delete",
    )?;
    connection.execute(
        "DELETE FROM waiting_prompts WHERE workspace_id=?1",
        [workspace_id],
    )?;
    crate::bot_maker::erase_connector_token(connection, workspace_id)?;
    Ok(())
}

// --- Idle agents (ADM-198) -------------------------------------------------------
//
// The runner watches its agent as it renews its lease (every 10 s,
// packages/runner/src/idle.ts) and asks for the stop itself, so an agent the
// lifecycle hears nothing from is never stopped, and nothing here polls. The
// stop asks the runner once more before it scales anything down.

/// Checks `coding-agent-idle-stop` or `bot-idle-clear` and returns the form
/// it is stored in.
pub fn idle_setting(key: &str, value: &str) -> Result<String> {
    let value = value.trim();
    Ok(match idle_seconds(key, value)? {
        None => "off".into(),
        Some(_) => value.to_owned(),
    })
}

fn idle_seconds(key: &str, value: &str) -> Result<Option<u64>> {
    if value == "off" || value == "0" {
        return Ok(None);
    }
    let seconds = value.char_indices().last().and_then(|(at, unit)| {
        let unit = match unit {
            's' => 1,
            'm' => 60,
            'h' => 3600,
            'd' => 86400,
            _ => return None,
        };
        let count = &value[..at];
        count
            .bytes()
            .all(|byte| byte.is_ascii_digit())
            .then(|| count.parse::<u32>().ok())
            .flatten()
            .map(|count| u64::from(count) * unit)
    });
    match seconds {
        Some(0) => Ok(None),
        Some(seconds) => Ok(Some(seconds)),
        None => bail!(
            "{key} must be a whole number with s, m, h or d, such as 90m or 2h, or off, not {value:?}"
        ),
    }
}

/// After how many idle seconds this workspace is stopped; `None` for never:
/// bots, workspaces with no agent, and when the setting is off.
pub fn idle_stop_limit(store: &WorkspaceStore, w: &Workspace) -> Result<Option<u64>> {
    if w.role != "coding" || !w.agent_enabled {
        return Ok(None);
    }
    stored_idle_seconds(store, IDLE_STOP)
}

/// After how many idle seconds this bot's chat is emptied (ADM-201); `None`
/// for never: not a bot, or the setting is off.
pub fn idle_clear_limit(store: &WorkspaceStore, w: &Workspace) -> Result<Option<u64>> {
    if w.role != "bot" {
        return Ok(None);
    }
    stored_idle_seconds(store, IDLE_CLEAR)
}

fn stored_idle_seconds(store: &WorkspaceStore, key: &str) -> Result<Option<u64>> {
    let value = store
        .installation_settings()?
        .value(key)?
        .with_context(|| format!("{key} has a default"))?;
    idle_seconds(key, &value)
}

/// Admits the stop of an agent its runner has seen idle for `idle_for`
/// seconds; `None` when it is not due after all.
pub fn admit_idle_stop(
    store: &mut WorkspaceStore,
    workspace_id: &str,
    idle_for: u64,
) -> Result<Option<String>> {
    let w = store.find(workspace_id)?;
    if w.phase != "ready" || idle_stop_limit(store, &w)?.is_none_or(|limit| idle_for < limit) {
        return Ok(None);
    }
    let receipt = crate::lifecycle::admit(
        store,
        &OperationRequest::Stop {
            operation_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: w.id.clone(),
            force: false,
            idle: true,
        },
    )?;
    eprintln!(
        "adm lifecycle: stopping {} ({}): idle for {}",
        w.name,
        w.id,
        describe_duration(idle_for)
    );
    Ok(Some(receipt.operation_id))
}

/// New work reached an agent being stopped for idleness: cancels the stop
/// with a start, unless its scale-down has begun. Returns the start.
pub fn cancel_idle_stop(store: &mut WorkspaceStore, w: &Workspace) -> Result<Option<String>> {
    if w.phase != STOPPING || !w.idle_stop || w.stop_scaling {
        return Ok(None);
    }
    let receipt = crate::lifecycle::admit(
        store,
        &OperationRequest::Start {
            operation_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: w.id.clone(),
            prompt: None,
        },
    )?;
    end_superseded_drain(store, &w.id)?;
    // The scale-down may have begun in between: then the start waits for it,
    // and this work is refused.
    Ok((store.find(&w.id)?.phase == "ready").then_some(receipt.operation_id))
}

/// One rounded unit: "45s", "12m", "2h", "3d".
pub fn describe_roughly(seconds: u64) -> String {
    let rounded = |unit: u64| (seconds + unit / 2) / unit;
    match seconds {
        0..60 => format!("{seconds}s"),
        _ if rounded(60) < 60 => format!("{}m", rounded(60)),
        _ if rounded(3600) < 24 => format!("{}h", rounded(3600)),
        _ => format!("{}d", rounded(86400)),
    }
}

/// "45s", "12m", "2h 5m", "3d 4h".
pub fn describe_duration(seconds: u64) -> String {
    let (large, unit, small, small_unit) = match seconds {
        0..60 => return format!("{seconds}s"),
        60..3600 => return format!("{}m", seconds / 60),
        3600..86400 => (seconds / 3600, "h", seconds % 3600 / 60, "m"),
        _ => (seconds / 86400, "d", seconds % 86400 / 3600, "h"),
    };
    if small == 0 {
        format!("{large}{unit}")
    } else {
        format!("{large}{unit} {small}{small_unit}")
    }
}

/// The runner's idle report, unless a turn runs or waits for an answer, or
/// Claude is still coming up (ADM-299). The status needn't be `idle`: a Pi
/// agent with no model (`needs_model`) or a failed turn (`error`) does nothing
/// either, and is stopped just the same.
fn idle_report<'a>(workspace: &'a Value, activity: &Value) -> Option<&'a Value> {
    (!matches!(
        activity["status"].as_str()?,
        "running" | "waiting" | "starting"
    ))
    .then(|| workspace["runtime_status"].get("idle"))
    .flatten()
}

/// How long ago the agent last worked (ADM-263). A runner from before says
/// only for how long a coding agent has counted as idle, which starts again
/// while something such as an open shell keeps it from being stopped.
pub fn worked_seconds_ago(workspace: &Value, activity: &Value) -> Option<u64> {
    if matches!(
        activity["status"].as_str()?,
        "running" | "waiting" | "starting"
    ) {
        return None;
    }
    workspace["runtime_status"]["idleSeconds"]
        .as_u64()
        .or_else(|| {
            let idle = idle_report(workspace, activity)?;
            idle.get("blockedBy")
                .is_none()
                .then(|| idle["forSeconds"].as_u64())?
        })
}

/// `adm status`'s ACTIVITY for an agent with no turn going: "idle 1h 5m",
/// "needs_model, idle 1h 5m", "stopped (idle)", and with a background command
/// or its own question left "waiting 34m (command)", "waiting 5m (answer)"
/// (ADM-307). A runner from before doesn't say the last two.
pub fn describe_idle(workspace: &Value, activity: &Value) -> Option<String> {
    describe_idle_as(workspace, activity, describe_duration)
}

/// The same for `adm list`, with the time as `describe` writes it.
pub fn describe_idle_as(
    workspace: &Value,
    activity: &Value,
    describe: fn(u64) -> String,
) -> Option<String> {
    let status = activity["status"].as_str()?;
    if status == STOPPED {
        return (workspace["idle_stop"] == true).then(|| "stopped (idle)".into());
    }
    let waits_for = &workspace["runtime_status"]["waitsFor"];
    if let (Some(kind), Some(seconds)) = (waits_for["kind"].as_str(), waits_for["seconds"].as_u64())
    {
        return Some(format!("waiting {} ({kind})", describe(seconds)));
    }
    let idle = format!(
        "idle {}",
        describe(worked_seconds_ago(workspace, activity)?)
    );
    Some(if status == "idle" {
        idle
    } else {
        format!("{status}, {idle}")
    })
}

/// `adm status`: what an agent whose turn is over waits for (ADM-307). Its
/// question has lines of its own when the runner could read it.
fn waits_for_line(workspace: &Value) -> Option<String> {
    let waits_for = &workspace["runtime_status"]["waitsFor"];
    let time = describe_duration(waits_for["seconds"].as_u64()?);
    if waits_for["kind"] == "answer" {
        return workspace["runtime_status"]["activity"]
            .get("pendingQuestions")
            .is_none()
            .then(|| format!("Waits for: an answer to its own question, for {time}"));
    }
    let commands: Vec<&str> = waits_for["commands"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let named = if commands.is_empty() {
        String::new()
    } else {
        format!(": {}", commands.join("; "))
    };
    Some(format!(
        "Waits for: a background command, its turn has been over for {time}{named}"
    ))
}

/// `adm status`: since when the agent is idle and what happens next, or why
/// an agent with no turn going does not count as idle.
fn idle_line(workspace: &Value) -> Option<String> {
    let idle = idle_report(workspace, &workspace["runtime_status"]["activity"])?;
    let reasons = idle["blockedBy"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    if !reasons.is_empty() {
        return Some(format!(
            "Idle: no; it doesn't count as idle because of {}",
            reasons.join(" and ")
        ));
    }
    let seconds = idle["forSeconds"].as_u64()?;
    let next = match idle["stopsAfterSeconds"].as_u64() {
        Some(limit) => format!(
            "stopped by itself after {} idle, and a prompt starts it again",
            describe_duration(limit)
        ),
        None => "never stopped for it".into(),
    };
    Some(format!(
        "Idle: for {}; {next} (adm settings {IDLE_STOP})",
        describe_duration(seconds)
    ))
}

// --- Store steps -------------------------------------------------------------------

impl WorkspaceStore {
    /// Runs `change` on the workspace in one transaction, only while
    /// `operation_id` has not been superseded.
    pub(crate) fn step<T>(
        &mut self,
        workspace_id: &str,
        operation_id: &str,
        change: impl FnOnce(&Connection, &mut Workspace) -> Result<T>,
    ) -> Result<(Workspace, T)> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::workspaces::ensure_store_fence(&transaction, self.fencing_token)?;
        ensure!(
            lifecycle_receipt(&transaction, operation_id)?.status != "superseded",
            "operation {operation_id} was superseded"
        );
        let mut w = load(&transaction, workspace_id)?;
        let answer = change(&transaction, &mut w)?;
        put(&transaction, self.fencing_token as i64, &w)?;
        transaction.commit()?;
        Ok((w, answer))
    }

    /// Operations waiting for the workspace's Kueue slot: its create, or
    /// every start sent since it was stopped.
    pub fn queued_operations(&self, workspace_id: &str) -> Result<Vec<String>> {
        let mut statement = self.connection.prepare(
            "SELECT operation_id FROM lifecycle_operations WHERE workspace_id=?1 AND status='queued' ORDER BY rowid",
        )?;
        let rows = statement.query_map([workspace_id], |row| row.get(0))?;
        rows.map(|row| Ok(row?)).collect()
    }

    /// The other starts of this operation's workspace that nothing else wakes.
    pub fn overtaken_starts(&self, operation_id: &str) -> Result<Vec<String>> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT operation.operation_id FROM lifecycle_operations AS operation JOIN workspaces AS workspace ON workspace.id=operation.workspace_id
             WHERE workspace.id=(SELECT workspace_id FROM lifecycle_operations WHERE operation_id=?1) AND {OVERTAKEN_START} ORDER BY operation.rowid"
        ))?;
        let rows = statement.query_map([operation_id], |row| row.get(0))?;
        rows.map(|row| Ok(row?)).collect()
    }

    /// Leaves the operation waiting for a slot, only while its workspace waits
    /// for one too, in one transaction. `false`: the workspace has moved on
    /// since the operation looked, and it has to run again.
    pub fn leave_queued(&self, operation_id: &str) -> Result<bool> {
        let transaction = rusqlite::Transaction::new_unchecked(
            &self.connection,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let waits: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM lifecycle_operations AS operation JOIN workspaces AS workspace ON workspace.id=operation.workspace_id WHERE operation.operation_id=?1 AND workspace.phase=?2)",
            [operation_id, crate::agent_queue::QUEUED],
            |row| row.get(0),
        )?;
        if waits {
            self.update_lifecycle_operation(
                operation_id,
                crate::agent_queue::QUEUED,
                "waiting for a slot",
                None,
            )?;
            transaction.commit()?;
        }
        Ok(waits)
    }

    fn next_waiting_prompt(&self, workspace_id: &str) -> Result<Option<(i64, String)>> {
        Ok(self
            .connection
            .query_row(
                "SELECT seq,body FROM waiting_prompts WHERE workspace_id=?1 AND refused IS NULL ORDER BY seq LIMIT 1",
                [workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub fn waiting_prompts(&self, workspace_id: &str) -> Result<u64> {
        Ok(self.connection.query_row(
            "SELECT COUNT(*) FROM waiting_prompts WHERE workspace_id=?1 AND refused IS NULL",
            [workspace_id],
            |row| row.get::<_, i64>(0),
        )? as u64)
    }

    /// Why the runner refused the prompt `operation_id` carried, once.
    fn take_refused_prompt(&self, operation_id: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "DELETE FROM waiting_prompts WHERE operation_id=?1 AND refused IS NOT NULL RETURNING refused",
                [operation_id],
                |row| row.get(0),
            )
            .optional()?)
    }
}

// --- Calls to a runner ----------------------------------------------------------------

const LIFECYCLE_CALL_BEARER_PREFIX: &str = "adm-lifecycle-call.";

/// Bearers of the lifecycle's own calls to runners, by workspace. A runner
/// presents one to `runtime/authorize` like any caller's token.
static LIFECYCLE_CALLS: Mutex<BTreeMap<TokenDigest, String>> = Mutex::new(BTreeMap::new());

struct LifecycleCall(String);

impl LifecycleCall {
    fn to(workspace: &Workspace) -> Self {
        let bearer = format!(
            "{LIFECYCLE_CALL_BEARER_PREFIX}{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        locked(&LIFECYCLE_CALLS).insert(TokenDigest::of(&bearer), workspace.id.clone());
        Self(bearer)
    }
}

impl Drop for LifecycleCall {
    fn drop(&mut self) {
        locked(&LIFECYCLE_CALLS).remove(&TokenDigest::of(&self.0));
    }
}

/// `runtime/authorize` for a lifecycle call's bearer; `None` for any other.
pub(crate) fn authorize_lifecycle_call(
    authorization: &str,
    target_id: &str,
    action: &str,
) -> Option<Result<Authorized>> {
    let bearer = authorization
        .strip_prefix("Bearer ")
        .filter(|bearer| bearer.starts_with(LIFECYCLE_CALL_BEARER_PREFIX))?;
    let known = locked(&LIFECYCLE_CALLS)
        .get(&TokenDigest::of(bearer))
        .is_some_and(|id| id == target_id);
    Some(if known && matches!(action, "lifecycle" | "prompt") {
        Ok(Authorized::call())
    } else {
        Err(anyhow::anyhow!(
            "runtime caller is not authorized for workspace {target_id}: unknown lifecycle call"
        ))
    })
}

/// How long Kubernetes may take to say where a runner is. Far longer than a
/// message waits: without an answer, `adm stop --force` goes on without the
/// agent's work, and a start with a waiting prompt fails.
const RUNNER_ADDRESS_LIMIT: Duration = Duration::from_secs(30);

pub(crate) fn call_runner(
    cli: &Cli,
    w: &Workspace,
    endpoint: &str,
    body: &Value,
    timeout: Duration,
) -> Result<(u16, Value)> {
    call_runner_within(cli, w, endpoint, body, timeout, RUNNER_ADDRESS_LIMIT)
}

/// In an error of `call_runner_within`: the runner didn't get the request.
#[derive(Debug)]
pub(crate) struct NotAsked;

impl std::fmt::Display for NotAsked {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("its runner was not reached")
    }
}

/// What a runner answers, a bot's whole schedule included. It comes from a
/// workspace's own Pod, which must not fill the lifecycle's memory.
const MAX_RUNNER_ANSWER_BYTES: u64 = 16 * 1024 * 1024;

/// `address_limit`: how long Kubernetes may take to say where the runner is.
pub(crate) fn call_runner_within(
    cli: &Cli,
    w: &Workspace,
    endpoint: &str,
    body: &Value,
    timeout: Duration,
    address_limit: Duration,
) -> Result<(u16, Value)> {
    let ip = crate::manager_messages::workspace_pod_ip(cli, w, address_limit).context(NotAsked)?;
    let call = LifecycleCall::to(w);
    let response = reqwest::blocking::Client::builder()
        // A misled Pod must not send the lifecycle to an address of its choice.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(timeout)
        .build()?
        .post(format!(
            "http://{}/v1/workspaces/{}/{endpoint}",
            SocketAddr::new(ip, cli.runtime_status_port),
            w.id
        ))
        .bearer_auth(&call.0)
        .json(body)
        .send()
        .map_err(|error| {
            let reached = !error.is_connect();
            let error = anyhow::Error::new(error);
            if reached {
                error
            } else {
                error.context(NotAsked)
            }
        })?;
    let status = response.status().as_u16();
    let mut answer = Vec::new();
    response
        .take(MAX_RUNNER_ANSWER_BYTES)
        .read_to_end(&mut answer)
        .with_context(|| format!("read the runner's answer {status}"))?;
    let answer = serde_json::from_slice(&answer)
        .with_context(|| format!("runner answered {status} without JSON"))?;
    Ok((status, answer))
}

// --- Drain -----------------------------------------------------------------------------

struct Drain {
    operation_id: String,
    stream: Option<TcpStream>,
    waiting_for: Vec<String>,
}

/// Stops waiting for their agent's work, by workspace.
static DRAINS: Mutex<BTreeMap<String, Drain>> = Mutex::new(BTreeMap::new());

/// Holds the runner's drain open. While it is, no loop or wakeup starts there;
/// dropping it lets them run again.
struct DrainHold {
    workspace_id: String,
    operation_id: String,
}

impl DrainHold {
    fn register(workspace_id: &str, operation_id: &str) -> Self {
        locked(&DRAINS).insert(
            workspace_id.to_owned(),
            Drain {
                operation_id: operation_id.to_owned(),
                stream: None,
                waiting_for: Vec::new(),
            },
        );
        Self {
            workspace_id: workspace_id.to_owned(),
            operation_id: operation_id.to_owned(),
        }
    }

    /// Changes this drain's entry, unless a newer stop has taken its place.
    fn update(&self, change: impl FnOnce(&mut Drain)) {
        if let Some(drain) = locked(&DRAINS)
            .get_mut(&self.workspace_id)
            .filter(|drain| drain.operation_id == self.operation_id)
        {
            change(drain);
        }
    }

    fn waits_for(&self, cli: &Cli, reasons: Vec<String>) -> Result<()> {
        let stage = format!("waiting for {}", reasons.join(" and "));
        self.update(|drain| drain.waiting_for = reasons);
        cli.store()?
            .update_lifecycle_operation(&self.operation_id, "running", &stage, None)
    }
}

impl Drop for DrainHold {
    fn drop(&mut self) {
        let mut drains = locked(&DRAINS);
        if drains
            .get(&self.workspace_id)
            .is_some_and(|drain| drain.operation_id == self.operation_id)
            && let Some(stream) = drains
                .remove(&self.workspace_id)
                .and_then(|drain| drain.stream)
        {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

/// After an admission: ends the workspace's drain if its stop was superseded.
pub fn end_superseded_drain(store: &WorkspaceStore, workspace_id: &str) -> Result<()> {
    let draining = locked(&DRAINS)
        .get(workspace_id)
        .map(|drain| drain.operation_id.clone());
    if let Some(operation_id) = draining
        && store.lifecycle_operation(&operation_id)?.status == "superseded"
        && let Some(drain) = locked(&DRAINS)
            .get(workspace_id)
            .filter(|drain| drain.operation_id == operation_id)
        && let Some(stream) = &drain.stream
    {
        let _ = stream.shutdown(Shutdown::Both);
    }
    notify_power_changed();
    Ok(())
}

/// Ends the workspace's drain, whose runner is gone with its node (ADM-250).
pub(crate) fn end_drain(workspace_id: &str) {
    if let Some(stream) = locked(&DRAINS)
        .get(workspace_id)
        .and_then(|drain| drain.stream.as_ref())
    {
        let _ = stream.shutdown(Shutdown::Both);
    }
    notify_power_changed();
}

/// Waits until the runner says its work is done. A runner that can't be asked
/// may still have work (its Pod is moving, say), so the stop stays pending,
/// says why, and asks again when a runner next renews its lease.
fn drain(cli: &Cli, w: &Workspace, operation_id: &str, force: bool) -> Result<DrainHold> {
    let hold = DrainHold::register(&w.id, operation_id);
    loop {
        cli.check_lifecycle_fence()?;
        ensure_operation_current(cli)?;
        let since = *locked(&POWER_SIGNAL.0);
        let Err(error) = drain_runner(cli, w, &hold, force, None) else {
            return Ok(hold);
        };
        ensure_operation_current(cli)?;
        // Its node died (ADM-250): there is no work left to wait for.
        if cli.store()?.find(&w.id)?.stop_scaling {
            return Ok(hold);
        }
        eprintln!(
            "adm lifecycle: stopping {} ({}): its runner did not finish draining: {error:#}",
            w.name, w.id
        );
        if force {
            return Ok(hold);
        }
        hold.waits_for(cli, vec![format!("its runner to answer ({error:#})")])?;
        wait_for_power_change(since);
    }
}

/// Asks the runner of an agent being stopped for idleness whether it still is
/// idle. No answer is a no: an agent nobody can vouch for is never stopped.
fn drain_idle(cli: &Cli, w: &Workspace, operation_id: &str) -> Result<DrainHold> {
    let hold = DrainHold::register(&w.id, operation_id);
    cli.check_lifecycle_fence()?;
    ensure_operation_current(cli)?;
    let limit = idle_stop_limit(&cli.store()?, w)?
        .with_context(|| format!("{IDLE_STOP} was turned off"))?;
    drain_runner(cli, w, &hold, false, Some(limit))?;
    Ok(hold)
}

/// A runner from before ADM-68 knows none of these routes.
fn older_runner_hint(status: &str) -> &'static str {
    match status {
        "403" | "404" => {
            "; a workspace last updated before ADM could stop one has no answer to this: run adm update-workspace on it"
        }
        _ => "",
    }
}

/// One `POST .../drain`: JSON lines, `{"waitingFor":[…]}` whenever that
/// changes, a blank line every 15 s, then `{"drained":true}`. HTTP/1.0, so the
/// answer is not chunked.
fn drain_runner(
    cli: &Cli,
    w: &Workspace,
    hold: &DrainHold,
    force: bool,
    idle_seconds: Option<u64>,
) -> Result<()> {
    let ip: IpAddr = crate::manager_messages::workspace_pod_ip(cli, w, RUNNER_ADDRESS_LIMIT)?;
    let address = SocketAddr::new(ip, cli.runtime_status_port);
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))
        .context("connect to its runner")?;
    let deadline = std::time::Instant::now() + FORCED_DRAIN;
    stream.set_read_timeout(Some(if force { FORCED_DRAIN } else { DRAIN_SILENCE }))?;
    let registered = stream.try_clone()?;
    hold.update(|drain| drain.stream = Some(registered));
    // An admission that superseded this stop before the stream was registered
    // could not end it.
    ensure_operation_current(cli)?;
    let call = LifecycleCall::to(w);
    let mut body = json!({"force":force});
    if let Some(seconds) = idle_seconds {
        body["idleSeconds"] = json!(seconds);
    }
    let body = body.to_string();
    write!(
        stream,
        "POST /v1/workspaces/{}/drain HTTP/1.0\r\nhost: {address}\r\nauthorization: Bearer {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
        w.id,
        call.0,
        body.len()
    )?;
    let mut answer = BufReader::new(stream);
    let mut status = String::new();
    let read = answer.read_line(&mut status).context("read its answer")?;
    ensure!(read > 0, "the connection closed without an answer");
    let mut line = status.clone();
    while !line.trim().is_empty() {
        line.clear();
        answer.read_line(&mut line)?;
    }
    if status.split_whitespace().nth(1) != Some("200") {
        let mut refusal = String::new();
        answer.take(4096).read_to_string(&mut refusal)?;
        let code = status
            .split_whitespace()
            .nth(1)
            .unwrap_or_default()
            .to_owned();
        bail!("{} {refusal}{}", status.trim(), older_runner_hint(&code));
    }
    loop {
        line.clear();
        let read = answer.read_line(&mut line).context("read its progress")?;
        ensure!(read > 0, "the connection closed");
        ensure!(
            !force || std::time::Instant::now() < deadline,
            "its work did not end within {} s",
            FORCED_DRAIN.as_secs()
        );
        if line.trim().is_empty() {
            continue;
        }
        let progress: Value = serde_json::from_str(&line).context("decode its progress")?;
        if progress["drained"] == true {
            return Ok(());
        }
        if let Some(reason) = progress["notIdle"].as_str() {
            bail!("it is not idle any more: {reason}");
        }
        if let Some(error) = progress["error"].as_str() {
            bail!("{error}");
        }
        let reasons = progress["waitingFor"]
            .as_array()
            .context("its progress names nothing to wait for")?
            .iter()
            .filter_map(|reason| reason.as_str().map(str::to_owned))
            .collect();
        hold.waits_for(cli, reasons)?;
    }
}

// --- Running a stop or start --------------------------------------------------------------

/// Serialises a workspace's starts, so waiting prompts keep their order.
static START_RUNS: LazyLock<UpdateLocks> = LazyLock::new(UpdateLocks::default);
/// Held while a start applies resources. A destroy passes through it before
/// it deletes the namespace, or that apply could bring the namespace back.
static START_APPLIES: LazyLock<UpdateLocks> = LazyLock::new(UpdateLocks::default);

pub fn wait_for_start_apply(workspace_id: &str) {
    drop(locked(&START_APPLIES.of(workspace_id)));
}

pub(crate) fn power_operation_id(cli: &Cli) -> Result<String> {
    cli.lifecycle_operation_id
        .clone()
        .context("create, stop and start need a durable operation ID")
}

pub fn stop_persisted(cli: &Cli, workspace_id: &str, force: bool, idle: bool) -> Result<Workspace> {
    let operation_id = power_operation_id(cli)?;
    let w = cli.store()?.find(workspace_id)?;
    // An idle stop cut short after it was cancelled has nothing left to do.
    if w.phase == STOPPED || (idle && w.phase == "ready") {
        return Ok(w);
    }
    // A workspace whose start never finished took no work since its last stop.
    let no_work = w.stop_scaling
        || w.stopped_at.is_some()
        || w.harness.as_deref() == Some(crate::claude_agents::NO_AGENT_HARNESS);
    let _hold = if no_work {
        None
    } else if idle {
        match drain_idle(cli, &w, &operation_id) {
            Ok(hold) => Some(hold),
            Err(error) => {
                // Not a failure: the agent goes on, and its runner asks again
                // once it has been idle long enough.
                let (w, ()) = cli.store()?.step(workspace_id, &operation_id, |_, w| {
                    // Unless its node died (ADM-250).
                    if !w.stop_scaling {
                        w.phase = "ready".into();
                        w.idle_stop = false;
                        w.stop_operation_id = None;
                    }
                    Ok(())
                })?;
                if !w.stop_scaling {
                    eprintln!(
                        "adm lifecycle: {} ({}) keeps running: {error:#}",
                        w.name, w.id
                    );
                    return Ok(w);
                }
                None
            }
        }
    } else {
        Some(drain(cli, &w, &operation_id, force)?)
    };
    // An update or resize under way finishes first.
    let lock = crate::lifecycle::update_locks().of(workspace_id);
    let _guard = locked(&lock);
    let (w, ()) = cli.store()?.step(workspace_id, &operation_id, |_, w| {
        w.stop_scaling = true;
        Ok(())
    })?;
    if crate::is_agy(&w) {
        crate::agy_gateway::recheck(cli, "agy workspace stopped");
    }
    lifecycle_stage(cli, "stop", &w.name, "scaling to 0", || {
        let deployments: &[&str] = if w.role == "coding" {
            &["workspace", "docker"]
        } else if w.browser_image.is_some() {
            &["workspace", "browser"]
        } else {
            &["workspace"]
        };
        for deployment in deployments {
            kubectl(
                cli,
                &[
                    "patch",
                    "deployment",
                    deployment,
                    "-n",
                    &w.namespace,
                    "--type=merge",
                    "-p",
                    // Whatever a dead node left on it is dealt with by this.
                    &json!({
                        "metadata":{"labels":{crate::lost_agents::LOST_LABEL:null}},
                        "spec":{"replicas":0},
                    })
                    .to_string(),
                ],
                None,
            )?;
        }
        Ok(())
    })?;
    wait_for_pods_to_go(cli, &w, "stop")?;
    ensure_operation_current(cli)?;
    let mut store = cli.store()?;
    store.revoke_runtime_lease_for_update(workspace_id, &operation_id)?;
    if w.queue.is_some() {
        lifecycle_stage(cli, "stop", &w.name, "freeing its agent slot", || {
            crate::agent_queue::free_slot(cli, &w)
        })?;
    }
    let (w, ()) = store.step(workspace_id, &operation_id, |connection, w| {
        forget_maintenance(connection, &w.id)?;
        connection.execute(
            "DELETE FROM waiting_prompts WHERE workspace_id=?1 AND refused IS NOT NULL",
            [&w.id],
        )?;
        w.phase = STOPPED.into();
        w.stopped_at = Some(crate::workspaces::now());
        w.stop_scaling = false;
        w.queue = None;
        w.lost_node = None;
        w.last_error = None;
        Ok(())
    })?;
    crate::lifecycle::notify_runtime_maintenance_changed();
    eprintln!("adm lifecycle: stopped {} ({})", w.name, w.id);
    Ok(w)
}

/// A controller update waits for no acknowledgement from a gone Pod.
pub(crate) fn forget_maintenance(connection: &Connection, workspace_id: &str) -> Result<()> {
    connection.execute(
        "DELETE FROM runtime_maintenance_leases WHERE workspace_id=?1",
        [workspace_id],
    )?;
    Ok(())
}

pub(crate) fn wait_for_pods_to_go(cli: &Cli, w: &Workspace, operation: &str) -> Result<()> {
    lifecycle_stage(
        cli,
        operation,
        &w.name,
        "waiting for its Pods to go",
        || match kubectl(
            cli,
            &[
                "wait",
                "--for=delete",
                "pod",
                "-l",
                "app.kubernetes.io/managed-by=adm",
                "-n",
                &w.namespace,
                "--timeout=300s",
            ],
            None,
        ) {
            Err(error) if !format!("{error:#}").contains("no matching resources found") => {
                Err(error)
            }
            _ => Ok(()),
        },
    )
}

pub fn start_persisted(cli: &Cli, workspace_id: &str) -> Result<Workspace> {
    let operation_id = power_operation_id(cli)?;
    let run = START_RUNS.of(workspace_id);
    let _run = locked(&run);
    // Admitted after a stop's scale-down began: it starts once that is done.
    loop {
        cli.check_lifecycle_fence()?;
        ensure_operation_current(cli)?;
        let since = *locked(&POWER_SIGNAL.0);
        let stopping = open_stop(&cli.store()?.connection, workspace_id)?;
        if stopping.is_none_or(|(_, status, _)| status == "failed") {
            break;
        }
        wait_for_power_change(since);
    }
    let (mut w, ()) = cli.store()?.step(workspace_id, &operation_id, |_, w| {
        if w.phase == STOPPED || w.phase == STOPPING {
            w.phase = STARTING.into();
            w.stopped_at.get_or_insert_with(crate::workspaces::now);
            w.stop_scaling = false;
            w.stop_operation_id = None;
            w.idle_stop = false;
        }
        w.last_error = None;
        Ok(())
    })?;
    let is_claude = w.harness.as_deref() == Some(crate::claude_agents::CLAUDE_HARNESS);
    let was_ready = w.phase == "ready";
    if !was_ready {
        crate::lost_agents::back_in_line(cli, &mut w, "start")?;
        if !take_slot(cli, &mut w, &operation_id)? {
            crate::agent_queue::notify_queued();
            return Ok(w);
        }
        apply_running(cli, &w)?;
        wait_for_rollout(cli, &w)?;
    }
    if is_claude && (!was_ready || cli.store()?.waiting_prompts(workspace_id)? > 0) {
        let ready = lifecycle_stage(cli, "start", &w.name, "waiting for Claude Code", || {
            claude_ready(cli, &w)
        });
        if let Err(error) = ready {
            // Its Pod is up: people can open it and look.
            cli.store()?.step(workspace_id, &operation_id, |_, w| {
                w.phase = "ready".into();
                w.stopped_at = None;
                w.lost_node = None;
                Ok(())
            })?;
            let waiting = cli.store()?.waiting_prompts(workspace_id)?;
            return Err(error.context(format!(
                "{} started, but Claude Code is not ready ({waiting} prompts wait for it; adm start {} tries again)",
                w.name, w.name
            )));
        }
    }
    let w = ready_once_no_prompt_waits(cli, w, &operation_id)?;
    if let Some(refusal) = cli.store()?.take_refused_prompt(&operation_id)? {
        return Err(crate::refused_prompt::StartedButRefused(format!(
            "{} is running, but refused the prompt: {refusal}",
            w.name
        ))
        .into());
    }
    Ok(w)
}

fn claude_ready(cli: &Cli, w: &Workspace) -> Result<()> {
    let (status, answer) = call_runner(cli, w, "agent-ready", &json!({}), AGENT_READY_TIMEOUT)?;
    ensure!(
        status == 200,
        "{}{}",
        answer["error"]["message"].as_str().unwrap_or("no reason"),
        older_runner_hint(&status.to_string())
    );
    Ok(())
}

/// The end of a create: a bot that a service made has its first message
/// waiting, and what was sent to it since (ADM-386).
pub(crate) fn ready_after_first_prompts(cli: &Cli, w: &Workspace) -> Result<Workspace> {
    let operation_id = power_operation_id(cli)?;
    if w.harness.as_deref() == Some(crate::claude_agents::CLAUDE_HARNESS)
        && cli.store()?.waiting_prompts(&w.id)? > 0
    {
        lifecycle_stage(cli, "create", &w.name, "waiting for Claude Code", || {
            claude_ready(cli, w)
        })?;
    }
    let w = ready_once_no_prompt_waits(cli, w.clone(), &operation_id)?;
    // `adm status` shows it (ADM-322); the text isn't kept.
    cli.store()?.take_refused_prompt(&operation_id)?;
    Ok(w)
}

/// Marked ready only once no prompt waits, so none sent directly from then on
/// overtakes one that waited.
fn ready_once_no_prompt_waits(cli: &Cli, w: Workspace, operation_id: &str) -> Result<Workspace> {
    loop {
        deliver_waiting_prompts(cli, &w, operation_id)?;
        let (w, done) = cli
            .store()?
            .step(&w.id, operation_id, |connection, w| {
                ensure!(
                    has_running_pod(&w.phase),
                    "workspace {} changed or was deleted before it was ready (phase: {})",
                    w.name,
                    w.phase
                );
                let waiting: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM waiting_prompts WHERE workspace_id=?1 AND refused IS NULL)",
                    [&w.id],
                    |row| row.get(0),
                )?;
                if !waiting {
                    w.phase = "ready".into();
                    w.stopped_at = None;
                    w.lost_node = None;
                }
                Ok(!waiting)
            })?;
        if done {
            return Ok(w);
        }
    }
}

/// Whether a coding agent has its Kueue slot (or needs none). Without one the
/// workspace is `queued` and the admission watcher wakes the start later.
fn take_slot(cli: &Cli, w: &mut Workspace, operation_id: &str) -> Result<bool> {
    if w.queue.is_none() && crate::agent_queue::takes_a_slot(w) {
        let (queue, url) =
            lifecycle_stage(cli, "start", &w.name, "checking the agent queue", || {
                crate::agent_queue::plan(cli, w)
            })?;
        (*w, ()) = cli.store()?.step(&w.id, operation_id, |_, w| {
            w.queue = queue;
            w.ticket_url = url.or(w.ticket_url.take());
            Ok(())
        })?;
        crate::agent_queue::notify_queued();
    }
    if w.queue.is_none() || crate::agent_queue::admitted(cli, w)? {
        return mark(cli, w, operation_id, STARTING).map(|()| true);
    }
    let mut waiting = w.clone();
    waiting.phase = crate::agent_queue::QUEUED.into();
    crate::agent_queue::retried(cli, || apply(cli, &waiting))?;
    let admitted = lifecycle_stage(cli, "start", &w.name, "asking Kueue for a slot", || {
        crate::agent_queue::first_decision(cli, &waiting)
    })?;
    let phase = if admitted {
        STARTING
    } else {
        crate::agent_queue::QUEUED
    };
    mark(cli, w, operation_id, phase).map(|()| admitted)
}

fn mark(cli: &Cli, w: &mut Workspace, operation_id: &str, phase: &str) -> Result<()> {
    (*w, ()) = cli.store()?.step(&w.id, operation_id, |_, w| {
        w.phase = phase.into();
        Ok(())
    })?;
    Ok(())
}

pub(crate) fn apply(cli: &Cli, w: &Workspace) -> Result<()> {
    let update = crate::lifecycle::update_locks().of(&w.id);
    let _update = locked(&update);
    let applying = START_APPLIES.of(&w.id);
    let _applying = locked(&applying);
    ensure_operation_current(cli)?;
    crate::workspaces::apply_workspace_resources(cli, w, None)
}

fn apply_running(cli: &Cli, w: &Workspace) -> Result<()> {
    lifecycle_stage(
        cli,
        "start",
        &w.name,
        "applying workspace resources",
        || apply(cli, w),
    )
}

fn wait_for_rollout(cli: &Cli, w: &Workspace) -> Result<()> {
    lifecycle_stage(cli, "start", &w.name, READINESS_STAGE, || {
        crate::pod_wait::until_ready(
            cli,
            "start",
            w,
            READINESS_STAGE,
            &[
                "rollout",
                "status",
                "deployment/workspace",
                "-n",
                &w.namespace,
            ],
        )
    })
}

/// Sends the prompts that waited, in order. Each is removed once the runner
/// took it, so one cut short is sent again under its request ID, which the
/// runner admits once.
fn deliver_waiting_prompts(cli: &Cli, w: &Workspace, operation_id: &str) -> Result<()> {
    while let Some((seq, body)) = cli.store()?.next_waiting_prompt(&w.id)? {
        ensure_operation_current(cli)?;
        let prompt: Value = serde_json::from_str(&body)?;
        let (status, answer) = call_runner(cli, w, "input", &prompt, PROMPT_TIMEOUT)
            .with_context(|| format!("deliver a waiting prompt to {}", w.name))?;
        let reason = answer["error"]["message"]
            .as_str()
            .unwrap_or("no reason given")
            .to_owned();
        ensure!(
            status < 500,
            "deliver a waiting prompt to {}: {status} {reason}",
            w.name
        );
        cli.store()?.step(&w.id, operation_id, |connection, w| {
            if status < 300 {
                w.refused_prompt = None;
                if let Some(request_id) = prompt["requestId"].as_str() {
                    crate::bot_keys::waiting_message_taken(connection, &w.id, request_id)?;
                }
                connection.execute("DELETE FROM waiting_prompts WHERE seq=?1", [seq])?;
            } else {
                connection.execute(
                    "UPDATE waiting_prompts SET refused=?2 WHERE seq=?1",
                    params![seq, reason],
                )?;
                w.refused_prompt = Some(crate::refused_prompt::RefusedPrompt { id: seq, reason });
            }
            Ok(())
        })?;
        eprintln!(
            "adm lifecycle: waiting prompt {seq} to {} ({}): HTTP {status}",
            w.name, w.id
        );
    }
    Ok(())
}

// --- Listing --------------------------------------------------------------------------------

/// What a stop waits for, and the state of workspaces with no Pod by design.
pub fn show_power_phases(cli: &Cli, workspaces: &mut [Workspace]) -> Result<()> {
    let store = cli.store()?;
    for w in workspaces.iter_mut().filter(|w| w.phase != "deleted") {
        w.waiting_prompts = store.waiting_prompts(&w.id)?;
        match w.phase.as_str() {
            STOPPED => {
                w.runtime_status = Some(json!({
                    "podName":null,"nodeName":null,"podPhase":"Stopped","ready":false,
                    "activity":{"status":STOPPED,"since":w.stopped_at},"selectedModel":null,
                }));
            }
            STOPPING => {
                if let Some(drain) = locked(&DRAINS).get(&w.id)
                    && !drain.waiting_for.is_empty()
                    && let Some(status) = &mut w.runtime_status
                {
                    status["stopWaitsFor"] = json!(drain.waiting_for);
                }
            }
            STARTING => {
                if let Some(status) = &mut w.runtime_status
                    && status["podPhase"] == "Missing"
                {
                    status["podPhase"] = json!("Pending");
                    status["activity"] = json!({"status":STARTING});
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// `adm status` lines about a stop or start.
pub fn status_lines(workspace: &Value) -> Vec<String> {
    let name = workspace["name"].as_str().unwrap_or("NAME");
    let mut lines = Vec::new();
    match workspace["phase"].as_str() {
        Some(STOPPED) => lines.push(format!(
            "Stopped{}: since {}; its work volume is kept. adm start {name}, or any command that needs it, starts it",
            if workspace["idle_stop"] == true {
                " (idle)"
            } else {
                ""
            },
            workspace["stopped_at"]
                .as_u64()
                .map_or("unknown".to_owned(), crate::external_mcp::utc)
        )),
        Some(STOPPING) => {
            let reasons = workspace["runtime_status"]["stopWaitsFor"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            lines.push(if reasons.is_empty() {
                format!("Stopping: takes no new work; adm start {name} cancels a stop that still waits")
            } else {
                format!(
                    "Stopping: waits for {}. adm stop {name} --force ends it now; adm start {name} cancels the stop",
                    reasons.join(" and ")
                )
            });
        }
        Some("ready") => {
            lines.extend(waits_for_line(workspace));
            lines.extend(idle_line(workspace));
        }
        _ => {}
    }
    if let Some(waiting @ 1..) = workspace["waiting_prompts"].as_u64() {
        lines.push(format!(
            "Prompts: {waiting} waiting; delivered in order once it is ready"
        ));
    }
    lines
}

// --- CLI ----------------------------------------------------------------------------------------

fn submit(cli: &Cli, request: &OperationRequest) -> Result<OperationReceipt> {
    let receipt = cli.request_lifecycle(
        "POST",
        "/v1/operations",
        Some(&serde_json::to_value(request)?),
    )?;
    serde_json::from_value(receipt).context("decode lifecycle receipt")
}

/// Follows a stop or start to its end, however long it waits, printing each
/// stage. A forced stop that replaced the followed one is followed instead.
fn follow_operation(
    cli: &Cli,
    action: &str,
    w: &Workspace,
    mut operation_id: String,
) -> Result<Workspace> {
    let record = || -> Result<Workspace> {
        let value = cli.request_lifecycle("GET", &format!("/v1/workspaces/{}", w.id), None)?;
        serde_json::from_value(value).context("decode lifecycle workspace")
    };
    let mut last = String::new();
    let mut say = |line: String| {
        if line != last {
            eprintln!("adm: {action} {}: {line}", w.name);
            last = line;
        }
    };
    loop {
        let receipt: OperationReceipt = serde_json::from_value(cli.request_lifecycle(
            "GET",
            &format!("/v1/operations/{operation_id}"),
            None,
        )?)
        .context("decode lifecycle receipt")?;
        let stage = receipt.stage.as_deref().unwrap_or("pending");
        match receipt.status.as_str() {
            "completed" => return record(),
            "failed" => bail!(
                "{action} {}: {}",
                w.name,
                receipt
                    .last_error
                    .as_deref()
                    .unwrap_or("lifecycle operation failed")
            ),
            "superseded" => {
                let newer = receipt
                    .superseded_by
                    .context("superseded operation names no newer one")?;
                let by = cli.request_lifecycle("GET", &format!("/v1/operations/{newer}"), None)?;
                match by["kind"].as_str() {
                    Some(kind) if kind == action => operation_id = newer,
                    Some("delete") => bail!("{action} {}: it is being destroyed", w.name),
                    Some(kind) => bail!("{action} {}: cancelled by adm {kind}", w.name),
                    None => bail!("{action} {}: superseded by operation {newer}", w.name),
                }
                continue;
            }
            crate::agent_queue::QUEUED => {
                let activity = record()?
                    .runtime_status
                    .map_or(Value::Null, |status| status["activity"].clone());
                say(format!(
                    "{} for a coding-agent slot; it starts by itself when one is free, also if you stop waiting here",
                    crate::agent_queue::describe_place(&activity)
                ));
                thread::sleep(Duration::from_secs(1));
                continue;
            }
            _ if stage.starts_with("waiting for")
                && action == "stop"
                && !stage.contains("Pods") =>
            {
                say(format!(
                    "{stage}; adm stop {} --force ends it now. Ctrl-C leaves the stop pending",
                    w.name
                ));
            }
            _ => say(stage.to_owned()),
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// `adm stop NAME [--force]`.
pub fn run_stop(cli: &Cli, name: &str, force: bool, json: bool) -> Result<()> {
    let w = cli.active_workspace(name)?;
    let receipt = submit(
        cli,
        &OperationRequest::Stop {
            operation_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: w.id.clone(),
            force,
            idle: false,
        },
    )?;
    let stopped = follow_operation(cli, "stop", &w, receipt.operation_id)?;
    if json {
        return crate::print_json(&stopped);
    }
    println!("{} is stopped; adm start {} brings it back", w.name, w.name);
    Ok(())
}

/// `adm start NAME`.
pub fn run_start(cli: &Cli, name: &str, json: bool) -> Result<()> {
    let w = cli.active_workspace(name)?;
    let started = start_and_wait(cli, &w)?;
    if json {
        return crate::print_json(&started);
    }
    println!("{} is {}", started.name, started.phase);
    Ok(())
}

fn start_and_wait(cli: &Cli, w: &Workspace) -> Result<Workspace> {
    eprintln!("starting {}…", w.name);
    let receipt = submit(
        cli,
        &OperationRequest::Start {
            operation_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: w.id.clone(),
            prompt: None,
        },
    )?;
    follow_operation(cli, "start", w, receipt.operation_id)
}

/// For commands that need the Pod: starts a stopped workspace and waits.
pub fn awake(cli: &Cli, w: Workspace) -> Result<Workspace> {
    if needs_start(&w) {
        start_and_wait(cli, &w)
    } else {
        Ok(w)
    }
}
