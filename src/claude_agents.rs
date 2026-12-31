//! Claude Code agents (TASK-141): a coding workspace whose `harness` is
//! `claude` runs Claude Code in tmux instead of taking Pi turns.
//!
//! A bot's createAgent picks the harness and, for Claude, the task `prompt`.
//! Admission refuses a Claude agent while the installation has no working
//! `adm login claude`, before anything is created. Once the workspace is ready
//! (and its checkout prepared) the lifecycle runs `adm-claude start --task` in
//! the Pod with the task on stdin, prefixed with how to report back to the
//! managing bot. The task is never written to the Pod's config, so it reaches
//! Claude once; after a Pod restart `adm-claude boot` resumes the conversation
//! (image/adm-claude). The runner drives the session from then on
//! (packages/runner/src/claude-agent.ts).

use crate::Cli;
use crate::workspaces::Workspace;
use anyhow::{Result, bail, ensure};

pub const CLAUDE_HARNESS: &str = "claude";
/// Antigravity CLI over ACP (ADM-393): a coding workspace whose `harness` is
/// `agy` runs `agy acp` in the runner instead of Pi.
pub const AGY_HARNESS: &str = "agy";
/// A coding workspace with no agent, just a shell (TASK-268): the runner holds
/// the lease and opens no Pi, and nothing agent-related starts.
pub const NO_AGENT_HARNESS: &str = "none";
const MAX_CLAUDE_TASK_CHARS: usize = 100_000;

/// Validates a create's harness and task, and returns the harness to store:
/// `None` for Pi, `Some("claude")` for Claude Code, `Some("agy")` for agy,
/// `Some("none")` for no agent. One harness per workspace (TASK-255). A Claude
/// create may come without a task when a person attaches to it; an agy create
/// without a task starts idle. A bot's createAgent requires a task for both
/// (`require_initial_task`).
pub(crate) fn admit_harness(
    harness: Option<String>,
    prompt: &Option<String>,
) -> Result<Option<String>> {
    match harness.as_deref() {
        None | Some("pi") => {
            ensure!(
                prompt.is_none(),
                "prompt is the initial task of a Claude Code agent (harness claude); Pi agents take theirs with promptAgent"
            );
            Ok(None)
        }
        Some(kind @ (CLAUDE_HARNESS | AGY_HARNESS)) => {
            ensure!(
                prompt
                    .as_deref()
                    .is_none_or(|prompt| !prompt.trim().is_empty()
                        && prompt.chars().count() <= MAX_CLAUDE_TASK_CHARS),
                "{}",
                missing_task(kind)
            );
            Ok(Some(kind.to_owned()))
        }
        Some(NO_AGENT_HARNESS) => {
            ensure!(
                prompt.is_none(),
                "harness none runs no agent, so it takes no --prompt"
            );
            Ok(harness)
        }
        Some(other) => bail!("harness must be pi, claude, agy or none, not {other}"),
    }
}

pub(crate) fn missing_task(harness: &str) -> String {
    match harness {
        AGY_HARNESS => format!(
            "an agy agent (harness agy) needs its task as prompt (1-{MAX_CLAUDE_TASK_CHARS} characters)"
        ),
        _ => format!(
            "a Claude Code agent (harness claude) needs its task as prompt (1-{MAX_CLAUDE_TASK_CHARS} characters)"
        ),
    }
}

pub(crate) fn missing_claude_task() -> String {
    missing_task(CLAUDE_HARNESS)
}

/// Refuses harness/option combinations that are not allowed:
/// - for `none`: a model, connectors, a manager bot, and the bot role itself (TASK-268);
/// - for `agy`: the bot role (bots cannot run on agy yet, ADM-393).
///
/// `defaulted` says the harness came from the installation's default-harness.
pub(crate) fn require_no_agent_options(
    spec: &crate::lifecycle::CreateIntent,
    defaulted: bool,
) -> Result<()> {
    match spec.harness.as_deref() {
        Some(NO_AGENT_HARNESS) => crate::templates::explain(
            spec.template.as_deref(),
            refuse_agent_options(spec, defaulted),
        ),
        Some(AGY_HARNESS) if spec.role != "coding" => {
            crate::templates::explain(spec.template.as_deref(), refuse_agy_bot(defaulted))
        }
        _ => Ok(()),
    }
}

