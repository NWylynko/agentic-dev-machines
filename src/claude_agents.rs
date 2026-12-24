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
/// A coding workspace with no agent, just a shell (TASK-268): the runner holds
/// the lease and opens no Pi, and nothing agent-related starts.
pub const NO_AGENT_HARNESS: &str = "none";
const MAX_CLAUDE_TASK_CHARS: usize = 100_000;

/// Validates a create's harness and task, and returns the harness to store:
/// `None` for Pi, `Some("claude")` for Claude Code. One harness per workspace
/// (TASK-255): a coding agent or a bot runs either Pi or Claude Code. A
/// Claude create may come without a task when a person attaches to it; the
/// callers that nobody types to require one (`require_claude_task`, and the
/// CLI without a terminal).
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
        Some(CLAUDE_HARNESS) => {
            ensure!(
                prompt
                    .as_deref()
                    .is_none_or(|prompt| !prompt.trim().is_empty()
                        && prompt.chars().count() <= MAX_CLAUDE_TASK_CHARS),
                "{}",
                missing_claude_task()
            );
            Ok(harness.filter(|harness| harness == CLAUDE_HARNESS))
        }
        Some(NO_AGENT_HARNESS) => {
            ensure!(
                prompt.is_none(),
                "harness none runs no agent, so it takes no --prompt"
            );
            Ok(harness)
        }
        Some(other) => bail!("harness must be pi, claude or none, not {other}"),
    }
}

pub(crate) fn missing_claude_task() -> String {
    format!(
        "a Claude Code agent (harness claude) needs its task as prompt (1-{MAX_CLAUDE_TASK_CHARS} characters)"
    )
}

/// Refuses what only an agent uses on a workspace with no agent (TASK-268):
/// a model, connectors, a manager bot, and the bot role itself. `defaulted`
/// says the harness came from the installation's default-harness.
pub(crate) fn require_no_agent_options(
    spec: &crate::lifecycle::CreateIntent,
    defaulted: bool,
) -> Result<()> {
    if spec.harness.as_deref() != Some(NO_AGENT_HARNESS) {
        return Ok(());
    }
    crate::templates::explain(
        spec.template.as_deref(),
        refuse_agent_options(spec, defaulted),
    )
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
            "the installation's default-harness is none, which runs no agent; createAgent makes agents: pass harness pi or claude"
        );
    }
    bail!("createAgent makes agents, and harness none runs no agent: pass harness pi or claude");
}

/// A bot's createAgent has nobody to type to the agent, so a Claude agent
/// must start on its task.
pub(crate) fn require_claude_task(spec: &crate::lifecycle::CreateIntent) -> Result<()> {
    let harness = spec.harness.as_deref();
    ensure!(
        harness != Some(CLAUDE_HARNESS) || spec.prompt.is_some(),
        "{}",
        missing_claude_task()
    );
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

/// Refuses a Claude Code agent while the installation's `adm login claude`
/// is missing or expired, so the create fails before any Pod exists.
pub(crate) fn require_claude_login(harness: Option<&str>) -> Result<()> {
    if harness != Some(CLAUDE_HARNESS) {
        return Ok(());
    }
    let providers = provider_logins()?;
    let claude = providers.iter().find(|p| p["provider"] == CLAUDE_HARNESS);
    match claude.and_then(|claude| claude["status"].as_str()) {
        Some("authenticated") => Ok(()),
        Some("login_expired") => bail!(
            "the installation's Claude Code login expired ({}): run adm login claude",
            claude
                .and_then(|c| c["cause"].as_str())
                .unwrap_or("refresh refused")
        ),
        _ => bail!("Claude Code is not logged in to this installation: run adm login claude"),
    }
}

/// The local test provider, which needs no login.
const FAUX_PROVIDER: &str = "faux";

/// Refuses a Pi workspace whose model's provider is not logged in (TASK-242),
/// so the create fails at admission instead of at the first prompt. A Claude
/// Code agent's model goes to Claude, which `require_claude_login` covers;
/// a workspace with its own `--credential-env` brings credentials ADM cannot
/// check.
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
    if spec.harness.as_deref() == Some(CLAUDE_HARNESS) || !spec.credential_env.is_empty() {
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

/// The first prompt Claude gets: how to report back, then the bot's task.
pub(crate) fn initial_claude_prompt(workspace: &Workspace) -> Option<String> {
    let task = workspace.prompt.as_deref()?;
    Some(match &workspace.manager {
        Some(manager) => format!(
            "You are a coding agent started by the ADM bot that manages you (bot workspace {manager}). \
The bot does not watch this conversation: when you finish the task, get blocked, or need a decision, \
tell it with the mcp__manager__messageManager tool, in a short message with the result (a PR link, say), \
the blocker or the question.\n\nYour task:\n\n{task}"
        ),
        None => task.to_owned(),
    })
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
    let task = initial_claude_prompt(workspace);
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