fn refuse_agy_bot(defaulted: bool) -> Result<()> {
    if defaulted {
        bail!(
            "the installation's default-harness is agy, and bots cannot run on agy yet: pass --harness pi or claude"
        );
    }
    bail!(
        "harness agy is only for coding workspaces; bots cannot run on agy yet: pass --harness pi or claude"
    );
}

fn refuse_agent_options(spec: &crate::lifecycle::CreateIntent, defaulted: bool) -> Result<()> {
    if spec.role != "coding" {
        if defaulted {
            bail!(
                "the installation's default-harness is none, which runs no agent, and a bot is an agent: pass --harness pi or claude"
            );
        }
        bail!(
            "harness none is only for coding workspaces; a bot is an agent: pass --harness pi or claude"
        );
    }
    for (given, option) in [
        (spec.model.is_some(), "--model"),
        (spec.connectors.is_some(), "--mcp"),
        (spec.with_connectors.is_some(), "--with-mcp"),
        (spec.manager.is_some(), "--manager"),
        (spec.prompt.is_some(), "--prompt"),
        (!spec.hidden_tools.is_empty(), "--hide-tool"),
    ] {
        ensure!(
            !given,
            "harness none runs no agent, so it takes no {option}"
        );
    }
    Ok(())
}

/// A bot's createAgent makes agents, never a workspace with no agent
/// (TASK-268), whether it names harness none or the installation's
/// default-harness is none.
pub(crate) fn refuse_no_agent_from_bot(
    spec: &crate::lifecycle::CreateIntent,
    defaulted: bool,
) -> Result<()> {
    if spec.harness.as_deref() != Some(NO_AGENT_HARNESS) {
        return Ok(());
    }
    if defaulted {
        bail!(
            "the installation's default-harness is none, which runs no agent; createAgent makes agents: pass harness pi, claude or agy"
        );
    }
    bail!(
        "createAgent makes agents, and harness none runs no agent: pass harness pi, claude or agy"
    );
}

/// A bot's createAgent has nobody to type to the agent, so a Claude or agy
/// agent must start on its task.
pub(crate) fn require_initial_task(spec: &crate::lifecycle::CreateIntent) -> Result<()> {
    if let Some(harness @ (CLAUDE_HARNESS | AGY_HARNESS)) = spec.harness.as_deref() {
        ensure!(spec.prompt.is_some(), "{}", missing_task(harness));
    }
    Ok(())
}

/// The installation's provider logins as provider auth reports them.
fn provider_logins() -> Result<Vec<serde_json::Value>> {
    let (status, providers) = crate::provider_auth_routes::proxy_provider_auth(
        &reqwest::Method::GET,
        "/v1/provider-auth/providers",
        b"",
    )?;
    ensure!(
        status == 200,
        "cannot read the installation's provider logins (provider auth answered {status}): {providers}"
    );
    Ok(providers.as_array().cloned().unwrap_or_default())
}

/// Refuses a Claude Code or agy agent while the installation's login for that
/// harness is missing, unknown, or expired, so the create fails before any Pod
/// exists.
pub(crate) fn require_harness_login(harness: Option<&str>) -> Result<()> {
    let Some(provider @ (CLAUDE_HARNESS | AGY_HARNESS)) = harness else {
        return Ok(());
    };
    let providers = provider_logins()?;
    let login = providers.iter().find(|p| p["provider"] == provider);
    match login.and_then(|entry| entry["status"].as_str()) {
        Some("authenticated") => Ok(()),
        Some("login_expired") => {
            let cause = login
                .and_then(|entry| entry["cause"].as_str())
                .unwrap_or("refresh refused");
            match provider {
                CLAUDE_HARNESS => bail!(
                    "the installation's Claude Code login expired ({cause}): run adm login claude"
                ),
                _ => bail!("the installation's agy login expired ({cause}): run adm login agy"),
            }
        }
        _ => match provider {
            CLAUDE_HARNESS => {
                bail!("Claude Code is not logged in to this installation: run adm login claude")
            }
            _ => bail!("agy is not signed in to this installation: run adm login agy"),
        },
    }
}

/// The local test provider, which needs no login.
const FAUX_PROVIDER: &str = "faux";

/// Refuses a Pi workspace whose model's provider is not logged in (TASK-242),
/// so the create fails at admission instead of at the first prompt. A Claude
/// Code or agy agent's model goes through its harness login, which
/// `require_harness_login` covers; a workspace with its own `--credential-env`
/// brings credentials ADM cannot check.
pub(crate) fn require_model_login(spec: &crate::lifecycle::CreateIntent) -> Result<()> {
    // A malformed model is refused by admission's own validation, without
    // asking provider auth.
    let Some(provider) = spec
        .model
        .as_ref()
        .and_then(serde_json::Value::as_object)
        .filter(|model| model.len() == 2 && model.contains_key("id"))
        .and_then(|model| model.get("provider")?.as_str())
        .filter(|provider| !provider.is_empty())
    else {
        return Ok(());
    };
    if matches!(spec.harness.as_deref(), Some(CLAUDE_HARNESS | AGY_HARNESS))
        || !spec.credential_env.is_empty()
    {
        return Ok(());
    }
    require_provider_login(provider)
}

/// Refuses a Pi model whose provider is not logged in; the faux test
/// provider needs no login. Also checked when `default-model-pi` is set.
pub(crate) fn require_provider_login(provider: &str) -> Result<()> {
    if provider == FAUX_PROVIDER {
        return Ok(());
    }
    let providers = provider_logins()?;
    let Some(login) = providers.iter().find(|p| p["provider"] == provider) else {
        bail!(
            "provider {provider} is not known to this installation; pick a model from a logged-in provider (adm doctor lists them)"
        );
    };
    match login["status"].as_str() {
        Some("authenticated") => Ok(()),
        Some("login_expired") => bail!(
            "provider {provider}'s login expired ({}); run adm login {provider}, or pick a model from a logged-in provider",
            login["cause"].as_str().unwrap_or("refresh refused")
        ),
        _ => bail!(
            "provider {provider} is not logged in; run adm login {provider}, or pick a model from a logged-in provider"
        ),
    }
}

/// The first prompt an external-harness coding agent (Claude Code or agy) gets:
/// how to report back to its managing bot (naming `message_manager_tool`), then
/// the task.
pub(crate) fn initial_prompt(workspace: &Workspace, message_manager_tool: &str) -> Option<String> {
    let task = workspace.prompt.as_deref()?;
    Some(match &workspace.manager {
        Some(manager) => format!(
            "You are a coding agent started by the ADM bot that manages you (bot workspace {manager}). \
The bot does not watch this conversation: when you finish the task, get blocked, or need a decision, \
tell it with the {message_manager_tool} tool, in a short message with the result (a PR link, say), \
the blocker or the question.\n\nYour task:\n\n{task}"
        ),
        None => task.to_owned(),
    })
}

/// Deterministic `/input` request ID for an agy workspace's initial task, so
/// that a retried create never sends the first task twice.
pub(crate) fn agy_initial_task_request_id(workspace_id: &str) -> String {
    format!("initial-task:{workspace_id}")
}

/// Starts Claude Code in a ready Claude workspace (coding agent or bot), with
/// its task on stdin when it has one. `adm-claude start` keeps the task on the
/// volume only until Claude has a conversation, and is a no-op while Claude
/// already runs, so a retried create never sends the task twice. Without a
/// task Claude starts idle, for the person who attaches.
pub(crate) fn start_claude_agent(cli: &Cli, workspace: &Workspace) -> Result<()> {
    if workspace.harness.as_deref() != Some(CLAUDE_HARNESS) {
        return Ok(());
    }
    let task = initial_prompt(workspace, "mcp__manager__messageManager");
    let mut arguments = vec![
        "exec",
        "-i",
        "-n",
        &workspace.namespace,
        "deployment/workspace",
        "-c",
        crate::workspaces::workspace_container_name(&workspace.role),
        "--",
        "adm-claude",
        "start",
    ];
    if task.is_some() {
        arguments.push("--task");
    }
    crate::workspaces::kubectl(
        cli,
        &arguments,
        Some(task.as_deref().unwrap_or("").as_bytes()),
    )
    .map(|_| ())
}

/// `AgySession.start()` itself waits up to 60 s (`ADM_AGY_START_DEADLINE_MS`),
/// so give the first `/input` 90 s (like `AGENT_READY_TIMEOUT` for Claude Code)
/// to avoid marking a slow create failed while agy is still starting.
const AGY_INITIAL_TASK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

/// Sends an agy coding workspace's first task to the runner's `/input` route
/// with a request ID derived from the workspace's immutable ID, so that a
/// retried create never sends it twice. Without a task, nothing is sent and
/// the agent starts idle.
pub(crate) fn start_agy_agent(cli: &Cli, workspace: &Workspace) -> Result<()> {
    if workspace.harness.as_deref() != Some(AGY_HARNESS) {
        return Ok(());
    }
    let Some(message) = initial_prompt(workspace, "messageManager") else {
        return Ok(());
    };
    let request_id = agy_initial_task_request_id(&workspace.id);
    let (status, answer) = crate::workspace_power::call_runner(
        cli,
        workspace,
        "input",
        &serde_json::json!({
            "message": message,
            "requestId": request_id,
        }),
        AGY_INITIAL_TASK_TIMEOUT,
    )?;
    ensure!(
        (200..300).contains(&status),
        "send initial task to agy in {}: HTTP {status} {}",
        workspace.name,
        answer["error"]["message"].as_str().unwrap_or("no reason")
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admit_harness_accepts_agy_with_optional_prompt() {
        assert_eq!(
            admit_harness(Some("agy".into()), &None).unwrap(),
            Some("agy".into())
        );
        assert_eq!(
            admit_harness(Some("agy".into()), &Some("Ship ADM-393".into())).unwrap(),
            Some("agy".into())
        );
        let empty = admit_harness(Some("agy".into()), &Some("   ".into())).unwrap_err();
        assert!(empty.to_string().contains("agy"), "{empty}");
        let unknown = admit_harness(Some("codex".into()), &None).unwrap_err();
        assert!(
            unknown.to_string().contains("pi, claude, agy or none"),
            "{unknown}"
        );
    }

    #[test]
    fn initial_prompt_uses_the_harness_message_manager_tool_name() {
        let mut workspace: Workspace = serde_json::from_value(serde_json::json!({
            "id": "ws-123",
            "name": "agent",
            "role": "coding",
            "phase": "ready",
            "namespace": "adm-ws-123",
            "image": "img",
            "storage_class": "sc",
            "storage_size": "8Gi",
            "cpu": "2",
            "memory": "4Gi",
            "agent_enabled": true,
            "allow_node_local_storage": false,
            "repositories": false,
            "cwd": "/workspace",
            "created_at": 1,
            "harness": "agy",
            "manager": "bot-999",
            "prompt": "Fix the bug."
        }))
        .unwrap();
        let claude = initial_prompt(&workspace, "mcp__manager__messageManager").unwrap();
        assert!(claude.contains("bot workspace bot-999"), "{claude}");
        assert!(claude.contains("mcp__manager__messageManager"), "{claude}");
        assert!(claude.ends_with("Fix the bug."), "{claude}");

        let agy = initial_prompt(&workspace, "messageManager").unwrap();
        assert!(agy.contains("bot workspace bot-999"), "{agy}");
        assert!(agy.contains("the messageManager tool"), "{agy}");
        assert!(!agy.contains("mcp__manager__messageManager"), "{agy}");
        assert!(agy.ends_with("Fix the bug."), "{agy}");

        workspace.manager = None;
        assert_eq!(
            initial_prompt(&workspace, "messageManager").as_deref(),
            Some("Fix the bug.")
        );
        workspace.prompt = None;
        assert_eq!(initial_prompt(&workspace, "messageManager"), None);
        assert_eq!(agy_initial_task_request_id("ws-123"), "initial-task:ws-123");
    }

    #[test]
    fn bots_cannot_run_on_agy() {
        let explicit = refuse_agy_bot(false).unwrap_err();
        assert!(explicit.to_string().contains("agy") && explicit.to_string().contains("bot"));
        let defaulted = refuse_agy_bot(true).unwrap_err();
        assert!(defaulted.to_string().contains("default-harness is agy"));
    }
}
