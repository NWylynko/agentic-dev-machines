use crate::Cli;
use crate::lease::LifecycleOwnershipLost;
use anyhow::{Context, Result, bail, ensure};
use clap::Args;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    process::{Child, Output, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub const MANAGED_BY: &str = "adm";

/// The stage of a create, update or start that waits for the workspace's Pod.
pub(crate) const READINESS_STAGE: &str = "waiting for deployment readiness";

pub(crate) fn lifecycle_stage<T>(
    cli: &Cli,
    operation: &str,
    name: &str,
    stage: &str,
    action: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if let Some(operation_id) = &cli.lifecycle_operation_id {
        cli.store()?
            .record_lifecycle_stage(operation_id, stage, "started", None)?;
    }
    eprintln!("adm: {operation} {name}: {stage} started");
    let started = Instant::now();
    let result = action();
    let outcome = if result.is_ok() {
        "completed"
    } else {
        "failed"
    };
    eprintln!(
        "adm: {operation} {name}: {stage} {outcome} in {:.3}s",
        started.elapsed().as_secs_f64()
    );
    if let Some(operation_id) = &cli.lifecycle_operation_id {
        cli.store()?.record_lifecycle_stage(
            operation_id,
            stage,
            outcome,
            Some(started.elapsed().as_secs_f64()),
        )?;
    }
    result
}

fn lifecycle_complete(operation: &str, name: &str, outcome: &str, started: Instant) {
    eprintln!(
        "adm: {operation} {name}: {outcome} in {:.3}s",
        started.elapsed().as_secs_f64()
    );
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

/// What `WorkspaceStore::adopt_agent` did (TASK-161).
pub enum AgentAdoption {
    Adopted(Box<Workspace>),
    Refused {
        status: u16,
        code: &'static str,
        message: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub role: String,
    pub namespace: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creation_operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletion_operation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_status: Option<Value>,
    pub image: String,
    #[serde(default = "default_workspace_image")]
    pub workspace_image: String,
    #[serde(default = "default_repositories_image")]
    pub repositories_image: String,
    pub storage_class: String,
    pub storage_size: String,
    pub cpu: String,
    pub memory: String,
    pub agent_enabled: bool,
    #[serde(default)]
    pub allow_node_local_storage: bool,
    pub repositories: bool,
    /// The shared repository bases volume this workspace mounts read-only
    /// (TASK-113). Set by the lifecycle when it creates a coding workspace
    /// with the repositories sidecar. Older workspaces have none, nor do those
    /// created without Longhorn, which keep their own copy of a repository.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository_bases: Option<RepositoryBasesVolume>,
    #[serde(default)]
    pub repository: Option<String>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default = "default_workspace_cwd")]
    pub cwd: String,
    pub model: Option<Value>,
    /// IANA timezone for the agent container's TZ; none means UTC.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timezone: Option<String>,
    #[serde(default)]
    pub credential_env: Vec<CredentialEnvRef>,
    pub herdr_space: Option<String>,
    /// The bot workspace (immutable ID) this coding workspace reports to with
    /// `messageManager` (TASK-140); set by the bot's createAgent or
    /// `adm create --manager BOT`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager: Option<String>,
    /// Deleted manager bots this agent had before a bot adopted it (TASK-161,
    /// `adopt_agent`), oldest first. The agent's Pod may still name one of
    /// them in its messageManager path; the lifecycle delivers to `manager`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_managers: Vec<String>,
    /// The bot (immutable ID) whose createAgent made this workspace, from its
    /// Pod's identity at admission (ADM-264). Never from a request, and nothing
    /// changes it: unlike `manager`, neither `adopt_agent` nor `--manager`. None
    /// for a person's workspace and for one from before it was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by_bot: Option<String>,
    /// `claude` when Claude Code works here instead of Pi; none is Pi
    /// (TASK-141, `src/claude_agents.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// A Claude Code agent's initial task, sent to Claude once at create.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// A Claude Code agent's effort level, passed as `claude --effort` on
    /// every start (TASK-312, `src/models.rs`); none for other harnesses.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The installation MCP connectors this workspace gets (`adm create
    /// --mcp`, TASK-230): the lifecycle serves its Pod only these on the
    /// runtime connector routes. Fixed at create: without --mcp, the ones that
    /// were default then (ADM-218). Empty is none; no list, on a workspace
    /// from before ADM-218, is every connector.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connectors: Option<Vec<String>>,
    /// A connector that only this bot has, beside no installation one: it was
    /// made with a bot maker's key (ADM-386, `src/bot_maker.rs`). Its token is
    /// never here, since records are shown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_connector: Option<crate::bot_maker::OwnConnector>,
    /// The template it was created from, by its name then (ADM-84).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub template: Option<String>,
    /// MCP tools its agent is never offered, as CONNECTOR:TOOL, from that
    /// template at create.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hidden_tools: Vec<String>,
    /// The Tracker ticket a coding agent works on (`--ticket ADM-184`): its
    /// project and priority place the agent in Kueue's line (ADM-184).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// That ticket's page, as Tracker gave it when its priority was read; what
    /// `adm list` links the key to (ADM-265).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket_url: Option<String>,
    /// `adm create --skip-queue` (ADM-197): never waits in the agent queue.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skip_queue: bool,
    /// `adm create --no-control` (ADM-378): a bot that can't use coding agents or
    /// message other bots. Set at create and changed by nothing; the lifecycle
    /// decides by it for each request of the bot's Pod (`src/no_control.rs`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_control: bool,
    /// `adm create --role bot --browser` (ADM-404): the release's `adm-code`
    /// image of this bot's separate browser Pod, filled in by the lifecycle
    /// from `ADM_CODE_IMAGE` and never taken from a caller. None means no browser.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_image: Option<String>,
    /// What the agent asked Kueue for, when the cluster queues coding agents
    /// (`src/agent_queue.rs`); none when it started straight away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue: Option<crate::agent_queue::QueueTicket>,
    /// The node it was on when that died, until it is ready again (ADM-250).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lost_node: Option<crate::lost_agents::LostNode>,
    /// Since when it has been stopped; kept until a start has it ready again
    /// (ADM-68, `src/workspace_power.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped_at: Option<u64>,
    /// The stop under way, or the last one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_operation_id: Option<String>,
    /// The stop has begun to scale it down: too late to cancel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stop_scaling: bool,
    /// The stop under way, or the last one, was the lifecycle's own, because
    /// the agent was idle (ADM-198).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub idle_stop: bool,
    /// Prompts waiting for it to start; filled in when it is listed.
    #[serde(default, skip_serializing_if = "crate::workspace_power::is_zero")]
    pub waiting_prompts: u64,
    pub created_at: u64,
    pub last_error: Option<String>,
    /// The last prompt a start brought, if the agent refused it and has taken
    /// none since (ADM-322).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refused_prompt: Option<crate::refused_prompt::RefusedPrompt>,
}

/// GitHub's and Anthropic's base URLs. Set only in the CI cluster, from the
/// optional ConfigMap adm-outside-services (deploy/lifecycle/control-plane.yaml).
const OUTSIDE_SERVICE_ENDPOINTS: [&str; 2] = ["ADM_GITHUB_API_URL", "ANTHROPIC_BASE_URL"];

/// The CSI volume behind the lifecycle's `adm-repository-bases` claim.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct RepositoryBasesVolume {
    pub driver: String,
    pub volume_handle: String,
}

/// PersistentVolumes are cluster-scoped, so each workspace gets its own,
/// named after its namespace.
pub fn repository_bases_volume_name(w: &Workspace) -> String {
    format!("{}-repository-bases", w.namespace)
}

/// Looks up the CSI volume of the lifecycle's shared bases claim. `None` when
/// workspaces can't share it (ADM-295): without Longhorn, or when the claim
/// was made before Longhorn was added. Each then clones its own copy.
/// Otherwise a coding workspace with the sidecar cannot start without it.
fn resolve_repository_bases(cli: &Cli) -> Result<Option<RepositoryBasesVolume>> {
    if crate::longhorn_storage::runs_without_longhorn(cli) {
        return Ok(None);
    }
    let namespace =
        std::env::var("ADM_LIFECYCLE_NAMESPACE").unwrap_or_else(|_| "adm-system".to_owned());
    let claim: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "pvc",
            "adm-repository-bases",
            "-n",
            &namespace,
            "-o",
            "json",
        ],
        None,
    )?)?;
    if claim["spec"]["accessModes"]
        .as_array()
        .is_some_and(|modes| !modes.contains(&json!("ReadWriteMany")))
    {
        return Ok(None);
    }
    let volume = claim["spec"]["volumeName"].as_str().filter(|_| claim["status"]["phase"] == "Bound").with_context(|| format!("the shared repository bases volume (PersistentVolumeClaim adm-repository-bases in {namespace}) is not bound; it needs a ReadWriteMany StorageClass, see deploy/storage.md"))?;
    let volume: Value =
        serde_json::from_slice(&kubectl(cli, &["get", "pv", volume, "-o", "json"], None)?)?;
    let driver = volume["spec"]["csi"]["driver"]
        .as_str()
        .context("the repository bases volume is not a CSI volume")?;
    if driver != crate::longhorn_storage::LONGHORN_PROVISIONER {
        return Ok(None);
    }
    Ok(Some(RepositoryBasesVolume {
        driver: driver.to_owned(),
        volume_handle: volume["spec"]["csi"]["volumeHandle"]
            .as_str()
            .context("the repository bases volume has no CSI volume handle")?
            .to_owned(),
    }))
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CredentialEnvRef {
    pub name: String,
    pub secret_name: String,
    pub key: String,
}

#[derive(Args)]
pub struct CreateOptions {
    /// Left out, adm create makes one up, such as auto-happy-cookie, or offers it in a terminal.
    #[arg(default_value = "", hide_default_value = true)]
    pub name: String,
    /// Create options the command line gave, by argument ID: interactive
    /// `adm create` asks only for the rest (TASK-255).
    #[arg(skip)]
    pub given: Vec<String>,
    /// Options --template sets and the command line doesn't, by argument ID.
    #[arg(skip)]
    pub from_template: Vec<String>,
    /// Start from this template (adm template list): it sets every option it has that isn't given here.
    #[arg(long, value_name = "NAME")]
    pub template: Option<String>,
    /// Return the created workspace without opening an attached terminal.
    #[arg(long, conflicts_with_all = ["herdr", "herdr_space"])]
    pub no_attach: bool,
    /// Print the workspace record as JSON, without opening an attached terminal (adm manifest always prints JSON).
    #[arg(long, conflicts_with_all = ["herdr", "herdr_space"])]
    pub json: bool,
    /// Open a new stock Herdr space and run `adm attach` in its initial pane.
    #[arg(long, conflicts_with_all = ["no_attach", "herdr_space"])]
    pub herdr: bool,
    /// Removed (TASK-255): Claude next to Pi. Refused with the replacement.
    #[arg(long, hide = true)]
    pub claude: bool,
    /// Stable lifecycle operation UUID used to replay this create request.
    #[arg(long)]
    pub operation_id: Option<String>,
    /// Runtime role; both coding and bot agents run in private workspace Pods.
    #[arg(long,default_value="coding",value_parser=["coding","bot"])]
    pub role: String,
    /// Workspace image; otherwise use the configured or matching release image.
    #[arg(
        long,
        default_value = "ghcr.io/nwylynko/agentic-dev-machines:latest",
        hide_default_value = true
    )]
    pub image: String,
    #[arg(skip = default_workspace_image())]
    pub workspace_image: String,
    #[arg(skip = default_repositories_image())]
    pub repositories_image: String,
    #[arg(skip = default_code_image())]
    pub browser_image: String,
    /// StorageClass; otherwise use the configured default or adm-replicated.
    #[arg(long, default_value = "adm-replicated", hide_default_value = true)]
    pub storage_class: String,
    /// Size of the replicated work volume (home, agent history, /repos edits). Thin: blank costs
    /// nothing; Docker, caches and node_modules live on the scratch disk (TASK-87).
    #[arg(long, default_value = "8Gi")]
    pub storage_size: String,
    /// CPU limit [default: 2 for a coding workspace, 500m for a bot]
    #[arg(long)]
    pub cpu: Option<String>,
    /// Memory limit [default: 4Gi for a coding workspace, 1Gi for a bot]
    #[arg(long)]
    pub memory: Option<String>,
    /// Leave /repos an ordinary directory instead of showing the registered repositories.
    #[arg(long)]
    pub no_repositories: bool,
    /// Clone one public GitHub repository into this workspace.
    #[arg(long)]
    pub repo: Option<String>,
    /// Create OWNER/REPO on GitHub as an empty private repository with the
    /// cluster GitHub login, then open the workspace in it like --repo.
    #[arg(long, value_name = "OWNER/REPO", conflicts_with_all = ["repo", "branch", "base", "no_repositories"])]
    pub new_repo: Option<String>,
    /// Check out an existing remote branch or create it from the remote default.
    #[arg(long, requires = "repo")]
    pub branch: Option<String>,
    /// Starting Git ref for a new branch; defaults to the remote default branch.
    #[arg(long, requires_all = ["repo", "branch"])]
    pub base: Option<String>,
    /// The agent's model, one its harness can run; otherwise the installation's default-model-pi, default-model-claude or default-model-agy (adm settings).
    #[arg(long)]
    pub model: Option<String>,
    /// IANA timezone for the workspace clock; otherwise the installation's default-timezone (adm settings), else UTC.
    #[arg(long)]
    pub timezone: Option<String>,
    /// Inject one key from a Secret created in this workspace's namespace: ENV=SECRET:KEY.
    #[arg(long = "credential-env", value_name = "ENV=SECRET:KEY")]
    pub credential_env: Vec<String>,
    #[arg(long)]
    pub allow_node_local_storage: bool,
    #[arg(long, conflicts_with = "herdr")]
    pub herdr_space: Option<String>,
    /// Bot (name or ID) this coding agent reports to; gives the agent the messageManager tool.
    #[arg(long, value_name = "BOT")]
    pub manager: Option<String>,
    /// Give the workspace only these installation MCP connectors; omitted gives it the default ones (see `adm mcp list`).
    #[arg(long, value_name = "NAME[,NAME...]", value_delimiter = ',')]
    pub mcp: Option<Vec<String>>,
    /// Give the workspace these MCP connectors on top of the default ones, for opt-in ones.
    #[arg(
        long,
        value_name = "NAME[,NAME...]",
        value_delimiter = ',',
        conflicts_with = "mcp"
    )]
    pub with_mcp: Option<Vec<String>>,
    /// Which agent works here: pi, claude for Claude Code (needs adm login claude; --prompt
    /// unless you attach), agy for Antigravity CLI over ACP (coding workspaces only; needs
    /// adm login agy), or none for a coding workspace with no agent, just a shell. Default:
    /// the installation's default-harness (adm settings).
    #[arg(long, value_parser = ["pi", "claude", "agy", "none"], conflicts_with = "herdr")]
    pub harness: Option<String>,
    /// The first task of a Claude Code or agy coding agent (named or from default-harness).
    #[arg(long, value_name = "TEXT")]
    pub prompt: Option<String>,
    /// The Tracker ticket this coding agent works on (e.g. ADM-184). When the cluster
    /// queues coding agents through Kueue, an agent with a ticket or a manager bot waits in
    /// line for a slot, placed by the ticket's project and priority; any other workspace
    /// starts straight away.
    #[arg(long, value_name = "KEY")]
    pub ticket: Option<String>,
    /// Bot only: it can't see, start, prompt, stop or destroy coding agents, or message other
    /// bots, whatever it runs in its shell. Other bots can still message it. For a bot that
    /// reads what strangers write. It can't be changed after create.
    #[arg(long)]
    pub no_control: bool,
    /// Bot only: give it a headless Chromium browser in a separate, isolated Pod that can reach
    /// only the public internet. Works with and without --no-control.
    #[arg(long)]
    pub browser: bool,
    /// Start straight away, outside the coding-agent queue, even with --ticket or --manager.
    /// The workspace takes no agent slot.
    #[arg(long)]
    pub skip_queue: bool,
    /// Claude Code's effort level (low, medium, high, xhigh, max); harness claude only.
    /// Default: the installation's default-claude-effort (adm settings), medium unless set.
    /// Change it in the session with Claude's /effort.
    #[arg(long, value_name = "LEVEL")]
    pub effort: Option<String>,
}

pub fn validate_name(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty() && name.len() <= 48,
        "workspace name must be 1-48 lowercase letters, digits or hyphens"
    );
    ensure!(
        name.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && name.ends_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit()),
        "invalid workspace name: {name}"
    );
    // `adm NAME` opens agent NAME, and built-in commands win (TASK-255).
    ensure!(
        !crate::is_adm_command(name),
        "{name} is an adm command, so adm {name} could not open it; pick another workspace name"
    );
    Ok(())
}

fn default_workspace_cwd() -> String {
    "/repos".into()
}

pub(crate) fn default_workspace_image() -> String {
    "ghcr.io/nwylynko/agentic-dev-machines/adm-workspace:latest".into()
}

pub(crate) fn default_repositories_image() -> String {
    "ghcr.io/nwylynko/agentic-dev-machines/adm-repositories:latest".into()
}

fn default_code_image() -> String {
    "ghcr.io/nwylynko/agentic-dev-machines/adm-code:latest".into()
}

/// Only a bot gets a separate browser Pod (`--browser`, ADM-404).
pub(crate) fn require_bot_for_browser(role: &str, browser: bool) -> Result<()> {
    ensure!(
        role == "bot" || !browser,
        "--browser is only for bots: pass --role bot (coding workspaces already have a built-in browser)"
    );
    Ok(())
}

pub fn validate_repository_ref(repository: &str) -> Result<(&str, &str)> {
    let (owner, name) = repository
        .split_once('/')
        .context("repository must be OWNER/REPO")?;
    ensure!(
        valid_repository_component(owner),
        "invalid repository owner: {owner}"
    );
    ensure!(
        valid_repository_component(name),
        "invalid repository name: {name}"
    );
    Ok((owner, name))
}

pub fn validate_repository_selection(
    repository: Option<&str>,
    branch: Option<&str>,
    base: Option<&str>,
) -> Result<()> {
    ensure!(
        branch.is_none() || repository.is_some(),
        "branch requires repository (--repo)"
    );
    ensure!(
        base.is_none() || (repository.is_some() && branch.is_some()),
        "base requires repository (--repo) and branch (--branch)"
    );
    ensure!(
        branch.is_none_or(|value| !value.is_empty()),
        "repository branch must be non-empty"
    );
    ensure!(
        base.is_none_or(|value| !value.is_empty()),
        "repository base must be non-empty"
    );
    Ok(())
}

fn valid_repository_component(component: &str) -> bool {
    !component.is_empty()
        && component != "."
        && component != ".."
        && component
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn parse_credential_env_ref(reference: &str) -> Result<CredentialEnvRef> {
    let (name, target) = reference
        .split_once('=')
        .context("credential reference must be ENV=SECRET:KEY")?;
    let (secret_name, key) = target
        .split_once(':')
        .context("credential reference must be ENV=SECRET:KEY")?;
    ensure!(
        !name.is_empty()
            && name.as_bytes()[0].is_ascii_uppercase()
            && name
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_'),
        "credential environment name must be a valid uppercase environment variable"
    );
    ensure!(
        !secret_name.is_empty()
            && secret_name.len() <= 63
            && secret_name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && secret_name.ends_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && secret_name
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'),
        "credential Secret name must be a lowercase DNS name"
    );
    ensure!(
        !key.is_empty()
            && key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte)),
        "credential Secret key is invalid"
    );
    Ok(CredentialEnvRef {
        name: name.to_owned(),
        secret_name: secret_name.to_owned(),
        key: key.to_owned(),
    })
}

/// The CPU and memory limits `adm create` gives a role without `--cpu` and
/// `--memory`. Bots are mostly idle and use about half of theirs (ADM-210).
pub(crate) fn default_size(role: &str) -> (&'static str, &'static str) {
    if role == "bot" {
        ("500m", "1Gi")
    } else {
        ("2", "4Gi")
    }
}

impl CreateOptions {
    /// The repository this workspace opens: --repo, or the one --new-repo creates.
    pub fn selected_repo(&self) -> Option<&String> {
        self.repo.as_ref().or(self.new_repo.as_ref())
    }

    pub fn workspace(&self) -> Result<Workspace> {
        validate_name(&self.name)?;
        crate::no_control::require_bot(&self.role, self.no_control)?;
        require_bot_for_browser(&self.role, self.browser)?;
        validate_repository_selection(
            self.selected_repo().map(String::as_str),
            self.branch.as_deref(),
            self.base.as_deref(),
        )?;
        if let Some(repository) = self.selected_repo() {
            validate_repository_ref(repository)?;
        }
        ensure!(
            self.selected_repo().is_none() || !self.no_repositories,
            "--repo cannot be combined with --no-repositories"
        );
        ensure!(
            self.selected_repo().is_none() || self.role != "bot",
            "--repo is only supported for coding workspaces"
        );
        ensure!(
            [
                self.image.as_str(),
                self.workspace_image.as_str(),
                self.repositories_image.as_str()
            ]
            .iter()
            .all(|image| !image.trim().is_empty() && !image.chars().any(char::is_whitespace)),
            "workspace image references must be nonempty and contain no whitespace"
        );
        let credential_env = self
            .credential_env
            .iter()
            .map(|reference| parse_credential_env_ref(reference))
            .collect::<Result<Vec<_>>>()?;
        let mut credential_names = std::collections::HashSet::new();
        ensure!(
            credential_env
                .iter()
                .all(|reference| credential_names.insert(&reference.name)),
            "each credential environment name may be specified only once"
        );
        let id = Uuid::new_v4().simple().to_string();
        // A bare --model (sonnet) has no provider: admission checks it against
        // the harness, which fills in Claude's (src/models.rs, TASK-255).
        let model = self.model.as_deref().map(crate::models::typed_model);
        let cwd = self.selected_repo().map_or_else(
            || "/repos".to_owned(),
            |repository| format!("/repos/{repository}"),
        );
        let (default_cpu, default_memory) = default_size(&self.role);
        Ok(Workspace {
            id: id.clone(),
            name: self.name.clone(),
            role: self.role.clone(),
            namespace: format!("adm-{}", &id[..16]),
            phase: "provisioning".into(),
            creation_operation_id: None,
            deletion_operation_id: None,
            runtime_status: None,
            image: self.image.clone(),
            workspace_image: self.workspace_image.clone(),
            repositories_image: self.repositories_image.clone(),
            storage_class: self.storage_class.clone(),
            storage_size: self.storage_size.clone(),
            cpu: self.cpu.as_deref().unwrap_or(default_cpu).to_owned(),
            memory: self.memory.as_deref().unwrap_or(default_memory).to_owned(),
            agent_enabled: true,
            allow_node_local_storage: self.allow_node_local_storage,
            repositories: !self.no_repositories
                && self.role == "coding"
                && self.selected_repo().is_none(),
            repository_bases: None,
            repository: self.selected_repo().cloned(),
            branch: self.branch.clone(),
            base: self.base.clone(),
            cwd,
            model,
            timezone: self.timezone.clone(),
            credential_env,
            herdr_space: self.herdr_space.clone(),
            manager: self.manager.clone(),
            previous_managers: Vec::new(),
            created_by_bot: None,
            // Pi is the default and stored as none, like a bot's createAgent.
            // An explicit --harness pi is sent as pi, so the lifecycle does
            // not apply the installation's default-harness (TASK-255).
            harness: self.harness.clone(),
            prompt: self.prompt.clone(),
            effort: self.effort.clone(),
            connectors: self.mcp.clone(),
            own_connector: None,
            template: self.template.clone(),
            hidden_tools: Vec::new(),
            ticket: self.ticket.clone(),
            ticket_url: None,
            skip_queue: self.skip_queue,
            no_control: self.no_control,
            browser_image: self.browser.then(|| self.browser_image.clone()),
            queue: None,
            lost_node: None,
            stopped_at: None,
            stop_operation_id: None,
            stop_scaling: false,
            idle_stop: false,
            waiting_prompts: 0,
            created_at: now(),
            last_error: None,
            refused_prompt: None,
        })
    }
}

/// Outcome of a runtime's acknowledgement of a controller maintenance window
/// that it sent while holding a valid lease.
#[derive(Debug, PartialEq, Eq)]
pub enum RuntimeMaintenanceAck {
    Acknowledged,
    /// The window expired, completed or was cancelled before the ack arrived.
    WindowEnded,
}

pub struct WorkspaceStore {
    pub(crate) connection: Connection,
    pub(crate) fencing_token: u64,
}

/// One operation a lifecycle start replays or settles (TASK-95).
#[derive(Debug)]
pub struct StartupReplay {
    pub operation_id: String,
    pub kind: String,
    pub workspace_id: String,
    pub workspace_name: String,
    /// 1 for the first replay of this attempt series.
    pub attempt: u64,
}

/// A failed create that is the latest create of its workspace.
const LATEST_CREATE: &str = "operation.kind='create' AND NOT EXISTS (
    SELECT 1 FROM lifecycle_operations AS other
    WHERE other.workspace_id=operation.workspace_id AND other.kind='create'
    AND (other.rowid>operation.rowid OR other.status IN ('accepted','running')))";

/// A start left waiting for a slot its workspace no longer waits for: another
/// start got it (ADM-280). No admission wakes it, so what ends that does.
pub(crate) const OVERTAKEN_START: &str =
    "operation.kind='start' AND operation.status='queued' AND workspace.phase!='queued'";

/// `FROM … WHERE` for the operations a lifecycle may (re)run; see
/// `WorkspaceStore::pending_lifecycle_operations`.
fn replayable_operations() -> String {
    format!(
        "FROM lifecycle_operations AS operation LEFT JOIN workspaces AS workspace ON workspace.id=operation.workspace_id
         WHERE operation.status IN ('accepted','running') OR ({OVERTAKEN_START}) OR (operation.status='failed' AND (
             ({LATEST_CREATE} AND workspace.phase IN ('provisioning','failed'))
             OR (operation.kind='delete' AND workspace.phase!='deleted')))"
    )
}

fn failed_creates_of_ready_workspaces() -> String {
    format!(
        "FROM lifecycle_operations AS operation JOIN workspaces AS workspace ON workspace.id=operation.workspace_id
         WHERE operation.status='failed' AND workspace.phase='ready' AND {LATEST_CREATE}"
    )
}

pub(crate) fn lifecycle_receipt(
    connection: &Connection,
    operation_id: &str,
) -> Result<crate::lifecycle::OperationReceipt> {
    let row = connection.query_row(
        "SELECT operation_id,kind,status,workspace_id,accepted_at,updated_at,stage,last_error,timings,fencing_token FROM lifecycle_operations WHERE operation_id=?1",
        [operation_id],
        |row| Ok((row.get::<_, String>(0)?,row.get::<_, String>(1)?,row.get::<_, String>(2)?,row.get::<_, String>(3)?,row.get::<_, i64>(4)?,row.get::<_, i64>(5)?,row.get::<_, Option<String>>(6)?,row.get::<_, Option<String>>(7)?,row.get::<_, String>(8)?,row.get::<_, i64>(9)?)),
    )?;
    let supersedes = {
        let mut statement = connection.prepare(
            "SELECT operation_id FROM lifecycle_operations WHERE json_extract(timings,'$.supersededBy')=?1 ORDER BY accepted_at,operation_id",
        )?;
        let rows = statement.query_map([operation_id], |row| row.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let timings: Value = serde_json::from_str(&row.8)?;
    let superseded_by = (row.2 == "superseded")
        .then(|| timings["supersededBy"].as_str().map(str::to_owned))
        .flatten();
    Ok(crate::lifecycle::OperationReceipt {
        supersedes,
        superseded_by,
        operation_id: row.0,
        kind: row.1,
        status: row.2,
        workspace_id: row.3,
        accepted_at: row.4 as u64,
        updated_at: row.5 as u64,
        stage: row.6,
        last_error: row.7,
        timings,
        fencing_token: row.9 as u64,
    })
}

/// Has a failed operation run again, clearing its failure and the workspace's
/// (or status keeps showing it after the retry succeeds).
pub(crate) fn reaccept_operation(
    connection: &Connection,
    fence: i64,
    operation_id: &str,
    workspace_id: &str,
) -> Result<()> {
    connection.execute(
        "UPDATE lifecycle_operations SET status='accepted',stage='accepted',last_error=NULL,updated_at=?2,timings='{}',fencing_token=?3 WHERE operation_id=?1 AND fencing_token<=?3",
        params![operation_id, now() as i64, fence],
    )?;
    connection.execute(
        "UPDATE workspaces SET spec=json_set(spec,'$.last_error',json('null')),fencing_token=?2 WHERE id=?1 AND fencing_token<=?2",
        params![workspace_id, fence],
    )?;
    Ok(())
}

pub(crate) fn insert_operation(
    connection: &Connection,
    fence: i64,
    request: &crate::lifecycle::OperationRequest,
    workspace_id: &str,
) -> Result<()> {
    connection.execute(
        "INSERT INTO lifecycle_operations(operation_id,kind,request,workspace_id,status,accepted_at,updated_at,stage,last_error,timings,fencing_token) VALUES(?1,?2,?3,?4,'accepted',?5,?5,'accepted',NULL,'{}',?6)",
        params![request.operation_id(), request.kind(), serde_json::to_string(request)?, workspace_id, now() as i64, fence],
    )?;
    Ok(())
}

pub(crate) fn store_exists(path: &Path) -> bool {
    path.join("workspaces.sqlite").exists()
}

/// The highest fencing token a lifecycle has opened this store with; 0 for a
/// store that isn't there yet.
pub(crate) fn stored_fencing_token(path: &Path) -> Result<u64> {
    if !store_exists(path) {
        return Ok(0);
    }
    let connection = Connection::open(path.join("workspaces.sqlite"))?;
    connection.busy_timeout(BUSY_TIMEOUT)?;
    if !connection.table_exists(None, "lifecycle_owner")? {
        return Ok(0);
    }
    let token = connection
        .query_row(
            "SELECT fencing_token FROM lifecycle_owner WHERE singleton=1",
            [],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    Ok(token.unwrap_or(0) as u64)
}

pub(crate) fn ensure_store_fence(connection: &Connection, fencing_token: u64) -> Result<()> {
    let latest: i64 = connection.query_row(
        "SELECT fencing_token FROM lifecycle_owner WHERE singleton=1",
        [],
        |row| row.get(0),
    )?;
    ensure!(
        fencing_token as i64 >= latest,
        LifecycleOwnershipLost("lifecycle database fencing token is stale".into())
    );
    Ok(())
}

fn ensure_creation_not_running(
    connection: &Connection,
    workspace_id: &str,
    operation_id: &str,
) -> Result<()> {
    let active: Option<String> = connection.query_row(
        "SELECT operation_id FROM lifecycle_operations WHERE workspace_id=?1 AND kind='create' AND status IN ('accepted','running','queued') AND operation_id!=?2 LIMIT 1",
        params![workspace_id, operation_id],
        |row| row.get(0),
    ).optional()?;
    if let Some(active) = active {
        bail!("workspace creation is already in progress; inspect operation {active}");
    }
    Ok(())
}

/// Whether a repeated create names the connectors the unfinished workspace's
/// own create named (ADM-218): the workspace has only the resulting list.
fn asks_for_same_connectors(
    connection: &Connection,
    existing: &Workspace,
    spec: &crate::lifecycle::CreateIntent,
) -> Result<bool> {
    let first: Option<String> = connection
        .query_row(
            "SELECT request FROM lifecycle_operations WHERE operation_id=?1",
            [&existing.creation_operation_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(first) = first else {
        return Ok(false);
    };
    Ok(matches!(
        crate::lifecycle::stored_request_from_str(&first)?,
        crate::lifecycle::OperationRequest::Create { spec: first, .. }
            if first.connectors == spec.connectors
                && first.with_connectors == spec.with_connectors
    ))
}

/// It holds the tokens of bots' own connectors (ADM-386). SQLite gives the files
/// that it makes beside it the same mode.
fn only_for_its_owner(database: &Path) -> Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    // Never open one that exists: closing it again drops SQLite's locks on it in this whole process.
    match fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(database)
    {
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        created => drop(created.context("create the lifecycle's database")?),
    }
    for suffix in ["", "-wal", "-shm"] {
        let mut file = database.as_os_str().to_owned();
        file.push(suffix);
        match fs::metadata(&file) {
            Ok(found) if found.permissions().mode() & 0o077 != 0 => {
                match fs::set_permissions(&file, fs::Permissions::from_mode(0o600)) {
                    // The last other connection has just removed it.
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    changed => changed.context("make the lifecycle's database private")?,
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// How long each write waits for another one before it fails as busy. A request
/// can wait this long to open the store and again for its own write.
pub const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

impl WorkspaceStore {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_fenced(path, 0)
    }
    pub fn open_fenced(path: &Path, fencing_token: u64) -> Result<Self> {
        fs::create_dir_all(path)?;
        let database = path.join("workspaces.sqlite");
        only_for_its_owner(&database)?;
        let connection = Connection::open(database)?;
        connection.busy_timeout(BUSY_TIMEOUT)?;
        connection.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,phase TEXT NOT NULL,spec TEXT NOT NULL,fencing_token INTEGER NOT NULL DEFAULT 0);CREATE UNIQUE INDEX IF NOT EXISTS active_workspace_names ON workspaces(name) WHERE phase!='deleted'; CREATE TABLE IF NOT EXISTS lifecycle_operations(operation_id TEXT PRIMARY KEY,kind TEXT NOT NULL,request TEXT NOT NULL,workspace_id TEXT NOT NULL,status TEXT NOT NULL,accepted_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,stage TEXT,last_error TEXT,timings TEXT NOT NULL DEFAULT '{}',fencing_token INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS runtime_leases(workspace_id TEXT PRIMARY KEY,holder TEXT NOT NULL,fencing_token INTEGER NOT NULL,expires_at INTEGER NOT NULL,lifecycle_fencing_token INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS runtime_lease_revocations(workspace_id TEXT NOT NULL,holder TEXT NOT NULL,fencing_token INTEGER NOT NULL,operation_id TEXT NOT NULL,PRIMARY KEY(workspace_id,holder)); CREATE TABLE IF NOT EXISTS runtime_maintenance(singleton INTEGER PRIMARY KEY CHECK(singleton=1),maintenance_id TEXT NOT NULL,expires_at INTEGER NOT NULL,lifecycle_fencing_token INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS runtime_maintenance_leases(maintenance_id TEXT NOT NULL,workspace_id TEXT NOT NULL,holder TEXT NOT NULL,fencing_token INTEGER NOT NULL,expires_at INTEGER NOT NULL,acknowledged INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(maintenance_id,workspace_id)); CREATE TABLE IF NOT EXISTS lifecycle_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),fencing_token INTEGER NOT NULL);")?;
        connection.execute_batch(crate::repo_registry::REGISTRY_TABLES)?;
        connection.execute_batch(crate::external_mcp::EXTERNAL_MCP_TABLES)?;
        connection.execute_batch(crate::settings::SETTINGS_TABLES)?;
        connection.execute_batch(crate::templates::TEMPLATE_TABLES)?;
        connection.execute_batch(crate::dev_images::DEV_IMAGE_TABLES)?;
        connection.execute_batch(crate::workspace_power::POWER_TABLES)?;
        connection.execute_batch(crate::bot_messages::BOT_MESSAGE_TABLES)?;
        connection.execute_batch(crate::bot_keys::BOT_KEY_TABLES)?;
        connection.execute_batch(crate::bot_maker::BOT_MAKER_TABLES)?;
        connection.execute_batch(crate::agent_states::AGENT_STATE_TABLES)?;
        connection.execute_batch(crate::token_use::TOKEN_USE_TABLES)?;
        connection.execute(
            "INSERT INTO lifecycle_owner(singleton,fencing_token) VALUES(1,?1) ON CONFLICT(singleton) DO UPDATE SET fencing_token=MAX(lifecycle_owner.fencing_token,excluded.fencing_token)",
            [fencing_token as i64],
        )?;
        let mut store = Self {
            connection,
            fencing_token,
        };
        store.import_workspace_catalogs()?;
        Ok(store)
    }
    /// Checks that no newer lifecycle owner has taken over the database.
    pub(crate) fn check_store_fence(&self) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)
    }
    /// Runs `change` in one transaction, with this lifecycle's fencing token.
    pub(crate) fn change<T>(
        &mut self,
        change: impl FnOnce(&Connection, i64) -> Result<T>,
    ) -> Result<T> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let changed = change(&transaction, self.fencing_token as i64)?;
        transaction.commit()?;
        Ok(changed)
    }
    pub fn admit_lifecycle_operation(
        &mut self,
        request: &crate::lifecycle::OperationRequest,
    ) -> Result<crate::lifecycle::OperationReceipt> {
        use crate::lifecycle::OperationRequest;
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let operation_id = request.operation_id();
        let encoded = serde_json::to_string(request)?;
        let existing = transaction
            .query_row(
                "SELECT request FROM lifecycle_operations WHERE operation_id=?1",
                [operation_id],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        if let Some(existing) = existing {
            ensure!(
                existing == encoded,
                "operationId was already used for a different request"
            );
            let receipt = lifecycle_receipt(&transaction, operation_id)?;
            if let Some(newer) = &receipt.superseded_by {
                let kind = &receipt.kind;
                let by = lifecycle_receipt(&transaction, newer)?.kind;
                bail!(
                    "{kind} operation {operation_id} was superseded by {by} operation {newer} and will not run again; start a new {kind} instead"
                );
            }
            if receipt.status == "failed" {
                if receipt.kind == "create" {
                    ensure_creation_not_running(&transaction, &receipt.workspace_id, operation_id)?;
                }
                reaccept_operation(
                    &transaction,
                    self.fencing_token as i64,
                    operation_id,
                    &receipt.workspace_id,
                )?;
            }
            let receipt = lifecycle_receipt(&transaction, operation_id)?;
            transaction.commit()?;
            return Ok(receipt);
        }
        let created_workspace = match request {
            OperationRequest::Create { spec, .. } => {
                let mut requested = spec.clone().allocate(operation_id)?;
                let existing = transaction
                    .query_row(
                        "SELECT spec FROM workspaces WHERE name=?1 AND phase!='deleted'",
                        [&requested.name],
                        |row| row.get::<_, String>(0),
                    )
                    .optional()?
                    .map(|encoded| serde_json::from_str::<Workspace>(&encoded))
                    .transpose()?;
                match existing {
                    Some(existing)
                        if existing.stopped_at.is_none()
                            && matches!(
                                existing.phase.as_str(),
                                "failed" | "provisioning" | crate::agent_queue::QUEUED
                            ) =>
                    {
                        if existing.repository != requested.repository {
                            let requested_repository = match requested.repository.as_deref() {
                                Some(repository) => format!("recreating with --repo {repository}"),
                                None => "recreating without --repo".into(),
                            };
                            bail!(
                                "workspace {} has an unfinished creation for repository {}; inspect its status/error and deliberately destroy it before {} (failed workspace files are retained)",
                                existing.name,
                                existing.repository.as_deref().unwrap_or("none"),
                                requested_repository
                            );
                        }
                        // Asking for the same connectors as the first create
                        // keeps its list, even if the defaults changed since.
                        if asks_for_same_connectors(&transaction, &existing, spec)? {
                            requested.connectors = existing.connectors.clone();
                        }
                        ensure!(
                            same_creation_spec(&existing, &requested),
                            "workspace {} has an unfinished creation with different options; destroy it before changing its configuration",
                            requested.name
                        );
                        ensure_creation_not_running(&transaction, &existing.id, operation_id)?;
                        Some(existing)
                    }
                    Some(_) => bail!(
                        "workspace name {} already exists; inspect it and deliberately destroy it before recreating",
                        requested.name
                    ),
                    None => Some(requested),
                }
            }
            _ => None,
        };
        let workspace_id = created_workspace
            .as_ref()
            .map(|workspace| workspace.id.as_str())
            .or_else(|| request.workspace_id())
            .context("lifecycle operation has no workspace id")?
            .to_owned();
        let now = now() as i64;
        match request {
            OperationRequest::Stop { force, idle, .. } => {
                if let Some(pending) = crate::workspace_power::admit_stop(
                    &transaction,
                    self.fencing_token as i64,
                    operation_id,
                    &workspace_id,
                    *force,
                    *idle,
                )? {
                    let receipt = lifecycle_receipt(&transaction, &pending)?;
                    transaction.commit()?;
                    return Ok(receipt);
                }
            }
            OperationRequest::Start { prompt, .. } => crate::workspace_power::admit_start(
                &transaction,
                self.fencing_token as i64,
                operation_id,
                &workspace_id,
                prompt.as_ref(),
            )?,
            OperationRequest::Create { .. } => {
                let spec = created_workspace
                    .as_ref()
                    .expect("create workspace was allocated");
                transaction.execute(
                    "INSERT INTO workspaces(id,name,phase,spec,fencing_token) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO NOTHING",
                    params![spec.id, spec.name, spec.phase, serde_json::to_string(spec)?, self.fencing_token as i64],
                ).with_context(|| format!(
                    "workspace name {} already exists; inspect it and deliberately destroy it before recreating",
                    spec.name
                ))?;
            }
            OperationRequest::Delete { workspace_id, .. } => {
                let raw: String = transaction
                    .query_row(
                        "SELECT spec FROM workspaces WHERE id=?1",
                        [workspace_id],
                        |row| row.get(0),
                    )
                    .with_context(|| format!("workspace not found: {workspace_id}"))?;
                let mut workspace: Workspace = serde_json::from_str(&raw)?;
                ensure!(
                    workspace.phase != "deleted",
                    "workspace {} is already deleted",
                    workspace.name
                );
                // A create still waiting for a slot never runs now (ADM-184).
                transaction.execute(
                    "UPDATE lifecycle_operations SET status='failed',stage='failed',last_error='workspace was destroyed while it waited for a slot',updated_at=?2,fencing_token=?3 WHERE workspace_id=?1 AND kind='create' AND status='queued' AND fencing_token<=?3",
                    params![workspace.id, now, self.fencing_token as i64],
                )?;
                crate::workspace_power::admit_delete(
                    &transaction,
                    self.fencing_token as i64,
                    operation_id,
                    workspace_id,
                )?;
                workspace.phase = "deleting".into();
                workspace
                    .deletion_operation_id
                    .get_or_insert_with(|| operation_id.to_owned());
                workspace.last_error = None;
                let changed = transaction.execute(
                    "UPDATE workspaces SET phase='deleting',spec=?2,fencing_token=?3 WHERE id=?1 AND fencing_token<=?3",
                    params![workspace.id, serde_json::to_string(&workspace)?, self.fencing_token as i64],
                )?;
                ensure!(
                    changed == 1,
                    LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
                );
            }
            OperationRequest::Update { workspace_id, .. } => {
                let raw: String = transaction
                    .query_row(
                        "SELECT spec FROM workspaces WHERE id=?1",
                        [workspace_id],
                        |row| row.get(0),
                    )
                    .with_context(|| format!("workspace not found: {workspace_id}"))?;
                let mut workspace: Workspace = serde_json::from_str(&raw)?;
                // A stopped workspace only records its images: its next
                // start runs them (ADM-68).
                ensure!(
                    matches!(
                        workspace.phase.as_str(),
                        "ready" | crate::workspace_power::STOPPED
                    ),
                    "workspace {} is not ready for an image update",
                    workspace.name
                );
                workspace.apply_update(request, &transaction)?;
                workspace.last_error = None;
                let changed = transaction.execute(
                    "UPDATE workspaces SET spec=?2,fencing_token=?3 WHERE id=?1 AND phase IN ('ready','stopped') AND fencing_token<=?3",
                    params![workspace.id, serde_json::to_string(&workspace)?, self.fencing_token as i64],
                )?;
                ensure!(
                    changed == 1,
                    "workspace changed before its image update was admitted"
                );
            }
        }
        if let OperationRequest::Update { .. } = request {
            // Update forward (TASK-163): a newer update replaces every older
            // unfinished or failed update of the workspace, which never runs
            // again. A worker still running one stops at its next check.
            crate::workspace_power::supersede_operations(
                &transaction,
                self.fencing_token as i64,
                &workspace_id,
                &["update"],
                operation_id,
                "update",
            )?;
        }
        insert_operation(
            &transaction,
            self.fencing_token as i64,
            request,
            &workspace_id,
        )?;
        let receipt = lifecycle_receipt(&transaction, operation_id)?;
        transaction.commit()?;
        Ok(receipt)
    }
    /// An update of this workspace that failed or still runs. A newer update
    /// supersedes it (TASK-163).
    pub fn has_unfinished_update(&self, workspace_id: &str) -> Result<bool> {
        Ok(self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM lifecycle_operations WHERE workspace_id=?1 AND kind='update' AND status IN ('accepted','running','failed'))",
            [workspace_id],
            |row| row.get(0),
        )?)
    }
    pub fn lifecycle_operation(
        &self,
        operation_id: &str,
    ) -> Result<crate::lifecycle::OperationReceipt> {
        lifecycle_receipt(&self.connection, operation_id)
            .with_context(|| format!("lifecycle operation not found: {operation_id}"))
    }
    pub fn claim_runtime_lease(
        &mut self,
        workspace_id: &str,
        holder: &str,
        duration: u64,
    ) -> Result<(u64, u64)> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&tx, self.fencing_token)?;
        let raw: String = tx
            .query_row(
                "SELECT spec FROM workspaces WHERE id=?1",
                [workspace_id],
                |row| row.get(0),
            )
            .with_context(|| format!("workspace not found: {workspace_id}"))?;
        let workspace: Workspace = serde_json::from_str(&raw)?;
        ensure!(
            workspace.phase != "deleting" && workspace.phase != "deleted",
            "workspace lifecycle is deleting"
        );
        let current = tx
            .query_row(
                "SELECT holder,fencing_token,expires_at FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)? as u64,
                        row.get::<_, i64>(2)? as u64,
                    ))
                },
            )
            .optional()?;
        let now = now();
        let (fencing_token, normal_expiry) = match current {
            Some((active_holder, token, expires_at))
                if expires_at > now && active_holder == holder =>
            {
                (token, now + duration)
            }
            Some((_, _, expires_at)) if expires_at > now => {
                anyhow::bail!("runtime lease is held by another pod")
            }
            Some((_, token, _)) => (token.saturating_add(1), now + duration),
            None => (1, now + duration),
        };
        let maintenance: Option<(String, u64)> = tx
            .query_row(
                "SELECT maintenance_id,expires_at FROM runtime_maintenance WHERE singleton=1 AND expires_at>?1",
                [now as i64],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .optional()?;
        let expires_at = maintenance
            .as_ref()
            .map_or(normal_expiry, |(_, until)| normal_expiry.max(*until));
        let revoked = tx
            .query_row(
                "SELECT 1 FROM runtime_lease_revocations WHERE workspace_id=?1 AND holder=?2",
                params![workspace_id, holder],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        ensure!(
            !revoked,
            "runtime Pod lease was explicitly revoked (image update or workspace moved)"
        );
        tx.execute(
            "INSERT INTO runtime_leases(workspace_id,holder,fencing_token,expires_at,lifecycle_fencing_token) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(workspace_id) DO UPDATE SET holder=excluded.holder,fencing_token=excluded.fencing_token,expires_at=excluded.expires_at,lifecycle_fencing_token=excluded.lifecycle_fencing_token WHERE runtime_leases.lifecycle_fencing_token<=excluded.lifecycle_fencing_token",
            params![workspace_id, holder, fencing_token as i64, expires_at as i64, self.fencing_token as i64],
        )?;
        let committed = tx.query_row(
            "SELECT holder,fencing_token,expires_at FROM runtime_leases WHERE workspace_id=?1",
            [workspace_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)? as u64,
                    row.get::<_, i64>(2)? as u64,
                ))
            },
        )?;
        ensure!(
            committed == (holder.to_owned(), fencing_token, expires_at),
            "runtime lease fencing token is stale"
        );
        if let Some((maintenance_id, _)) = maintenance {
            tx.execute(
                "INSERT INTO runtime_maintenance_leases(maintenance_id,workspace_id,holder,fencing_token,expires_at,acknowledged) VALUES(?1,?2,?3,?4,?5,0) ON CONFLICT(maintenance_id,workspace_id) DO UPDATE SET holder=excluded.holder,fencing_token=excluded.fencing_token,expires_at=excluded.expires_at,acknowledged=0",
                params![maintenance_id, workspace_id, holder, fencing_token as i64, expires_at as i64],
            )?;
        }
        tx.commit()?;
        Ok((fencing_token, expires_at))
    }
    pub fn renew_runtime_lease(
        &mut self,
        workspace_id: &str,
        holder: &str,
        fencing_token: u64,
        duration: u64,
    ) -> Result<u64> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&tx, self.fencing_token)?;
        let raw: String = tx.query_row(
            "SELECT spec FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )?;
        let workspace: Workspace = serde_json::from_str(&raw)?;
        ensure!(
            workspace.phase != "deleting" && workspace.phase != "deleted",
            "workspace lifecycle is deleting"
        );
        let current = tx.query_row(
            "SELECT holder,fencing_token,expires_at,lifecycle_fencing_token FROM runtime_leases WHERE workspace_id=?1",
            [workspace_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64, row.get::<_, i64>(2)? as u64, row.get::<_, i64>(3)? as u64)),
        ).with_context(|| "runtime lease is not held")?;
        ensure!(
            current.0 == holder && current.1 == fencing_token && current.3 <= self.fencing_token,
            "runtime lease fencing token is stale"
        );
        ensure!(current.2 > now(), "runtime lease expired");
        let current_time = now();
        let maintenance_id: Option<String> = tx
            .query_row(
                "SELECT maintenance.maintenance_id FROM runtime_maintenance AS maintenance JOIN runtime_maintenance_leases AS leases ON leases.maintenance_id=maintenance.maintenance_id WHERE maintenance.singleton=1 AND maintenance.expires_at>?1 AND leases.workspace_id=?2 AND leases.holder=?3 AND leases.fencing_token=?4",
                params![current_time as i64, workspace_id, holder, fencing_token as i64],
                |row| row.get(0),
            )
            .optional()?;
        let expires_at = if maintenance_id.is_some() {
            current.2.max(current_time + duration)
        } else {
            current_time + duration
        };
        let changed = tx.execute(
            "UPDATE runtime_leases SET expires_at=?4,lifecycle_fencing_token=?5 WHERE workspace_id=?1 AND holder=?2 AND fencing_token=?3 AND expires_at>?6 AND lifecycle_fencing_token<=?5",
            params![workspace_id, holder, fencing_token as i64, expires_at as i64, self.fencing_token as i64, current_time as i64],
        )?;
        ensure!(changed == 1, "runtime lease fencing token is stale");
        if let Some(maintenance_id) = maintenance_id {
            tx.execute(
                "UPDATE runtime_maintenance_leases SET expires_at=?3 WHERE maintenance_id=?1 AND workspace_id=?2 AND acknowledged=0",
                params![maintenance_id, workspace_id, expires_at as i64],
            )?;
        }
        tx.commit()?;
        Ok(expires_at)
    }
    pub fn runtime_lease_holder(&self, workspace_id: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT holder FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| row.get(0),
            )
            .optional()?)
    }
    /// Every unexpired runtime lease as (workspace ID, holder Pod UID).
    pub fn active_runtime_leases(&self) -> Result<Vec<(String, String)>> {
        let mut statement = self.connection.prepare(
            "SELECT workspace_id,holder FROM runtime_leases WHERE expires_at>?1 ORDER BY workspace_id",
        )?;
        let leases = statement
            .query_map([now() as i64], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(leases)
    }
    /// Revokes `holder`'s lease only if it is still the current holder, so a
    /// claim that raced in between is never revoked (TASK-91). Returns whether
    /// it revoked.
    pub fn revoke_runtime_lease_of_holder(
        &mut self,
        workspace_id: &str,
        holder: &str,
        reason: &str,
    ) -> Result<bool> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let fencing_token = transaction
            .query_row(
                "SELECT fencing_token FROM runtime_leases WHERE workspace_id=?1 AND holder=?2",
                params![workspace_id, holder],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        let Some(fencing_token) = fencing_token else {
            return Ok(false);
        };
        transaction.execute(
            "INSERT INTO runtime_lease_revocations(workspace_id,holder,fencing_token,operation_id) VALUES(?1,?2,?3,?4) ON CONFLICT(workspace_id,holder) DO UPDATE SET fencing_token=excluded.fencing_token,operation_id=excluded.operation_id",
            params![workspace_id, holder, fencing_token, reason],
        )?;
        transaction.execute(
            "UPDATE runtime_leases SET expires_at=?3,lifecycle_fencing_token=?4 WHERE workspace_id=?1 AND holder=?2 AND lifecycle_fencing_token<=?4",
            params![workspace_id, holder, now().saturating_sub(1) as i64, self.fencing_token as i64],
        )?;
        transaction.commit()?;
        Ok(true)
    }
    pub fn revoke_runtime_lease_for_update(
        &mut self,
        workspace_id: &str,
        operation_id: &str,
    ) -> Result<Option<String>> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let lease = transaction
            .query_row(
                "SELECT holder,fencing_token FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .optional()?;
        let revoked_holder = lease.as_ref().map(|(holder, _)| holder.clone());
        if let Some((holder, fencing_token)) = lease {
            transaction.execute(
                "INSERT INTO runtime_lease_revocations(workspace_id,holder,fencing_token,operation_id) VALUES(?1,?2,?3,?4) ON CONFLICT(workspace_id,holder) DO UPDATE SET fencing_token=excluded.fencing_token,operation_id=excluded.operation_id",
                params![workspace_id, holder, fencing_token as i64, operation_id],
            )?;
            transaction.execute(
                "UPDATE runtime_leases SET expires_at=?2,lifecycle_fencing_token=?3 WHERE workspace_id=?1 AND lifecycle_fencing_token<=?3",
                params![workspace_id, now().saturating_sub(1) as i64, self.fencing_token as i64],
            )?;
        }
        transaction.commit()?;
        Ok(revoked_holder)
    }
    pub fn extend_runtime_leases(
        &mut self,
        maintenance_id: &str,
        duration: u64,
    ) -> Result<(u64, Vec<String>)> {
        ensure!(
            uuid::Uuid::parse_str(maintenance_id).is_ok(),
            "maintenanceId must be a UUID"
        );
        ensure!(
            (240..=300).contains(&duration),
            "maintenance duration must be between 240 and 300 seconds"
        );
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&tx, self.fencing_token)?;
        let current_time = now();
        let active_maintenance = tx
            .query_row(
                "SELECT maintenance_id,expires_at FROM runtime_maintenance WHERE singleton=1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .optional()?;
        if let Some((active_id, active_expiry)) = active_maintenance
            && active_expiry > current_time
        {
            ensure!(
                active_id == maintenance_id,
                "another controller maintenance window is active; refusing to replace its runtime acknowledgement set"
            );
            let mut statement = tx.prepare(
                "SELECT workspace_id FROM runtime_maintenance_leases WHERE maintenance_id=?1 ORDER BY workspace_id",
            )?;
            let workspace_ids = statement
                .query_map([maintenance_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            drop(statement);
            tx.commit()?;
            return Ok((active_expiry, workspace_ids));
        }
        let expires_at = current_time + duration;
        tx.execute("DELETE FROM runtime_maintenance_leases", [])?;
        tx.execute(
            "INSERT INTO runtime_maintenance(singleton,maintenance_id,expires_at,lifecycle_fencing_token) VALUES(1,?1,?2,?3) ON CONFLICT(singleton) DO UPDATE SET maintenance_id=excluded.maintenance_id,expires_at=excluded.expires_at,lifecycle_fencing_token=excluded.lifecycle_fencing_token",
            params![maintenance_id, expires_at as i64, self.fencing_token as i64],
        )?;
        let mut statement = tx.prepare(
            "SELECT leases.workspace_id,leases.holder,leases.fencing_token,leases.expires_at FROM runtime_leases AS leases JOIN workspaces ON workspaces.id=leases.workspace_id WHERE leases.expires_at>?1 AND workspaces.phase NOT IN ('deleting','deleted') ORDER BY leases.workspace_id",
        )?;
        let leases = statement
            .query_map([current_time as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)? as u64,
                    row.get::<_, i64>(3)? as u64,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        drop(statement);
        let mut workspace_ids = Vec::with_capacity(leases.len());
        for (workspace_id, holder, fencing_token, current_expiry) in leases {
            let lease_expiry = current_expiry.max(expires_at);
            tx.execute(
                "UPDATE runtime_leases SET expires_at=?2,lifecycle_fencing_token=?3 WHERE workspace_id=?1 AND holder=?4 AND fencing_token=?5 AND expires_at>?6",
                params![workspace_id, lease_expiry as i64, self.fencing_token as i64, holder, fencing_token as i64, current_time as i64],
            )?;
            tx.execute(
                "INSERT INTO runtime_maintenance_leases(maintenance_id,workspace_id,holder,fencing_token,expires_at,acknowledged) VALUES(?1,?2,?3,?4,?5,0)",
                params![maintenance_id, workspace_id, holder, fencing_token as i64, lease_expiry as i64],
            )?;
            workspace_ids.push(workspace_id);
        }
        tx.commit()?;
        Ok((expires_at, workspace_ids))
    }
    pub fn acknowledge_runtime_maintenance(
        &mut self,
        workspace_id: &str,
        holder: &str,
        fencing_token: u64,
        maintenance_id: &str,
        expires_at: u64,
    ) -> Result<RuntimeMaintenanceAck> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&tx, self.fencing_token)?;
        let current_time = now();
        let current: (String, u64, u64) = tx
            .query_row(
                "SELECT holder,fencing_token,expires_at FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get::<_, i64>(1)? as u64,
                        row.get::<_, i64>(2)? as u64,
                    ))
                },
            )
            .optional()?
            .context("runtime lease is not held")?;
        ensure!(
            current.0 == holder && current.1 == fencing_token,
            "runtime lease fencing token is stale"
        );
        ensure!(current.2 > current_time, "runtime lease expired");
        // The window can end (expire, complete or be cancelled) between the renew
        // that reported it and this ack. The caller still holds a valid lease, so
        // that is not a fencing event (TASK-93).
        let active: Option<(String, u64)> = tx
            .query_row(
                "SELECT maintenance_id,expires_at FROM runtime_maintenance WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .optional()?;
        if !active.is_some_and(|(active_id, active_expiry)| {
            active_id == maintenance_id && active_expiry > current_time
        }) {
            return Ok(RuntimeMaintenanceAck::WindowEnded);
        }
        ensure!(
            current.2 == expires_at,
            "runtime lease changed before maintenance acknowledgement"
        );
        let changed = tx.execute(
            "UPDATE runtime_maintenance_leases SET expires_at=?5,acknowledged=1 WHERE maintenance_id=?1 AND workspace_id=?2 AND holder=?3 AND fencing_token=?4",
            params![maintenance_id, workspace_id, holder, fencing_token as i64, expires_at as i64],
        )?;
        ensure!(
            changed == 1,
            "runtime lease is not part of the maintenance update"
        );
        tx.commit()?;
        Ok(RuntimeMaintenanceAck::Acknowledged)
    }
    pub fn unacknowledged_runtime_maintenance(&self, maintenance_id: &str) -> Result<Vec<String>> {
        let active: Option<(String, u64)> = self
            .connection
            .query_row(
                "SELECT maintenance_id,expires_at FROM runtime_maintenance WHERE singleton=1",
                [],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as u64)),
            )
            .optional()?;
        ensure!(
            active.as_ref().is_some_and(
                |(active_id, expires_at)| active_id == maintenance_id && *expires_at > now()
            ),
            "controller maintenance window is missing, expired, or belongs to another update"
        );
        let mut statement = self.connection.prepare(
            "SELECT workspace_id FROM runtime_maintenance_leases WHERE maintenance_id=?1 AND acknowledged=0 ORDER BY workspace_id",
        )?;
        let rows = statement.query_map([maintenance_id], |row| row.get(0))?;
        rows.map(|row| Ok(row?)).collect()
    }
    pub fn complete_runtime_maintenance(&mut self, maintenance_id: &str) -> Result<u64> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let (active_id, expires_at): (String, u64) = transaction.query_row(
            "SELECT maintenance_id,expires_at FROM runtime_maintenance WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)? as u64)),
        )?;
        ensure!(
            active_id == maintenance_id && expires_at > now(),
            "controller maintenance window is missing, expired, or belongs to another update"
        );
        let unacknowledged: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM runtime_maintenance_leases WHERE maintenance_id=?1 AND acknowledged=0",
            [maintenance_id],
            |row| row.get(0),
        )?;
        ensure!(
            unacknowledged == 0,
            "workspace runtimes have not all acknowledged the planned maintenance window"
        );
        transaction.execute(
            "DELETE FROM runtime_maintenance_leases WHERE maintenance_id=?1",
            [maintenance_id],
        )?;
        let removed = transaction.execute(
            "DELETE FROM runtime_maintenance WHERE singleton=1 AND maintenance_id=?1",
            [maintenance_id],
        )?;
        ensure!(
            removed == 1,
            "controller maintenance window changed before completion"
        );
        transaction.commit()?;
        Ok(expires_at)
    }
    /// Ends maintenance window `maintenance_id` whether or not every runtime
    /// acknowledged it: the update that opened it failed and will not interrupt
    /// the controller under it. Returns whether the window was still recorded.
    pub fn cancel_runtime_maintenance(&mut self, maintenance_id: &str) -> Result<bool> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        transaction.execute(
            "DELETE FROM runtime_maintenance_leases WHERE maintenance_id=?1",
            [maintenance_id],
        )?;
        let removed = transaction.execute(
            "DELETE FROM runtime_maintenance WHERE singleton=1 AND maintenance_id=?1",
            [maintenance_id],
        )?;
        transaction.commit()?;
        Ok(removed == 1)
    }
    pub fn runtime_maintenance_for_lease(
        &self,
        workspace_id: &str,
        holder: &str,
        fencing_token: u64,
    ) -> Result<Option<String>> {
        self.connection
            .query_row(
                "SELECT maintenance.maintenance_id FROM runtime_maintenance AS maintenance JOIN runtime_maintenance_leases AS leases ON leases.maintenance_id=maintenance.maintenance_id WHERE maintenance.singleton=1 AND maintenance.expires_at>?1 AND leases.workspace_id=?2 AND leases.holder=?3 AND leases.fencing_token=?4",
                params![now() as i64, workspace_id, holder, fencing_token as i64],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }
    pub fn check_runtime_lease(
        &mut self,
        workspace_id: &str,
        holder: &str,
        fencing_token: u64,
    ) -> Result<()> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&tx, self.fencing_token)?;
        let raw: String = tx.query_row(
            "SELECT spec FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )?;
        let workspace: Workspace = serde_json::from_str(&raw)?;
        ensure!(
            workspace.phase != "deleting" && workspace.phase != "deleted",
            "workspace lifecycle is deleting"
        );
        let row = tx.query_row(
            "SELECT holder,fencing_token,expires_at,lifecycle_fencing_token FROM runtime_leases WHERE workspace_id=?1",
            [workspace_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64, row.get::<_, i64>(2)? as u64, row.get::<_, i64>(3)? as u64)),
        ).with_context(|| "runtime lease is not held")?;
        ensure!(
            row.0 == holder && row.1 == fencing_token && row.3 <= self.fencing_token,
            "runtime lease fencing token is stale"
        );
        ensure!(row.2 > now(), "runtime lease expired");
        tx.commit()?;
        Ok(())
    }
    pub fn current_runtime_lease(&self, workspace_id: &str) -> Result<(String, u64, u64)> {
        self.connection
            .query_row(
                "SELECT holder,fencing_token,expires_at FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)? as u64,
                        row.get::<_, i64>(2)? as u64,
                    ))
                },
            )
            .with_context(|| "workspace runtime lease is not held")
    }
    pub fn check_runtime_owner(&self, workspace_id: &str, holder: &str) -> Result<()> {
        let (active_holder, expires_at): (String, i64) = self
            .connection
            .query_row(
                "SELECT holder,expires_at FROM runtime_leases WHERE workspace_id=?1",
                [workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .with_context(|| "runtime caller is not authorized for workspace")?;
        ensure!(
            active_holder == holder && expires_at as u64 > now(),
            "runtime caller is not authorized for workspace"
        );
        Ok(())
    }
    /// Operations a lifecycle start (and a worker picking one up) may run:
    /// unfinished ones, and failed ones that can still do something (TASK-95).
    /// A failed create retries only while its workspace is still being made
    /// (`provisioning`/`failed`), and only the latest attempt, or provisioning
    /// would race on restart. A failed delete retries until the workspace is
    /// deleted. A start left `queued` runs once its workspace no longer is
    /// (ADM-280). A failed update never replays (TASK-163): it is resumed with
    /// its operation ID or replaced by a newer update.
    pub fn pending_lifecycle_operations(&self) -> Result<Vec<(String, String)>> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT operation.operation_id,operation.request {} ORDER BY operation.accepted_at,operation.operation_id",
            replayable_operations()
        ))?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.map(|row| Ok(row?)).collect()
    }
    /// What a lifecycle start replays (TASK-95), each counted in the
    /// operation's `timings.replays` so the log names the attempt. The latest
    /// failed create of a workspace that is already ready has nothing left to
    /// do: it is marked completed instead and returned in the second list.
    pub fn startup_replays(&mut self) -> Result<(Vec<StartupReplay>, Vec<StartupReplay>)> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let select = |transaction: &rusqlite::Transaction,
                      from: &str|
         -> Result<Vec<StartupReplay>> {
            let mut statement = transaction.prepare(&format!(
                "SELECT operation.operation_id,operation.kind,operation.workspace_id,COALESCE(workspace.name,''),COALESCE(json_extract(operation.timings,'$.replays'),0) {from} ORDER BY operation.accepted_at,operation.operation_id"
            ))?;
            let rows = statement.query_map([], |row| {
                Ok(StartupReplay {
                    operation_id: row.get(0)?,
                    kind: row.get(1)?,
                    workspace_id: row.get(2)?,
                    workspace_name: row.get(3)?,
                    attempt: row.get::<_, i64>(4)? as u64 + 1,
                })
            })?;
            rows.map(|row| Ok(row?)).collect()
        };
        let finished = select(&transaction, &failed_creates_of_ready_workspaces())?;
        for operation in &finished {
            transaction.execute(
                "UPDATE lifecycle_operations SET status='completed',stage='ready',last_error=NULL,updated_at=?2,fencing_token=?3 WHERE operation_id=?1 AND fencing_token<=?3",
                params![operation.operation_id, now() as i64, self.fencing_token as i64],
            )?;
        }
        let replays = select(&transaction, &replayable_operations())?;
        for operation in &replays {
            transaction.execute(
                "UPDATE lifecycle_operations SET timings=json_set(timings,'$.replays',?2),fencing_token=?3 WHERE operation_id=?1 AND fencing_token<=?3",
                params![operation.operation_id, operation.attempt as i64, self.fencing_token as i64],
            )?;
        }
        transaction.commit()?;
        Ok((replays, finished))
    }
    pub fn update_lifecycle_operation(
        &self,
        operation_id: &str,
        status: &str,
        stage: &str,
        error: Option<&str>,
    ) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        let accepted_at: i64 = self.connection.query_row(
            "SELECT accepted_at FROM lifecycle_operations WHERE operation_id=?1",
            [operation_id],
            |row| row.get(0),
        )?;
        let elapsed = (now() as i64 - accepted_at).max(0);
        let changed = self.connection.execute(
            "UPDATE lifecycle_operations SET status=?2,stage=?3,last_error=?4,updated_at=?5,timings=json_set(timings,'$.elapsedSeconds',?6),fencing_token=?7 WHERE operation_id=?1 AND status!='superseded' AND fencing_token<=?7 AND ?7>=(SELECT fencing_token FROM lifecycle_owner WHERE singleton=1)",
            params![operation_id, status, stage, error, now() as i64, elapsed, self.fencing_token as i64],
        )?;
        if changed == 0 {
            ensure!(
                self.lifecycle_operation(operation_id)?.status == "superseded",
                LifecycleOwnershipLost("lifecycle operation fencing token is stale".into())
            );
        }
        Ok(())
    }
    /// Records a worker's failure on the operation and its workspace, in one
    /// transaction, unless a newer update superseded the operation (TASK-163):
    /// then it records nothing and returns the newer operation's ID.
    pub fn record_operation_failure(
        &mut self,
        operation_id: &str,
        error: &str,
    ) -> Result<Option<String>> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let receipt = lifecycle_receipt(&transaction, operation_id)?;
        if receipt.status == "superseded" {
            return Ok(Some(receipt.superseded_by.unwrap_or_default()));
        }
        let fence = self.fencing_token as i64;
        transaction.execute(
            "UPDATE workspaces SET phase=CASE WHEN phase='provisioning' THEN 'failed' ELSE phase END,spec=json_set(spec,'$.last_error',?2,'$.phase',CASE WHEN phase='provisioning' THEN 'failed' ELSE phase END),fencing_token=?3 WHERE id=?1 AND fencing_token<=?3",
            params![receipt.workspace_id, error, fence],
        )?;
        let elapsed = (now() as i64 - receipt.accepted_at as i64).max(0);
        let changed = transaction.execute(
            "UPDATE lifecycle_operations SET status='failed',stage='failed',last_error=?2,updated_at=?3,timings=json_set(timings,'$.elapsedSeconds',?4),fencing_token=?5 WHERE operation_id=?1 AND fencing_token<=?5",
            params![operation_id, error, now() as i64, elapsed, fence],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("lifecycle operation fencing token is stale".into())
        );
        transaction.commit()?;
        Ok(None)
    }
    pub fn record_lifecycle_stage(
        &self,
        operation_id: &str,
        stage: &str,
        outcome: &str,
        elapsed: Option<f64>,
    ) -> Result<()> {
        // In place: a rewrite of the whole object could drop a supersededBy
        // recorded meanwhile.
        let timing = json!({"status":outcome,"elapsedSeconds":elapsed});
        let changed = self.connection.execute(
            "UPDATE lifecycle_operations SET stage=CASE WHEN status='superseded' THEN stage ELSE ?2 END,timings=json_set(timings,?6,json(?3)),updated_at=?4 WHERE operation_id=?1 AND fencing_token<=?5 AND ?5>=(SELECT fencing_token FROM lifecycle_owner WHERE singleton=1)",
            params![operation_id, format!("{stage} {outcome}"), timing.to_string(), now() as i64, self.fencing_token as i64, format!("$.stages.\"{stage}\"")],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("lifecycle operation fencing token is stale".into())
        );
        Ok(())
    }
    /// Where an operation's wait for its Pod went (ADM-100, `pod_wait`).
    pub fn record_pod_wait(&self, operation_id: &str, split: &Value) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        self.connection.execute(
            "UPDATE lifecycle_operations SET timings=json_set(timings,'$.podWait',json(?2)),updated_at=?3 WHERE operation_id=?1",
            params![operation_id, split.to_string(), now() as i64],
        )?;
        Ok(())
    }
    /// Shows what a running operation's stage is doing right now. Also marks
    /// the operation as alive: `updated_at` moves even when the text doesn't.
    pub fn show_lifecycle_stage(&self, operation_id: &str, stage: &str) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        self.connection.execute(
            "UPDATE lifecycle_operations SET stage=?2,updated_at=?3 WHERE operation_id=?1 AND status='running'",
            params![operation_id, stage, now() as i64],
        )?;
        Ok(())
    }
    /// The kind and stage of each workspace's running operation, by workspace ID.
    pub fn running_operations(
        &self,
    ) -> Result<std::collections::HashMap<String, (String, String)>> {
        let mut statement = self.connection.prepare(
            "SELECT workspace_id,kind,stage FROM lifecycle_operations WHERE status='running' AND stage IS NOT NULL ORDER BY rowid",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, (row.get(1)?, row.get(2)?)))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    pub fn record_workspace_error(&self, workspace_id: &str, error: &str) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        let raw: String = self.connection.query_row(
            "SELECT spec FROM workspaces WHERE id=?1",
            [workspace_id],
            |row| row.get(0),
        )?;
        let mut workspace: Workspace = serde_json::from_str(&raw)?;
        workspace.last_error = Some(error.to_owned());
        let changed = self.connection.execute(
            "UPDATE workspaces SET phase=CASE WHEN phase='provisioning' THEN 'failed' ELSE phase END,spec=json_set(spec,'$.last_error',?2,'$.phase',CASE WHEN phase='provisioning' THEN 'failed' ELSE phase END),fencing_token=?3 WHERE id=?1 AND fencing_token<=?3 AND ?3>=(SELECT fencing_token FROM lifecycle_owner WHERE singleton=1)",
            params![workspace_id, error, self.fencing_token as i64],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        Ok(())
    }
    pub fn bind_herdr_space(
        &mut self,
        workspace_id: &str,
        space_id: Option<&str>,
    ) -> Result<Workspace> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let raw: String = transaction
            .query_row(
                "SELECT spec FROM workspaces WHERE id=?1",
                [workspace_id],
                |row| row.get(0),
            )
            .with_context(|| format!("workspace not found: {workspace_id}"))?;
        let mut workspace: Workspace = serde_json::from_str(&raw)?;
        ensure!(
            workspace.phase != "deleting" && workspace.phase != "deleted",
            "workspace {} is being deleted",
            workspace.name
        );
        workspace.herdr_space = space_id.map(str::to_owned);
        let changed = transaction.execute(
            "UPDATE workspaces SET spec=?2,fencing_token=?3 WHERE id=?1 AND fencing_token<=?3",
            params![
                workspace.id,
                serde_json::to_string(&workspace)?,
                self.fencing_token as i64
            ],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        transaction.commit()?;
        Ok(workspace)
    }
    /// `adm rename` (ADM-86). Only the name changes: everything durable goes by
    /// the ID. Refused while an operation is at work, because its worker saves
    /// the whole record it read before and would put the old name back.
    pub fn rename_workspace(&mut self, workspace_id: &str, name: &str) -> Result<Workspace> {
        validate_name(name)?;
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let raw: String = transaction
            .query_row(
                "SELECT spec FROM workspaces WHERE id=?1 AND phase!='deleted'",
                [workspace_id],
                |row| row.get(0),
            )
            .optional()?
            .with_context(|| format!("workspace not found: {workspace_id}"))?;
        let mut workspace: Workspace = serde_json::from_str(&raw)?;
        let busy: Option<(String, String)> = transaction
            .query_row(
                "SELECT kind,operation_id FROM lifecycle_operations WHERE workspace_id=?1 AND status IN ('accepted','running','queued') ORDER BY rowid DESC LIMIT 1",
                [workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((kind, operation_id)) = busy {
            bail!(
                "workspace {} can't be renamed while its {kind} operation {operation_id} is unfinished; try again after it",
                workspace.name
            );
        }
        ensure!(
            matches!(
                workspace.phase.as_str(),
                "ready" | crate::workspace_power::STOPPED
            ),
            "workspace {} is {}; only a ready or stopped one can be renamed",
            workspace.name,
            workspace.phase
        );
        let taken: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE name=?1 AND id!=?2 AND phase!='deleted')",
            [name, workspace_id],
            |row| row.get(0),
        )?;
        ensure!(!taken, "workspace name {name} is already in use");
        workspace.name = name.to_owned();
        let changed = transaction.execute(
            "UPDATE workspaces SET name=?2,spec=?3,fencing_token=?4 WHERE id=?1 AND fencing_token<=?4",
            params![
                workspace.id,
                workspace.name,
                serde_json::to_string(&workspace)?,
                self.fencing_token as i64
            ],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        transaction.commit()?;
        Ok(workspace)
    }

    /// TASK-310: a ready workspace's new size, once `adm resize` applied it.
    pub fn set_workspace_size(
        &mut self,
        workspace_id: &str,
        cpu: &str,
        memory: &str,
    ) -> Result<Workspace> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let raw: String = transaction
            .query_row(
                "SELECT spec FROM workspaces WHERE id=?1",
                [workspace_id],
                |row| row.get(0),
            )
            .with_context(|| format!("workspace not found: {workspace_id}"))?;
        let mut workspace: Workspace = serde_json::from_str(&raw)?;
        ensure!(
            workspace.phase == "ready",
            "workspace {} is {}, not ready",
            workspace.name,
            workspace.phase
        );
        // A queued agent's Workload keeps its create-time size (ADM-172).
        if let Some(queue) = &mut workspace.queue {
            queue.cpu.get_or_insert_with(|| workspace.cpu.clone());
            queue.memory.get_or_insert_with(|| workspace.memory.clone());
        }
        workspace.cpu = cpu.to_owned();
        workspace.memory = memory.to_owned();
        let changed = transaction.execute(
            "UPDATE workspaces SET spec=?2,fencing_token=?3 WHERE id=?1 AND fencing_token<=?3",
            params![
                workspace.id,
                serde_json::to_string(&workspace)?,
                self.fencing_token as i64
            ],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        transaction.commit()?;
        Ok(workspace)
    }
    /// TASK-161: bot `bot_id` becomes the manager of coding agent
    /// `agent_id`, whose manager bot must be deleting or deleted. Checked and
    /// written in one transaction, so two bots adopting at once cannot both
    /// win. Adopting an agent the bot already manages changes nothing.
    pub fn adopt_agent(&mut self, agent_id: &str, bot_id: &str) -> Result<AgentAdoption> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        let load = |id: &str| -> Result<Option<Workspace>> {
            let raw: Option<String> = transaction
                .query_row("SELECT spec FROM workspaces WHERE id=?1", [id], |row| {
                    row.get(0)
                })
                .optional()?;
            raw.map(|raw| serde_json::from_str(&raw).map_err(Into::into))
                .transpose()
        };
        let refused = |status: u16, code: &'static str, message: String| {
            Ok(AgentAdoption::Refused {
                status,
                code,
                message,
            })
        };
        let Some(mut agent) = load(agent_id)? else {
            return refused(
                404,
                "WORKSPACE_NOT_FOUND",
                format!("no workspace has ID {agent_id}"),
            );
        };
        if agent.role != "coding" {
            return refused(
                403,
                "RUNTIME_FORBIDDEN",
                format!(
                    "runtime caller is not authorized for workspace {agent_id}: {} is a {}, and only coding agents can be adopted",
                    agent.name, agent.role
                ),
            );
        }
        if agent.phase == "deleting" || agent.phase == "deleted" {
            return refused(
                410,
                "WORKSPACE_UNAVAILABLE",
                format!("agent {} ({agent_id}) is deleting or deleted", agent.name),
            );
        }
        let Some(current) = agent.manager.clone() else {
            return refused(
                409,
                "AGENT_HAS_NO_MANAGER",
                format!(
                    "agent {} ({agent_id}) was created without a manager bot, so it has no messageManager tool to report with: only an agent whose manager bot was deleted can be adopted",
                    agent.name
                ),
            );
        };
        if current == bot_id {
            return Ok(AgentAdoption::Adopted(Box::new(agent)));
        }
        let manager = load(&current)?.with_context(|| {
            format!(
                "agent {}'s manager bot {current} is not in the workspace store",
                agent.name
            )
        })?;
        if manager.phase != "deleting" && manager.phase != "deleted" {
            return refused(
                409,
                "AGENT_MANAGER_ALIVE",
                format!(
                    "agent {} ({agent_id}) is managed by bot {} ({current}), which is not deleted: only an agent whose manager bot was deleted can be adopted. Ask that bot, or the operator, to hand it over",
                    agent.name, manager.name
                ),
            );
        }
        agent.previous_managers.push(current);
        agent.manager = Some(bot_id.to_owned());
        let changed = transaction.execute(
            "UPDATE workspaces SET spec=?2,fencing_token=?3 WHERE id=?1 AND fencing_token<=?3",
            params![
                agent.id,
                serde_json::to_string(&agent)?,
                self.fencing_token as i64
            ],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        transaction.commit()?;
        Ok(AgentAdoption::Adopted(Box::new(agent)))
    }
    pub fn insert(&self, w: &Workspace) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        self.connection
            .execute(
                "INSERT INTO workspaces(id,name,phase,spec,fencing_token) VALUES(?1,?2,?3,?4,?5)",
                params![
                    w.id,
                    w.name,
                    w.phase,
                    serde_json::to_string(w)?,
                    self.fencing_token as i64
                ],
            )
            .with_context(|| format!(
                "workspace name {} already exists; inspect it and deliberately destroy it before recreating",
                w.name
            ))?;
        Ok(())
    }
    pub fn save(&self, w: &Workspace) -> Result<()> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        let changed = self.connection.execute(
            "UPDATE workspaces SET phase=?2,spec=?3,fencing_token=?4 WHERE id=?1 AND fencing_token<=?4",
            params![w.id, w.phase, serde_json::to_string(w)?, self.fencing_token as i64],
        )?;
        ensure!(
            changed == 1,
            LifecycleOwnershipLost("workspace lifecycle fencing token is stale".into())
        );
        Ok(())
    }
    pub fn save_if_phase(&self, w: &Workspace, expected: &str) -> Result<bool> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        Ok(self.connection.execute(
            "UPDATE workspaces SET phase=?2,spec=?3,fencing_token=?5 WHERE id=?1 AND phase=?4 AND fencing_token<=?5",
            params![w.id, w.phase, serde_json::to_string(w)?, expected, self.fencing_token as i64],
        )? == 1)
    }
    pub fn list(&self, all: bool) -> Result<Vec<Workspace>> {
        let mut s = self.connection.prepare(if all {
            "SELECT spec FROM workspaces ORDER BY rowid"
        } else {
            "SELECT spec FROM workspaces WHERE phase!='deleted' ORDER BY rowid"
        })?;
        let rows = s.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }
    pub fn find(&self, name: &str) -> Result<Workspace> {
        let mut s=self.connection.prepare("SELECT spec FROM workspaces WHERE id=?1 OR name=?1 ORDER BY CASE WHEN phase='deleted' THEN 1 ELSE 0 END,rowid DESC LIMIT 1")?;
        let spec: String = s
            .query_row([name], |row| row.get(0))
            .with_context(|| format!("workspace not found: {name}"))?;
        Ok(serde_json::from_str(&spec)?)
    }
    pub fn active(&self, name: &str) -> Result<Workspace> {
        let w = self.find(name)?;
        ensure!(
            w.phase != "deleted" && w.phase != "deleting",
            "workspace {} has been deleted",
            w.name
        );
        Ok(w)
    }
}

pub fn kubectl(cli: &Cli, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    kubectl_with_timeout(cli, args, input, false, None)
}

pub fn kubectl_bounded(cli: &Cli, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    kubectl_with_timeout(cli, args, input, true, None)
}

/// How long `adm list` waits for one kubectl. `--request-timeout` limits a
/// request to the API and not the process, which a busy node can hold up for
/// longer (ADM-315).
const LIST_READ_LIMIT: Duration = Duration::from_secs(5);

/// `kubectl_bounded` for what a list of workspaces reads: ended after
/// `LIST_READ_LIMIT`.
pub fn kubectl_for_list(cli: &Cli, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    kubectl_with_timeout(cli, args, input, true, Some(LIST_READ_LIMIT))
}

/// The output of a child with piped stdout and stderr, or None when it was
/// still running after `limit` and has been killed.
fn output_within(mut child: Child, limit: Duration) -> Result<Option<Output>> {
    fn read(mut pipe: impl Read, _open: mpsc::Sender<()>) -> std::io::Result<Vec<u8>> {
        let mut bytes = Vec::new();
        pipe.read_to_end(&mut bytes)?;
        Ok(bytes)
    }
    let (stdout, stderr) = (child.stdout.take().unwrap(), child.stderr.take().unwrap());
    // Nothing is ever sent: the channel closes when both pipes have ended.
    let (open, ended) = mpsc::channel();
    let also_open = open.clone();
    let stdout = thread::spawn(move || read(stdout, open));
    let stderr = thread::spawn(move || read(stderr, also_open));
    if ended.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
        child.kill()?;
        child.wait()?;
        return Ok(None);
    }
    Ok(Some(Output {
        status: child.wait()?,
        stdout: stdout.join().expect("read kubectl's stdout")?,
        stderr: stderr.join().expect("read kubectl's stderr")?,
    }))
}

fn kubectl_with_timeout(
    cli: &Cli,
    args: &[&str],
    input: Option<&[u8]>,
    bounded: bool,
    limit: Option<Duration>,
) -> Result<Vec<u8>> {
    cli.check_lifecycle_fence()?;
    let mut command = cli.kubectl_command()?;
    command.args(args);
    if bounded
        && !args
            .iter()
            .any(|argument| argument.starts_with("--request-timeout="))
    {
        command.arg("--request-timeout=1s");
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    if input.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    let mut child = command
        .spawn()
        .context("start kubectl; install it or select --kubectl")?;
    if let Some(input) = input {
        child.stdin.take().unwrap().write_all(input)?;
    }
    let display_args = args
        .iter()
        .map(|argument| {
            if argument.contains('\n') {
                "<multiline argument omitted>"
            } else {
                argument
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    let output = match limit {
        None => child.wait_with_output()?,
        Some(limit) => output_within(child, limit)?.with_context(|| {
            format!(
                "kubectl {display_args}: gave no answer within {} s",
                limit.as_secs()
            )
        })?,
    };
    ensure!(
        output.status.success(),
        "kubectl {}: {}",
        display_args,
        String::from_utf8_lossy(&output.stderr).trim()
    );
    cli.check_lifecycle_fence()?;
    Ok(output.stdout)
}

/// Rootless dockerd for coding workspaces' Docker engine Pod. Pinned by
/// digest like the other upstream binaries the images carry.
pub const DOCKER_ENGINE_IMAGE: &str = "docker.io/library/docker:29.9.3-dind-rootless@sha256:e3d0fa70055956693134873845b743bbe35b5199c68a52347032ae3e5dbac9a0";
pub const DOCKER_SOCKET: &str = "unix:///workspace/.adm/docker/docker.sock";

/// The engine's labels deliberately omit `adm.dev/workspace-id` and
/// `adm.dev/role`: every workspace Pod lookup keys on those, and the engine
/// must never be taken for the workspace runtime.
fn docker_engine_labels(w: &Workspace) -> Value {
    json!({"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/docker-engine-of":w.id})
}

/// Subordinate IDs of the engine's `rootless` user (1000, container root). A
/// user-namespaced Pod has exactly IDs 0-65535: 1001-65535, then 1-999, map
/// container UIDs 1-65534, so images with files owned by nobody (65534) unpack;
/// the Pod's root (0) is never mapped. One range stopped at UID 64535 and every
/// such image failed with "failed to Lchown ... invalid argument" (2026-12-03).
const DOCKER_ENGINE_SUBIDS: &str = "rootless:1001:64535\nrootless:1:999\n";

/// The Docker engine of a coding workspace: rootless dockerd in its own
/// user-namespaced Pod (`hostUsers: false`), so its privilege, and anything a
/// container breaks out to, maps to an unprivileged range on the node. It has
/// no Kubernetes or lifecycle token and no repository bases; it shares only
/// the private work volume, on the workspace Pod's node (RWO), and serves the
/// dev container over a socket on that volume. The workspace Pod itself
/// cannot be user-namespaced: the NFS repository bases refuse idmapped mounts.
/// Where a Pod's scratch disk is mounted: one Longhorn copy on the Pod's own
/// node, created and deleted with the Pod, for data that can be rebuilt
/// (TASK-87). Full is an ordinary ENOSPC, never an eviction.
pub const SCRATCH_MOUNT: &str = "/var/lib/adm-scratch";
const SCRATCH_SIZE: &str = "16Gi";
const DOCKER_DATA_ROOT: &str = "/var/lib/adm-scratch/docker";
/// The cluster image cache (TASK-171), a Docker Hub pull-through registry in
/// the lifecycle namespace (`deploy/lifecycle/control-plane.yaml`).
pub const IMAGE_CACHE_NAME: &str = "adm-image-cache";
const IMAGE_CACHE_PORT: u16 = 5000;

/// BuildKit's own GC keeps build cache well under the 16Gi scratch disk.
/// Docker Hub pulls go through the cluster image cache (plain HTTP inside the
/// cluster, so it is also an insecure registry).
fn docker_engine_config(lifecycle_namespace: &str) -> String {
    let cache =
        format!("{IMAGE_CACHE_NAME}.{lifecycle_namespace}.svc.cluster.local:{IMAGE_CACHE_PORT}");
    json!({
        "builder":{"gc":{"enabled":true,"defaultReservedSpace":"2GB","defaultMaxUsedSpace":"8GB","defaultMinFreeSpace":"2GB"}},
        "registry-mirrors":[format!("http://{cache}")],
        "insecure-registries":[cache],
    })
    .to_string()
}

fn scratch_volume(labels: &Value) -> Value {
    json!({"name":"scratch","ephemeral":{"volumeClaimTemplate":{"metadata":{"labels":labels},"spec":{"accessModes":["ReadWriteOnce"],"storageClassName":crate::longhorn_storage::SCRATCH_STORAGE_CLASS,"resources":{"requests":{"storage":SCRATCH_SIZE}}}}}})
}

fn docker_engine_items(w: &Workspace, lifecycle_namespace: &str) -> Vec<Value> {
    let labels = docker_engine_labels(w);
    let workspace_selector = json!({"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/workspace-id":w.id,"adm.dev/role":"coding"});
    let ids = json!({"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"docker-engine-ids","namespace":w.namespace,"labels":labels},"data":{"subid":DOCKER_ENGINE_SUBIDS,"daemon.json":docker_engine_config(lifecycle_namespace)}});
    let socket_check = json!({"exec":{"command":["docker",format!("--host={DOCKER_SOCKET}"),"version"]},"periodSeconds":5});
    // A fresh scratch filesystem is owned by root; rootless dockerd is 1000.
    let prepare = json!({"name":"prepare","image":DOCKER_ENGINE_IMAGE,"imagePullPolicy":"IfNotPresent","resources":init_resources(),"command":["sh","-euc",format!("mkdir -p /workspace/.adm/docker {DOCKER_DATA_ROOT} {SCRATCH_MOUNT}/home && chown 1000:1000 /workspace/.adm/docker {DOCKER_DATA_ROOT} {SCRATCH_MOUNT}/home")],"securityContext":{"runAsUser":0},"volumeMounts":[{"name":"work","mountPath":"/workspace"},{"name":"scratch","mountPath":SCRATCH_MOUNT}]});
    let docker = json!({"name":"docker","image":DOCKER_ENGINE_IMAGE,"imagePullPolicy":"IfNotPresent",
        "args":["dockerd",format!("--host={DOCKER_SOCKET}"),format!("--data-root={DOCKER_DATA_ROOT}"),"--config-file=/etc/adm-docker/daemon.json"],
        "env":[{"name":"DOCKER_TLS_CERTDIR","value":""}],
        "securityContext":{"privileged":true,"procMount":"Unmasked","runAsUser":1000,"runAsGroup":1000},
        // Limits from the namespace's LimitRange, the workspace's size (TASK-310).
        "resources":{"requests":{"cpu":"50m","memory":"128Mi"}},
        "resizePolicy":IN_PLACE_RESIZE.clone(),
        "readinessProbe":socket_check,
        "volumeMounts":[
            {"name":"work","mountPath":"/workspace"},
            {"name":"scratch","mountPath":SCRATCH_MOUNT},
            {"name":"ids","mountPath":"/etc/adm-docker/daemon.json","subPath":"daemon.json","readOnly":true},
            {"name":"ids","mountPath":"/etc/subuid","subPath":"subid","readOnly":true},
            {"name":"ids","mountPath":"/etc/subgid","subPath":"subid","readOnly":true},
            {"name":"scratch","mountPath":"/home/rootless","subPath":"home"}]});
    let deployment = json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"docker","namespace":w.namespace,"labels":labels},"spec":{"replicas":replicas(w),"strategy":{"type":"Recreate"},"selector":{"matchLabels":labels},"template":{"metadata":{"labels":labels},"spec":{
        "hostUsers":false,"automountServiceAccountToken":false,"enableServiceLinks":false,"terminationGracePeriodSeconds":30,
        "affinity":{"podAffinity":{"requiredDuringSchedulingIgnoredDuringExecution":[{"labelSelector":{"matchLabels":workspace_selector},"topologyKey":"kubernetes.io/hostname"}]}},
        "initContainers":[prepare],"containers":[docker],
        "volumes":[{"name":"work","persistentVolumeClaim":{"claimName":"work"}},scratch_volume(&labels),{"name":"ids","configMap":{"name":"docker-engine-ids"}}]}}}});
    // Headless, so docker:PORT reaches any port a container publishes.
    let service = json!({"apiVersion":"v1","kind":"Service","metadata":{"name":"docker","namespace":w.namespace,"labels":labels},"spec":{"clusterIP":"None","selector":labels}});
    let ingress = json!({"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":{"name":"docker-engine","namespace":w.namespace,"labels":labels},"spec":{"podSelector":{"matchLabels":labels},"policyTypes":["Ingress"],"ingress":[{"from":[{"podSelector":{"matchLabels":workspace_selector}}]}]}});
    let egress = json!({"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":{"name":"docker-engine-egress","namespace":w.namespace,"labels":labels},"spec":{"podSelector":{"matchLabels":workspace_selector},"policyTypes":["Egress"],"egress":[{"to":[{"podSelector":{"matchLabels":labels}}]}]}});
    vec![ids, deployment, service, ingress, egress]
}

const BROWSER_PORT: u16 = 8931;
const BROWSER_URL: &str = "http://browser:8931/mcp";

/// The browser Pod's labels deliberately omit `adm.dev/workspace-id` and
/// `adm.dev/role`: every workspace Pod lookup keys on those, and the browser
/// must never be taken for the bot runtime (`docker_engine_labels`).
fn browser_labels(w: &Workspace) -> Value {
    json!({"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/browser-of":w.id})
}

/// What a bot's browser Pod may talk to (ADM-404): ingress only from the bot's
/// own Pod on port 8931; egress only DNS in kube-system and TCP 80/443 to the
/// public internet (private ranges and the cluster's own addresses closed,
/// never `egress-allowed-cidrs` or the Kubernetes API). Re-applied by
/// `workspace_egress::apply` whenever the cluster's addresses change.
pub(crate) fn browser_isolation_policy(
    w: &Workspace,
    egress_policy: &crate::workspace_egress::EgressPolicy,
) -> Value {
    let browser = browser_labels(w);
    let bot = labels(w);
    let mut public_web = egress_policy.public_internet_rule();
    public_web["ports"] = json!([{"protocol":"TCP","port":80},{"protocol":"TCP","port":443}]);
    json!({
        "apiVersion":"networking.k8s.io/v1",
        "kind":"NetworkPolicy",
        "metadata":{"name":"browser-isolation","namespace":w.namespace,"labels":browser},
        "spec":{
            "podSelector":{"matchLabels":browser},
            "policyTypes":["Ingress","Egress"],
            "ingress":[{
                "from":[{"podSelector":{"matchLabels":bot}}],
                "ports":[{"protocol":"TCP","port":BROWSER_PORT}],
            }],
            "egress":[
                {
                    "to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"kube-system"}}}],
                    "ports":[{"protocol":"UDP","port":53},{"protocol":"TCP","port":53}],
                },
                public_web,
            ],
        },
    })
}

/// A bot's separate browser Pod (`adm create --role bot --browser`, ADM-404):
/// unprivileged, user-namespaced, no volumes, no ServiceAccount token, no ADM
/// environment or Secrets, running `adm-browser-mcp --serve 8931 browser`.
/// Names its own requests and limits so LimitRange `workspace-size` and
/// `adm resize` leave it alone.
fn browser_items(
    w: &Workspace,
    browser_image: &str,
    egress_policy: &crate::workspace_egress::EgressPolicy,
) -> Vec<Value> {
    let browser = browser_labels(w);
    let bot = labels(w);
    let container = json!({
        "name":"browser",
        "image":browser_image,
        "imagePullPolicy":"IfNotPresent",
        "command":["/usr/bin/tini","--","/usr/local/bin/adm-browser-mcp","/tmp/browser","--serve","8931","browser"],
        "ports":[{"name":"http","containerPort":BROWSER_PORT}],
        "securityContext":{
            "runAsUser":1000,
            "runAsGroup":1000,
            "runAsNonRoot":true,
            "allowPrivilegeEscalation":false,
            "capabilities":{"drop":["ALL"]},
            "seccompProfile":{"type":"RuntimeDefault"},
        },
        "resources":{
            "requests":{"cpu":"50m","memory":"128Mi"},
            "limits":{"cpu":"1","memory":"1536Mi","ephemeral-storage":"2Gi"},
        },
        "readinessProbe":{"tcpSocket":{"port":BROWSER_PORT},"periodSeconds":2},
    });
    let deployment = json!({
        "apiVersion":"apps/v1",
        "kind":"Deployment",
        "metadata":{"name":"browser","namespace":w.namespace,"labels":browser},
        "spec":{
            "replicas":replicas(w),
            "strategy":{"type":"Recreate"},
            "selector":{"matchLabels":browser},
            "template":{
                "metadata":{"labels":browser},
                "spec":{
                    "hostUsers":false,
                    "automountServiceAccountToken":false,
                    "enableServiceLinks":false,
                    "terminationGracePeriodSeconds":30,
                    "containers":[container],
                },
            },
        },
    });
    let service = json!({
        "apiVersion":"v1",
        "kind":"Service",
        "metadata":{"name":"browser","namespace":w.namespace,"labels":browser},
        "spec":{
            "selector":browser,
            "ports":[{"name":"http","port":BROWSER_PORT,"targetPort":BROWSER_PORT}],
        },
    });
    let isolation = browser_isolation_policy(w, egress_policy);
    let access = json!({
        "apiVersion":"networking.k8s.io/v1",
        "kind":"NetworkPolicy",
        "metadata":{"name":"browser-access","namespace":w.namespace,"labels":browser},
        "spec":{
            "podSelector":{"matchLabels":bot},
            "policyTypes":["Egress"],
            "egress":[{
                "to":[{"podSelector":{"matchLabels":browser}}],
                "ports":[{"protocol":"TCP","port":BROWSER_PORT}],
            }],
        },
    });
    vec![isolation, access, deployment, service]
}

pub(crate) fn labels(w: &Workspace) -> Value {
    json!({"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/workspace-id":w.id,"adm.dev/role":w.role})
}
/// A workspace's size (TASK-310): the LimitRange `workspace-size` in its
/// namespace gives the agent's container and the Docker engine's, which name
/// no limits, the workspace's `--cpu`/`--memory` limits and TASK-251's
/// requests. Pods are admitted with whatever it says then, so `adm resize`
/// changes it (no rollout) and resizes the running Pods in place, and every
/// later Pod (failover, eviction, `adm update-workspace`) gets the new size.
/// Every other container names its own requests and limits, so the
/// LimitRange never sizes it.
pub(crate) fn workspace_size_limit_range(w: &Workspace) -> Value {
    json!({"apiVersion":"v1","kind":"LimitRange","metadata":metadata(w,WORKSPACE_SIZE),"spec":{"limits":[{
        "type":"Container",
        "default":{"cpu":w.cpu,"memory":w.memory},
        "defaultRequest":workspace_requests(w)}]}})
}

pub(crate) const WORKSPACE_SIZE: &str = "workspace-size";

/// The `/repos` sidecar's own limits, explicit so the LimitRange never sizes it.
pub(crate) const REPOSITORIES_CPU_LIMIT: &str = "2";
pub(crate) const REPOSITORIES_MEMORY_LIMIT: &str = "512Mi";

/// The containers the LimitRange sizes resize in place, never restarting.
static IN_PLACE_RESIZE: std::sync::LazyLock<Value> = std::sync::LazyLock::new(
    || json!([{"resourceName":"cpu","restartPolicy":"NotRequired"},{"resourceName":"memory","restartPolicy":"NotRequired"}]),
);

/// Init containers' own small requests and limits (TASK-310): without them
/// the LimitRange would give them the workspace's, and an init container's
/// request counts toward where its Pod fits.
fn init_resources() -> Value {
    json!({"requests":{"cpu":"50m","memory":"64Mi"},"limits":{"cpu":"1","memory":"512Mi"}})
}

/// What a workspace's main container reserves (TASK-251). The scheduler
/// places Pods by requests, so tiny ones let busy workspaces pile onto a few
/// nodes. A coding workspace reserves 500m / 1Gi, never more than its own
/// limit; bots are mostly idle and keep small requests.
pub(crate) fn workspace_requests(w: &Workspace) -> Value {
    if w.role != "coding" {
        return json!({"cpu":"100m","memory":"128Mi"});
    }
    json!({
        "cpu": capped_request("500m", &w.cpu),
        "memory": capped_request("1Gi", &w.memory),
    })
}

/// `wanted`, or `limit` when the limit is smaller (a request above its limit
/// is refused). A limit that isn't a plain quantity is left to Kubernetes to
/// judge, with the wanted request.
fn capped_request(wanted: &str, limit: &str) -> String {
    match (kubernetes_quantity(wanted), kubernetes_quantity(limit)) {
        (Some(wanted_value), Some(limit_value)) if limit_value < wanted_value => limit.to_string(),
        _ => wanted.to_string(),
    }
}

/// A Kubernetes resource quantity in base units (cores, bytes):
/// `250m`, `0.5`, `2`, `512Mi`, `1G`, `1e9`.
pub(crate) fn kubernetes_quantity(text: &str) -> Option<f64> {
    let text = text.trim();
    let suffixes: [(&str, f64); 14] = [
        ("Ki", 1024f64),
        ("Mi", 1024f64.powi(2)),
        ("Gi", 1024f64.powi(3)),
        ("Ti", 1024f64.powi(4)),
        ("Pi", 1024f64.powi(5)),
        ("Ei", 1024f64.powi(6)),
        ("n", 1e-9),
        ("u", 1e-6),
        ("m", 1e-3),
        ("k", 1e3),
        ("M", 1e6),
        ("G", 1e9),
        ("T", 1e12),
        ("P", 1e15),
    ];
    let (number, scale) = suffixes
        .iter()
        .find_map(|(suffix, scale)| text.strip_suffix(suffix).map(|number| (number, *scale)))
        .or_else(|| text.strip_suffix('E').map(|number| (number, 1e18)))
        .unwrap_or((text, 1.0));
    let value: f64 = number.parse().ok()?;
    (value.is_finite() && value >= 0.0).then_some(value * scale)
}

/// Every workspace Pod softly avoids nodes that already run others of its
/// role, so equal nodes fill evenly with coding agents (TASK-251) however the
/// bots, which are mostly idle, are placed (ADM-249). Each workspace has
/// its own namespace and topologySpreadConstraints only count Pods in the
/// incoming Pod's namespace, so this is a podAntiAffinity term over every
/// ADM namespace. Weight 1: the scheduler normalizes the score across nodes,
/// so the weight only matters against the engine-node preference (100).
fn workspace_spread_term(w: &Workspace) -> Value {
    json!({"weight":1,"podAffinityTerm":{
        "labelSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/role":w.role}},
        "namespaceSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY}},
        "topologyKey":"kubernetes.io/hostname"}})
}

fn metadata(w: &Workspace, name: &str) -> Value {
    json!({"name":name,"namespace":w.namespace,"labels":labels(w)})
}

fn lifecycle_namespace() -> Result<String> {
    let lifecycle_namespace =
        std::env::var("ADM_LIFECYCLE_NAMESPACE").unwrap_or_else(|_| "adm-system".to_owned());
    ensure!(
        !lifecycle_namespace.is_empty()
            && lifecycle_namespace.len() <= 63
            && lifecycle_namespace
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
            && lifecycle_namespace
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            && lifecycle_namespace
                .as_bytes()
                .last()
                .is_some_and(u8::is_ascii_alphanumeric),
        "ADM_LIFECYCLE_NAMESPACE must be a lowercase Kubernetes namespace name"
    );
    Ok(lifecycle_namespace)
}

/// Whom the workspace's Pods may talk to: the lifecycle, DNS, the image cache
/// or the agents, and what `egress` allows outside the cluster.
pub(crate) fn isolation_policy(
    w: &Workspace,
    egress_policy: &crate::workspace_egress::EgressPolicy,
) -> Result<Value> {
    let lifecycle_namespace = lifecycle_namespace()?;
    let mut ingress = vec![
        json!({"from":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":lifecycle_namespace}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":"adm-lifecycle"}}}],"ports":[{"protocol":"TCP","port":7432}]}),
    ];
    let mut egress = vec![
        json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"kube-system"}}}],"ports":[{"protocol":"UDP","port":53},{"protocol":"TCP","port":53}]}),
        json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":lifecycle_namespace}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":"adm-lifecycle"}}}],"ports":[{"protocol":"TCP","port":7433}]}),
    ];
    egress.extend(egress_policy.rules(&w.id));
    if w.role == "coding" {
        // The Docker engine pulls Docker Hub images through the image cache.
        egress.push(json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":lifecycle_namespace}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":IMAGE_CACHE_NAME}}}],"ports":[{"protocol":"TCP","port":IMAGE_CACHE_PORT}]}));
        if crate::is_agy(w) {
            egress.push(json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":lifecycle_namespace}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":AGY_GATEWAY_NAME}}}],"ports":[{"protocol":"TCP","port":AGY_GATEWAY_PORT}]}));
        }
        ingress.push(json!({"from":[{"namespaceSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/role":"bot"}},"podSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/role":"bot"}}}],"ports":[{"protocol":"TCP","port":7432}]}));
    } else if !w.no_control {
        egress.push(json!({"to":[{"namespaceSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/role":"coding"}},"podSelector":{"matchLabels":{"app.kubernetes.io/managed-by":MANAGED_BY,"adm.dev/role":"coding"}}}],"ports":[{"protocol":"TCP","port":7432}]}));
    }
    // NetworkPolicies only add up, so for a bot with a browser Pod, keep
    // workspace-isolation off the browser Pod (ADM-404); every other workspace
    // keeps `{}` unchanged.
    let pod_selector = if w.browser_image.is_some() {
        json!({"matchExpressions":[{"key":"adm.dev/browser-of","operator":"DoesNotExist"}]})
    } else {
        json!({})
    };
    Ok(
        json!({"apiVersion":"networking.k8s.io/v1","kind":"NetworkPolicy","metadata":metadata(w,"workspace-isolation"),"spec":{"podSelector":pod_selector,"policyTypes":["Ingress","Egress"],"ingress":ingress,"egress":egress}}),
    )
}

pub(crate) fn manifest(
    w: &Workspace,
    egress_policy: &crate::workspace_egress::EgressPolicy,
) -> Result<Value> {
    let lifecycle_namespace = lifecycle_namespace()?;
    let labels = labels(w);
    let namespace = json!({"apiVersion":"v1","kind":"Namespace","metadata":{"name":w.namespace,"labels":labels}});
    // Before the Deployments: every Pod is admitted with its limits.
    let mut items = vec![
        namespace,
        json!({"apiVersion":"v1","kind":"ServiceAccount","metadata":metadata(w,"adm-runtime"),"automountServiceAccountToken":false}),
        workspace_size_limit_range(w),
    ];
    let claim = json!({"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":metadata(w,"work"),"spec":{"accessModes":["ReadWriteOnce"],"storageClassName":w.storage_class,"resources":{"requests":{"storage":w.storage_size}}}});
    let mut workspace_config = json!({
        "id":w.id,
        "name":w.name,
        "role":w.role,
        "environment":"pod",
        "model":w.model,
        "repositories":w.repositories,
    });
    workspace_config["localRoot"] = json!("/workspace");
    workspace_config["cwd"] = json!(agent_working_directory(w));
    if w.role == "coding"
        && let Some(manager) = &w.manager
    {
        workspace_config["manager"] = json!(manager);
    }
    // Coding agents and bots alike run one harness (TASK-255); Pi is the
    // runner's default and is never written. With none (TASK-268) the runner
    // opens no agent.
    if let Some(
        harness @ (crate::claude_agents::CLAUDE_HARNESS
        | crate::claude_agents::AGY_HARNESS
        | crate::claude_agents::NO_AGENT_HARNESS),
    ) = w.harness.as_deref()
    {
        workspace_config["harness"] = json!(harness);
    }
    if let Some(effort) = &w.effort {
        workspace_config["effort"] = json!(effort);
    }
    // For what the bot is told and shown; the lifecycle reads the record.
    if w.no_control {
        workspace_config["noControl"] = json!(true);
    }
    if w.browser_image.is_some() {
        workspace_config["browserUrl"] = json!(BROWSER_URL);
    }
    // Its first message says who it is (ADM-386).
    if w.own_connector.is_some() {
        workspace_config["onboarding"] = json!(false);
    }
    if !w.hidden_tools.is_empty() {
        workspace_config["hiddenTools"] = json!(w.hidden_tools);
    }
    let runtime_config = json!({"apiVersion":"v1","kind":"ConfigMap","metadata":metadata(w,"workspace-runtime"),"data":{"workspace.json":serde_json::to_string(&workspace_config)?}});
    let service = json!({"apiVersion":"v1","kind":"Service","metadata":metadata(w,"workspace"),"spec":{"selector":labels,"ports":[{"name":"http","port":7432,"targetPort":7432}]}});
    let is_agy_coding = w.role == "coding" && crate::is_agy(w);
    let mut mounts = vec![
        json!({"name":"work","mountPath":"/workspace","mountPropagation":"HostToContainer"}),
        // On the scratch disk, not an emptyDir: `kubectl drain` refuses a node
        // whose Pods have one (ADM-126).
        json!({"name":"scratch","mountPath":"/dev/shm","subPath":"shm"}),
        json!({"name":"runtime-config","mountPath":"/run/adm","readOnly":true}),
        json!({"name":"runtime-token","mountPath":"/var/run/secrets/kubernetes.io/serviceaccount","readOnly":true}),
        json!({"name":"scratch","mountPath":SCRATCH_MOUNT}),
    ];
    let mut volumes = vec![
        json!({"name":"work","persistentVolumeClaim":{"claimName":"work"}}),
        scratch_volume(&labels),
        json!({"name":"runtime-config","configMap":{"name":"workspace-runtime","items":[{"key":"workspace.json","path":"workspace.json"}]}}),
        json!({"name":"runtime-token","projected":{"sources":[{"serviceAccountToken":{"audience":"adm-lifecycle","expirationSeconds":3600,"path":"token"}}]}}),
    ];
    if is_agy_coding {
        mounts.push(
            json!({"name":"agy-gateway-token","mountPath":AGY_GATEWAY_TOKEN_MOUNT,"readOnly":true}),
        );
        volumes.push(json!({"name":"agy-gateway-token","projected":{"sources":[{"serviceAccountToken":{"audience":AGY_GATEWAY_NAME,"expirationSeconds":3600,"path":"token"}}]}}));
    }
    // workingDir is never /repos: runc (root) cannot stat the sidecar's UID 1000 FUSE catalog there.
    let mut dev = json!({"name":workspace_container_name(&w.role),"image":w.image,"imagePullPolicy":"IfNotPresent","workingDir":"/workspace","ports":[{"name":"http","containerPort":7432}],"securityContext":workspace_security_context(),"resizePolicy":IN_PLACE_RESIZE.clone(),"volumeMounts":mounts,"readinessProbe":{"httpGet":{"path":"/ready","port":7432},"periodSeconds":1,"failureThreshold":6},"livenessProbe":{"httpGet":{"path":"/health","port":7432},"initialDelaySeconds":10,"periodSeconds":10,"failureThreshold":3}});
    let lifecycle_url =
        format!("http://adm-lifecycle.{lifecycle_namespace}.svc.cluster.local:7433");
    dev["env"] = json!([
        {"name":"ADM_LIFECYCLE_URL","value":lifecycle_url},
        {"name":"ADM_POD_UID","valueFrom":{"fieldRef":{"fieldPath":"metadata.uid"}}}
    ]);
    if let Some(timezone) = &w.timezone {
        dev["env"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":"TZ","value":timezone}));
    }
    // Outside-service endpoints the lifecycle was given (only the CI cluster's
    // fakes, tests/cluster): the workspace's helpers and Claude follow them.
    for name in OUTSIDE_SERVICE_ENDPOINTS {
        if let Ok(value) = std::env::var(name) {
            dev["env"]
                .as_array_mut()
                .unwrap()
                .push(json!({"name":name,"value":value}));
        }
    }
    if w.role == "coding" {
        let env = dev["env"].as_array_mut().unwrap();
        env.push(json!({"name":"DOCKER_HOST","value":DOCKER_SOCKET}));
        // Testcontainers otherwise looks for published ports on localhost.
        env.push(json!({"name":"TESTCONTAINERS_HOST_OVERRIDE","value":"docker"}));
        // The project's scripts/dejavu compares this with the repo's .dev-image.
        env.push(json!({"name":"DEV_IMAGE","value":w.image}));
        if is_agy_coding {
            let agy_gateway_url = format!(
                "http://{AGY_GATEWAY_NAME}.{lifecycle_namespace}.svc.cluster.local:{AGY_GATEWAY_PORT}"
            );
            env.push(json!({"name":"ADM_AGY_GATEWAY_URL","value":agy_gateway_url}));
            env.push(json!({"name":"ADM_AGY_GATEWAY_TOKEN_FILE","value":AGY_GATEWAY_TOKEN_FILE}));
        }
    }
    for reference in &w.credential_env {
        dev["env"].as_array_mut().unwrap().push(json!({"name":reference.name,"valueFrom":{"secretKeyRef":{"name":reference.secret_name,"key":reference.key}}}));
    }
    let mut sidecar_mounts = vec![
        json!({"name":"work","mountPath":"/workspace","mountPropagation":"Bidirectional"}),
        json!({"name":"runtime-token","mountPath":"/var/run/secrets/kubernetes.io/serviceaccount","readOnly":true}),
    ];
    let mut bases_items = Vec::new();
    if let (true, Some(bases)) = (w.repositories, &w.repository_bases) {
        // The lifecycle's ReadWriteMany bases volume, seen read-only through a
        // static PersistentVolume, since a claim cannot cross namespaces.
        let name = repository_bases_volume_name(w);
        bases_items.push(json!({"apiVersion":"v1","kind":"PersistentVolume","metadata":{"name":name,"labels":labels},"spec":{"capacity":{"storage":"1Gi"},"accessModes":["ReadOnlyMany"],"persistentVolumeReclaimPolicy":"Retain","storageClassName":"","claimRef":{"namespace":w.namespace,"name":"repository-bases"},"csi":{"driver":bases.driver,"volumeHandle":bases.volume_handle,"readOnly":true,"volumeAttributes":{"share":"true"}}}}));
        bases_items.push(json!({"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":metadata(w,"repository-bases"),"spec":{"accessModes":["ReadOnlyMany"],"storageClassName":"","volumeName":name,"resources":{"requests":{"storage":"1Gi"}}}}));
        volumes.push(json!({"name":"repository-bases","persistentVolumeClaim":{"claimName":"repository-bases","readOnly":true}}));
        let mount = json!({"name":"repository-bases","mountPath":crate::repo_registry::REPOSITORY_BASES_MOUNT,"readOnly":true});
        dev["volumeMounts"]
            .as_array_mut()
            .unwrap()
            .push(mount.clone());
        sidecar_mounts.push(mount);
    }
    let mut containers = vec![dev];
    if w.repositories {
        // Paths git ignores in /repos checkouts (node_modules, build output,
        // .env) live on the scratch disk, wiped with the Pod (TASK-81,
        // TASK-87). adm-init-workspace makes the folder UID 1000's.
        sidecar_mounts
            .push(json!({"name":"scratch","mountPath":IGNORED_PATHS_MOUNT,"subPath":"ignored"}));
        containers.push(json!({"name":"repositories","image":w.repositories_image,"imagePullPolicy":"IfNotPresent","command":["/usr/local/bin/adm-repositories","serve","--state","/workspace/.adm/repositories","--git-root","/workspace/.adm/git","--views","/workspace/.adm/views","--mount","/workspace/.adm/catalog","--ignored",IGNORED_PATHS_MOUNT,"--uid","1000","--gid","1000","--artifact-fs","/usr/local/bin/artifact-fs"],"securityContext":{"privileged":true,"runAsUser":1000,"runAsGroup":1000,"runAsNonRoot":true},"env":[{"name":"ADM_LIFECYCLE_URL","value":lifecycle_url}],"resources":{"requests":{"cpu":"50m","memory":"128Mi"},"limits":{"cpu":REPOSITORIES_CPU_LIMIT,"memory":REPOSITORIES_MEMORY_LIMIT}},"volumeMounts":sidecar_mounts}));
    }
    // The /dev/shm folder is made here, not by the image's script: a start
    // applies this manifest with the images a workspace recorded last, and an
    // older one would leave the folder to the kubelet, closed to UID 1000.
    let prepare = format!(
        "mkdir -p {SCRATCH_MOUNT}/shm && chmod 1777 {SCRATCH_MOUNT}/shm && exec /usr/local/bin/adm-init-workspace {}",
        if w.repositories {
            "repositories"
        } else {
            "plain"
        }
    );
    let init = json!({"name":"initialize","image":w.workspace_image,"imagePullPolicy":"IfNotPresent","resources":init_resources(),"command":["sh","-euc",prepare],"securityContext":{"runAsUser":0},"volumeMounts":[{"name":"work","mountPath":"/workspace"},{"name":"scratch","mountPath":SCRATCH_MOUNT}]});
    // ~ lives on the volume, so an agent's work outside /repos (a bot's, all
    // of it) survives a container restart. The first start copies the image's
    // own home (dotfiles, the .zshrc link, a custom image's additions) there,
    // through a temporary name so an interrupted copy is redone.
    let init_containers = vec![
        init,
        json!({"name":"home","image":w.image,"imagePullPolicy":"IfNotPresent","resources":init_resources(),"command":["sh","-euc",WORKSPACE_HOME_SEED],"securityContext":workspace_security_context(),"volumeMounts":[{"name":"work","mountPath":"/workspace"}]}),
    ];
    containers[0]["volumeMounts"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"work","mountPath":WORKSPACE_HOME,"subPath":"home"}));
    // TASK-176: the node's shared cache folder, for coding workspaces only;
    // the root init container makes it UID 1000's.
    let mut init_containers = init_containers;
    if w.role == "coding" {
        volumes.push(crate::node_cache::host_volume());
        for container in [&mut containers[0], &mut init_containers[0]] {
            container["volumeMounts"]
                .as_array_mut()
                .unwrap()
                .push(crate::node_cache::mount());
        }
    } else {
        containers[0]["volumeMounts"]
            .as_array_mut()
            .unwrap()
            .push(crate::node_cache::bot_mount());
    }
    let mut pod_labels = labels.clone();
    if is_agy_coding {
        pod_labels["adm.dev/harness"] = json!(crate::claude_agents::AGY_HARNESS);
    }
    let deployment = json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":metadata(w,"workspace"),"spec":{"replicas":replicas(w),"progressDeadlineSeconds":crate::pod_wait::PROGRESS_DEADLINE_SECONDS,"strategy":{"type":"Recreate"},"selector":{"matchLabels":labels},"template":{"metadata":{"labels":pod_labels},"spec":{"serviceAccountName":"adm-runtime","automountServiceAccountToken":false,"terminationGracePeriodSeconds":30,"initContainers":init_containers,"containers":containers,"volumes":volumes}}}});
    let mut deployment = deployment;
    deployment["spec"]["template"]["spec"]["affinity"] = json!({"podAntiAffinity":{"preferredDuringSchedulingIgnoredDuringExecution":[workspace_spread_term(w)]}});
    if w.role == "coding" {
        // Follow the engine's node when rescheduled, where the RWO volume is
        // attached. Weight 100 against the spread's 1: the spread never moves
        // a Pod away from its volume.
        deployment["spec"]["template"]["spec"]["affinity"]["podAffinity"] = json!({"preferredDuringSchedulingIgnoredDuringExecution":[{"weight":100,"podAffinityTerm":{"labelSelector":{"matchLabels":docker_engine_labels(w)},"topologyKey":"kubernetes.io/hostname"}}]});
    }
    let network = isolation_policy(w, egress_policy)?;
    items.extend([runtime_config, claim]);
    items.extend(bases_items);
    items.extend([service, deployment, network]);
    if w.role == "coding" {
        items.extend(docker_engine_items(w, &lifecycle_namespace));
    }
    if let Some(browser_image) = &w.browser_image {
        items.extend(browser_items(w, browser_image, egress_policy));
    }
    if let Some(queue) = &w.queue {
        items.extend(crate::agent_queue::manifest_items(w, queue));
    }
    Ok(json!({"apiVersion":"v1","kind":"List","items":items}))
}

/// A queued agent's Pods wait for Kueue (ADM-184): its Deployments are
/// applied at 0 replicas until its Workload is admitted.
fn replicas(w: &Workspace) -> u8 {
    if has_no_pods(w) { 0 } else { 1 }
}

/// Whether nothing of the workspace runs, on purpose: it waits in the queue or
/// is stopped.
pub(crate) fn has_no_pods(w: &Workspace) -> bool {
    w.phase == crate::agent_queue::QUEUED || w.phase == crate::workspace_power::STOPPED
}

const IGNORED_PATHS_MOUNT: &str = "/var/lib/adm-ignored";
const AGY_GATEWAY_NAME: &str = "adm-agy-gateway";
const AGY_GATEWAY_PORT: u16 = 7436;
const AGY_GATEWAY_TOKEN_MOUNT: &str = "/var/run/adm-agy-gateway";
const AGY_GATEWAY_TOKEN_FILE: &str = "/var/run/adm-agy-gateway/token";
/// The workspace user's home, mounted from `home` on the volume.
const WORKSPACE_HOME: &str = "/home/node";
const WORKSPACE_HOME_SEED: &str = "if [ ! -d /workspace/home ]; then rm -rf /workspace/.adm/home-seed; cp -a /home/node /workspace/.adm/home-seed; mv /workspace/.adm/home-seed /workspace/home; fi";

pub fn workspace_security_context() -> Value {
    json!({
        "runAsUser": 1000,
        "runAsGroup": 1000,
        "runAsNonRoot": true,
        "allowPrivilegeEscalation": true,
        "capabilities": {
            "drop": ["ALL"],
            "add": ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "AUDIT_WRITE"]
        },
        "seccompProfile": {"type": "RuntimeDefault"}
    })
}

pub fn verify_ownership(cli: &Cli, w: &Workspace) -> Result<()> {
    let namespace: Value = serde_json::from_slice(&kubectl(
        cli,
        &["get", "namespace", &w.namespace, "-o", "json"],
        None,
    )?)?;
    ensure!(
        namespace["metadata"]["labels"]["app.kubernetes.io/managed-by"] == MANAGED_BY
            && namespace["metadata"]["labels"]["adm.dev/workspace-id"] == w.id,
        "namespace ownership mismatch; refusing to operate on {}",
        w.namespace
    );
    Ok(())
}

pub fn cluster_status(cli: &Cli, w: &Workspace) -> Result<Value> {
    verify_ownership(cli, w)?;
    let pods: Value = serde_json::from_slice(&kubectl_bounded(
        cli,
        &[
            "get",
            "pods",
            "-n",
            &w.namespace,
            "-l",
            &format!("adm.dev/workspace-id={}", w.id),
            "-o",
            "json",
        ],
        None,
    )?)?;
    let first_pod = pods["items"].as_array().and_then(|items| items.first());
    let waiting = first_pod.and_then(|pod| {
        pod["status"]["initContainerStatuses"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(
                pod["status"]["containerStatuses"]
                    .as_array()
                    .into_iter()
                    .flatten(),
            )
            .find_map(|container| {
                let state = &container["state"]["waiting"];
                state["reason"].as_str().map(|reason| {
                    state["message"]
                        .as_str()
                        .map(|message| format!("{reason}: {message}"))
                        .unwrap_or_else(|| reason.to_owned())
                })
            })
    });
    let readiness = first_pod.and_then(|pod| {
        pod["status"]["conditions"]
            .as_array()?
            .iter()
            .find(|condition| condition["type"] == "Ready" && condition["status"] == "False")
            .and_then(|condition| condition["reason"].as_str())
            .map(str::to_owned)
    });
    // A Pod no node has room for has no containers yet; its reason is on
    // PodScheduled ("0/3 nodes are available: 3 Insufficient cpu", TASK-251).
    let unscheduled = first_pod.and_then(|pod| {
        let condition = pod["status"]["conditions"]
            .as_array()?
            .iter()
            .find(|condition| {
                condition["type"] == "PodScheduled" && condition["status"] == "False"
            })?;
        let reason = condition["reason"].as_str().unwrap_or("Unschedulable");
        Some(
            condition["message"]
                .as_str()
                .map(|message| format!("{reason}: {message}"))
                .unwrap_or_else(|| reason.to_owned()),
        )
    });
    let container_reason = waiting.or(unscheduled).or(readiness);
    Ok(json!({
        "namespace":w.namespace,
        "pods":pods["items"],
        "containerReason":container_reason
    }))
}

pub fn navigation_guidance(workspace: &Workspace, opening_shell: bool) -> String {
    let context = if opening_shell {
        "adm: opening shell at"
    } else {
        "adm: work in"
    };
    if workspace.role != "coding" {
        return format!("{context} ~ (the bot's own folder on its volume).");
    }
    if let Some(repository) = &workspace.repository {
        let next = if opening_shell {
            String::new()
        } else {
            format!(" Next: `adm shell {}`.", workspace.name)
        };
        let agent = if workspace.agent_enabled {
            " The coding agent also starts there."
        } else {
            ""
        };
        format!(
            "{context} {} (the {repository} checkout is writable and private to this workspace).{next}{agent}",
            workspace.cwd,
        )
    } else if workspace.repositories {
        let next = if opening_shell {
            String::new()
        } else {
            format!(" Next: `adm shell {}`.", workspace.name)
        };
        format!(
            "{context} /repos. Lazy catalog: list entries with `ls /repos`, then enter one with `cd /repos/OWNER/REPO`.{next}"
        )
    } else {
        let description = if opening_shell {
            "writable work directory"
        } else {
            "starts empty, writable"
        };
        let next = if opening_shell {
            " Clone a repository here if needed.".to_owned()
        } else {
            format!(
                " Next: `adm shell {}`, then clone a repository there.",
                workspace.name
            )
        };
        format!("{context} /repos ({description}).{next}")
    }
}

pub fn create_persisted(cli: &Cli, requested: Workspace) -> Result<Workspace> {
    ensure!(
        requested.phase != "deleting" && requested.phase != "deleted",
        "workspace {} is {}; cannot resume creation",
        requested.name,
        requested.phase
    );
    let allow_node_local_storage = requested.allow_node_local_storage;
    let started = Instant::now();
    let store = cli.store()?;
    let existing = store
        .list(false)?
        .into_iter()
        .find(|existing| existing.name == requested.name);
    ensure!(
        existing
            .as_ref()
            .is_none_or(|existing| existing.id == requested.id),
        "workspace {} was replaced; cannot resume creation of {}",
        requested.name,
        requested.id
    );
    let resuming = existing.is_some();
    let mut w = match existing {
        Some(existing)
            if existing.stopped_at.is_none()
                && matches!(
                    existing.phase.as_str(),
                    "failed" | "provisioning" | crate::agent_queue::QUEUED
                ) =>
        {
            if existing.repository != requested.repository {
                let requested_repository = match requested.repository.as_deref() {
                    Some(repository) => format!("recreating with --repo {repository}"),
                    None => "recreating without --repo".into(),
                };
                bail!(
                    "workspace {} has an unfinished creation for repository {}; inspect its status/error and deliberately destroy it before {} (failed workspace files are retained)",
                    existing.name,
                    existing.repository.as_deref().unwrap_or("none"),
                    requested_repository
                );
            }
            ensure!(
                same_creation_spec(&existing, &requested),
                "workspace {} has an unfinished creation with different options; destroy it before changing its configuration",
                requested.name
            );
            let previous_phase = existing.phase.clone();
            let mut resuming = existing;
            resuming.phase = "provisioning".into();
            resuming.last_error = None;
            ensure!(
                store.save_if_phase(&resuming, &previous_phase)?,
                "workspace {} changed while creation was being resumed",
                requested.name
            );
            resuming
        }
        Some(_) => bail!("workspace name {} already exists", requested.name),
        None => requested,
    };
    if w.role == "coding" {
        lifecycle_stage(cli, "create", &w.name, "checking storage class", || {
            let storage: Value = serde_json::from_slice(
                &kubectl(
                    cli,
                    &["get", "storageclass", &w.storage_class, "-o", "json"],
                    None,
                )
                .context("portable storage class unavailable; create StorageClass adm-replicated as described in deploy/storage.md, or pass --storage-class")?,
            )?;
            ensure!(
                allow_node_local_storage
                    || storage["provisioner"] != "rancher.io/local-path"
                    || crate::storage_classes::node_local_accepted(&storage),
                "node-local storage cannot recover on another node; select replicated storage or explicitly acknowledge --allow-node-local-storage"
            );
            Ok(())
        })?;
        if w.repositories && w.repository_bases.is_none() {
            w.repository_bases = lifecycle_stage(
                cli,
                "create",
                &w.name,
                "finding the shared repository bases",
                || resolve_repository_bases(cli),
            )?;
            if resuming {
                store.save(&w)?;
            }
        }
    }
    if resuming {
        lifecycle_stage(
            cli,
            "create",
            &w.name,
            "checking namespace ownership",
            || {
                if let Err(error) = verify_ownership(cli, &w) {
                    ensure!(format!("{error:#}").contains("NotFound"), "{error:#}");
                }
                Ok(())
            },
        )?;
    }
    // Every work volume needs a Longhorn copy on as many nodes as it has
    // replicas, and Longhorn refuses new volumes on a node above 85% used,
    // so say so now instead of after a 180 s readiness timeout (TASK-87).
    if !crate::longhorn_storage::runs_without_longhorn(cli) {
        lifecycle_stage(cli, "create", &w.name, "checking node disk", || {
            let names: std::collections::HashMap<String, String> = store
                .list(false)?
                .into_iter()
                .map(|workspace| (workspace.namespace, workspace.name))
                .collect();
            crate::longhorn_storage::ensure_room_for_workspace(cli, |namespace| {
                names.get(namespace).cloned()
            })
        })?;
    }
    if !resuming {
        store.insert(&w)?;
    }
    // Kueue decides when a coding agent starts, if the cluster has a queue
    // for them (ADM-184). Asked once: a resumed create keeps its place.
    if w.queue.is_none() && crate::agent_queue::takes_a_slot(&w) {
        (w.queue, w.ticket_url) =
            lifecycle_stage(cli, "create", &w.name, "checking the agent queue", || {
                crate::agent_queue::plan(cli, &w)
            })?;
        if w.queue.is_some() {
            store.save(&w)?;
            crate::agent_queue::notify_queued();
        }
    }
    let provision = (|| -> Result<bool> {
        crate::lost_agents::back_in_line(cli, &mut w, "create")?;
        if w.queue.is_some() && !crate::agent_queue::admitted(cli, &w)? {
            // Applied at 0 replicas with its Workload; started below only if
            // Kueue has a slot for it now.
            w.phase = crate::agent_queue::QUEUED.into();
            let admitted =
                lifecycle_stage(cli, "create", &w.name, "asking Kueue for a slot", || {
                    crate::agent_queue::retried(cli, || apply_new_workspace(cli, &w))?;
                    crate::agent_queue::first_decision(cli, &w)
                })?;
            w.phase = "provisioning".into();
            if !admitted {
                return Ok(true);
            }
        }
        lifecycle_stage(
            cli,
            "create",
            &w.name,
            "applying workspace resources",
            || apply_new_workspace(cli, &w),
        )?;
        lifecycle_stage(cli, "create", &w.name, READINESS_STAGE, || {
            crate::pod_wait::until_ready(
                cli,
                "create",
                &w,
                READINESS_STAGE,
                &[
                    "wait",
                    "--for=condition=available",
                    "deployment/workspace",
                    "-n",
                    &w.namespace,
                ],
            )
        })?;
        // The checkout is cloned only once the runner holds its lease: Pod
        // readiness waits for it, and git's credential helper gets the GitHub
        // token from the lifecycle only for the lease holder.
        if let Some(repository) = &w.repository {
            prepare_repository(cli, &w, repository)?;
        }
        // A Claude Code agent starts in its checkout, so after it exists (TASK-141).
        if w.harness.as_deref() == Some(crate::claude_agents::CLAUDE_HARNESS) {
            lifecycle_stage(cli, "create", &w.name, "starting Claude Code", || {
                crate::claude_agents::start_claude_agent(cli, &w)
            })?;
        }
        // An agy agent takes its first task over the runner's /input route (ADM-393).
        if w.harness.as_deref() == Some(crate::claude_agents::AGY_HARNESS) && w.prompt.is_some() {
            lifecycle_stage(
                cli,
                "create",
                &w.name,
                "sending initial task to agy",
                || crate::claude_agents::start_agy_agent(cli, &w),
            )?;
        }
        w = crate::workspace_power::ready_after_first_prompts(cli, &w)?;
        Ok(false)
    })();
    if let Ok(true) = provision {
        w.phase = crate::agent_queue::QUEUED.into();
        ensure!(
            store.save_if_phase(&w, "provisioning")?,
            "workspace {} changed or was deleted while it was queued",
            w.name
        );
        crate::agent_queue::notify_queued();
        lifecycle_complete("create", &w.name, "queued for a slot", started);
        return Ok(w);
    }
    if let Err(error) = provision {
        w.phase = "failed".into();
        w.last_error = Some(format!("{error:#}"));
        if !store.save_if_phase(&w, "provisioning")? {
            return Err(error.context(format!(
                "workspace {} changed or was deleted during creation",
                w.name
            )));
        }
        return Err(error.context(format!(
            "workspace {} is recorded as failed; inspect status or destroy it",
            w.name
        )));
    }
    lifecycle_complete("create", &w.name, "ready", started);
    Ok(w)
}

fn apply_new_workspace(cli: &Cli, w: &Workspace) -> Result<()> {
    let _unchanged = crate::workspace_egress::hold();
    let mut manifest = manifest(w, &crate::workspace_egress::EgressPolicy::read(cli)?)?;
    crate::registry_pull::add_registry_pull_secret(w, &mut manifest)?;
    kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&manifest)?),
    )?;
    Ok(())
}

impl Workspace {
    /// What admitting an update writes to the workspace's record.
    pub(crate) fn apply_update(
        &mut self,
        update: &crate::lifecycle::OperationRequest,
        connection: &Connection,
    ) -> Result<()> {
        let crate::lifecycle::OperationRequest::Update {
            image,
            workspace_image,
            repositories_image,
            timezone,
            browser,
            ..
        } = update
        else {
            return Ok(());
        };
        require_bot_for_browser(&self.role, *browser)?;
        self.image = image.clone();
        if let Some(workspace_image) = workspace_image {
            self.workspace_image = workspace_image.clone();
        }
        if let Some(repositories_image) = repositories_image {
            self.repositories_image = repositories_image.clone();
        }
        if let Some(timezone) = timezone {
            self.timezone = Some(timezone.clone());
        } else if self.timezone.is_none() {
            // ADM-383: keep a workspace's own timezone; only one with no zone
            // at all gets the installation's default at its next update.
            self.timezone = crate::installation_defaults::default_timezone(connection)?;
        }
        if *browser {
            self.browser_image = Some(crate::client_release::require_browser_image()?);
        } else if self.browser_image.is_some()
            && let Some(image) = crate::client_release::browser_image()
        {
            self.browser_image = Some(image);
        }
        Ok(())
    }
}

/// On the workspace's Pod template, new for each update, so an update always
/// replaces the Pod.
pub(crate) const UPDATE_ATTEMPT: &str = "adm.dev/update-attempt";

/// What an update applies: the whole current manifest, as create applies it,
/// not only the Deployment (a runtime ConfigMap from an older release, a bot
/// without localRoot, crash-loops the new runner, and the Docker engine's
/// settings would never reach existing workspaces), and a fresh pull Secret
/// from the current GitHub login, or none when logged out.
pub(crate) fn update_resources(
    cli: &Cli,
    workspace: &Workspace,
    attempt: Option<&str>,
) -> Result<(Value, Option<Value>)> {
    let egress = crate::workspace_egress::EgressPolicy::read(cli)?;
    let mut resources = manifest(workspace, &egress)?;
    let deployment = resources["items"]
        .as_array_mut()
        .context("workspace manifest is not a Kubernetes List")?
        .iter_mut()
        .find(|resource| {
            resource["kind"] == "Deployment" && resource["metadata"]["name"] == "workspace"
        })
        .context("workspace manifest has no workspace Deployment")?;
    let pull_secret = crate::registry_pull::registry_pull_secret(workspace)?;
    if pull_secret.is_some() {
        crate::registry_pull::use_registry_pull_secret(deployment);
    }
    if let Some(attempt) = attempt {
        deployment["spec"]["template"]["metadata"]["annotations"][UPDATE_ATTEMPT] = json!(attempt);
    }
    Ok((resources, pull_secret))
}

/// Applies the workspace's whole current manifest and its pull Secret (or
/// removes that, when the GitHub login is gone).
pub(crate) fn apply_workspace_resources(
    cli: &Cli,
    workspace: &Workspace,
    attempt: Option<&str>,
) -> Result<()> {
    let _unchanged = crate::workspace_egress::hold();
    let (resources, pull_secret) = update_resources(cli, workspace, attempt)?;
    match pull_secret {
        Some(secret) => {
            kubectl(
                cli,
                &["apply", "-f", "-"],
                Some(&serde_json::to_vec(&secret)?),
            )
            .context("apply workspace image pull Secret")?;
        }
        None => {
            kubectl(
                cli,
                &[
                    "delete",
                    "secret",
                    crate::registry_pull::REGISTRY_PULL_SECRET,
                    "-n",
                    &workspace.namespace,
                    "--ignore-not-found",
                ],
                None,
            )
            .context("delete workspace image pull Secret of a logged-out GitHub login")?;
        }
    }
    crate::lifecycle::ensure_operation_current(cli)?;
    kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&resources)?),
    )
    .context("apply workspace resources")?;
    Ok(())
}

pub fn upgrade_persisted(cli: &Cli, workspace_id: &str) -> Result<Workspace> {
    let mut workspace = cli.store()?.find(workspace_id)?;
    // Its new images are recorded; its next start runs them (ADM-68).
    if workspace.phase == crate::workspace_power::STOPPED {
        return Ok(workspace);
    }
    ensure!(
        workspace.phase == "ready",
        "workspace is not ready for an image update"
    );
    verify_workspace_update_target(cli, &workspace)
        .context("verify selected workspace deployment and private volume before image update")?;
    let operation_id = cli
        .lifecycle_operation_id
        .as_deref()
        .context("workspace image update needs a durable operation ID")?;
    crate::lifecycle::ensure_operation_current(cli)?;
    let previous_holder = cli
        .store()?
        .revoke_runtime_lease_for_update(workspace_id, operation_id)?;
    if crate::is_agy(&workspace) {
        crate::agy_gateway::recheck(cli, "agy workspace update");
    }
    let attempt = uuid::Uuid::new_v4().to_string();
    eprintln!(
        "adm: update workspace {} ({}) image {}",
        workspace.name, workspace.id, workspace.image
    );
    apply_workspace_resources(cli, &workspace, Some(&attempt))
        .context("apply selected workspace resources for the image update")?;
    lifecycle_stage(cli, "update", &workspace.name, READINESS_STAGE, || {
        crate::pod_wait::until_ready(
            cli,
            "update",
            &workspace,
            READINESS_STAGE,
            &[
                "rollout",
                "status",
                "deployment/workspace",
                "-n",
                &workspace.namespace,
            ],
        )
    })
    .context("wait for selected workspace Deployment rollout")?;
    crate::lifecycle::ensure_operation_current(cli)?;
    verify_ownership(cli, &workspace)
        .context("verify selected workspace ownership after image update")?;
    verify_updated_workspace_runtime(cli, &workspace, previous_holder.as_deref())
        .context("verify selected workspace replacement Pod and runtime lease")?;
    let current = cli.store()?.find(workspace_id)?;
    ensure!(
        current.id == workspace.id && current.image == workspace.image,
        "workspace identity or selected image changed during update"
    );
    workspace.runtime_status = None;
    Ok(workspace)
}

/// Where the agent and a shell start: the checkout for a coding workspace,
/// ~ for a bot, which has no /repos.
pub(crate) fn agent_working_directory(w: &Workspace) -> &str {
    if w.role == "coding" {
        &w.cwd
    } else {
        WORKSPACE_HOME
    }
}

/// The workspace Pod's main container: `dev` for coding workspaces, `bot`
/// for bots. Anything that looks a container up by name must use this; the
/// update check once looked only for `dev`, so every bot update failed.
pub(crate) fn workspace_container_name(role: &str) -> &'static str {
    if role == "coding" { "dev" } else { "bot" }
}

fn verify_updated_workspace_runtime(
    cli: &Cli,
    workspace: &Workspace,
    previous_holder: Option<&str>,
) -> Result<()> {
    let pods: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "pods",
            "-n",
            &workspace.namespace,
            "-l",
            &format!("adm.dev/workspace-id={}", workspace.id),
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode selected workspace replacement Pod list")?;
    let ready = pods["items"]
        .as_array()
        .context("selected workspace Pod list has no items")?
        .iter()
        .filter(|pod| {
            pod["metadata"]["deletionTimestamp"].is_null()
                && pod["status"]["phase"] == "Running"
                && pod["status"]["conditions"]
                    .as_array()
                    .is_some_and(|conditions| {
                        conditions.iter().any(|condition| {
                            condition["type"] == "Ready" && condition["status"] == "True"
                        })
                    })
                && pod["status"]["containerStatuses"]
                    .as_array()
                    .is_some_and(|containers| {
                        containers.iter().any(|container| {
                            container["name"] == workspace_container_name(&workspace.role)
                                && container["ready"] == true
                        })
                    })
        })
        .collect::<Vec<_>>();
    ensure!(
        ready.len() == 1,
        "selected workspace update expected one ready replacement Pod, found {}",
        ready.len()
    );
    let pod = ready[0];
    ensure!(
        pod["metadata"]["namespace"] == workspace.namespace
            && pod["metadata"]["labels"]["app.kubernetes.io/managed-by"] == MANAGED_BY
            && pod["metadata"]["labels"]["adm.dev/workspace-id"] == workspace.id,
        "selected workspace replacement Pod ownership metadata does not match the selected workspace"
    );
    let holder = pod["metadata"]["uid"]
        .as_str()
        .context("selected workspace replacement Pod has no UID")?;
    ensure!(
        uuid::Uuid::parse_str(holder).is_ok() && Some(holder) != previous_holder,
        "selected workspace update did not replace the previous Pod identity"
    );
    ensure!(
        pod["spec"]["containers"]
            .as_array()
            .is_some_and(|containers| {
                containers.iter().any(|container| {
                    container["name"] == workspace_container_name(&workspace.role)
                        && container["image"] == workspace.image
                })
            }),
        "selected workspace replacement Pod is not running image {}",
        workspace.image
    );
    let (lease_holder, fencing_token, expires_at) =
        cli.store()?.current_runtime_lease(&workspace.id)?;
    ensure!(
        lease_holder == holder,
        "selected workspace replacement Pod has not acquired its lifecycle runtime lease"
    );
    ensure!(
        expires_at > now(),
        "selected workspace replacement runtime lease expired"
    );
    cli.store()?
        .check_runtime_lease(&workspace.id, &lease_holder, fencing_token)
        .context("selected workspace replacement runtime lease is not authoritative")?;
    Ok(())
}

fn verify_workspace_update_target(cli: &Cli, workspace: &Workspace) -> Result<()> {
    verify_ownership(cli, workspace)?;
    let deployment: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "deployment",
            "workspace",
            "-n",
            &workspace.namespace,
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode selected workspace Deployment")?;
    let owned_labels = &deployment["metadata"]["labels"];
    let selector = &deployment["spec"]["selector"]["matchLabels"];
    let pod_labels = &deployment["spec"]["template"]["metadata"]["labels"];
    ensure!(
        deployment["metadata"]["name"] == "workspace"
            && deployment["metadata"]["namespace"] == workspace.namespace
            && owned_labels["app.kubernetes.io/managed-by"] == MANAGED_BY
            && owned_labels["adm.dev/workspace-id"] == workspace.id
            && selector["adm.dev/workspace-id"] == workspace.id
            && pod_labels["adm.dev/workspace-id"] == workspace.id
            && deployment["spec"]["template"]["spec"]["serviceAccountName"] == "adm-runtime"
            && deployment["spec"]["template"]["spec"]["volumes"]
                .as_array()
                .is_some_and(|volumes| {
                    volumes.iter().any(|volume| {
                        volume["name"] == "work"
                            && volume["persistentVolumeClaim"]["claimName"] == "work"
                    })
                }),
        "workspace Deployment does not match the selected ADM workspace identity and volume"
    );
    let claim: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "pvc",
            "work",
            "-n",
            &workspace.namespace,
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode selected workspace private PVC")?;
    ensure!(
        claim["metadata"]["name"] == "work"
            && claim["metadata"]["namespace"] == workspace.namespace
            && claim["metadata"]["labels"]["app.kubernetes.io/managed-by"] == MANAGED_BY
            && claim["metadata"]["labels"]["adm.dev/workspace-id"] == workspace.id,
        "workspace PVC does not match the selected ADM workspace identity"
    );
    Ok(())
}

fn prepare_repository(cli: &Cli, workspace: &Workspace, repository: &str) -> Result<()> {
    let (owner, name) = validate_repository_ref(repository)?;
    // The dev container starts in /workspace (78e6b44), but agents run in
    // /repos/OWNER/REPO: clone there. Until 2026-11-18 checkouts landed in
    // /workspace/OWNER/REPO and every --repo agent's cwd was missing.
    let script = r#"set -eu
owner="$1"
name="$2"
workspace_id="$3"
branch="$4"
base="$5"
cd /repos
if [ -n "$branch" ]; then
  git check-ref-format --branch "$branch" >/dev/null || { echo "invalid repository branch: $branch" >&2; exit 1; }
fi
target="$owner/$name"
staging="$owner/.adm-clone-$workspace_id"
remote="https://github.com/$owner/$name.git"
if [ -e "$target" ]; then
  [ "$(git -C "$target" rev-parse --is-inside-work-tree 2>/dev/null || true)" = true ] || { echo "repository target exists but is not a Git checkout: $target" >&2; exit 1; }
  [ "$(git -C "$target" config --get remote.origin.url 2>/dev/null || true)" = "$remote" ] || { echo "repository checkout remote does not match $remote" >&2; exit 1; }
  git -C "$target" rev-parse --verify HEAD >/dev/null
  exit 0
fi
mkdir -p -- "$owner"
if [ -e "$staging" ]; then
  if [ "$(git -C "$staging" rev-parse --is-inside-work-tree 2>/dev/null || true)" = true ] && [ "$(git -C "$staging" config --get remote.origin.url 2>/dev/null || true)" = "$remote" ] && [ "$(git -C "$staging" config --get adm.preparedWorkspaceId 2>/dev/null || true)" = "$workspace_id" ] && git -C "$staging" rev-parse --verify HEAD >/dev/null 2>&1; then
    mv -- "$staging" "$target"
    exit 0
  fi
  rm -r -- "$staging"
fi
git clone -- "$remote" "$staging"
git -C "$staging" rev-parse --verify HEAD >/dev/null
test "$(git -C "$staging" config --get remote.origin.url)" = "$remote"
if [ -n "$branch" ]; then
  if git -C "$staging" show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    git -C "$staging" switch --force-create "$branch" --track "refs/remotes/origin/$branch"
  else
    if [ -z "$base" ]; then base=refs/remotes/origin/HEAD; fi
    start=$(git -C "$staging" rev-parse --verify --end-of-options "$base^{commit}") || { echo "repository base ref does not resolve to a commit: $base" >&2; exit 1; }
    git -C "$staging" switch --no-track -c "$branch" "$start"
  fi
fi
git -C "$staging" config --local adm.preparedWorkspaceId "$workspace_id"
mv -- "$staging" "$target"
"#;
    lifecycle_stage(
        cli,
        "create",
        &workspace.name,
        "preparing repository",
        || {
            kubectl(
                cli,
                &[
                    "exec",
                    "-n",
                    &workspace.namespace,
                    "deployment/workspace",
                    "-c",
                    "dev",
                    "--",
                    "sh",
                    "-eu",
                    "-c",
                    script,
                    "adm-repository",
                    owner,
                    name,
                    &workspace.id,
                    workspace.branch.as_deref().unwrap_or(""),
                    workspace.base.as_deref().unwrap_or(""),
                ],
                None,
            )
            .map_err(|error| {
                let headline = repository_preparation_failure_headline(
                    &format!("{error:#}"),
                    repository,
                    &workspace.storage_size,
                );
                error.context(headline)
            })?;
            Ok(())
        },
    )
}

/// Leads a repository preparation failure with its classified cause; the raw kubectl/git output stays below it.
fn repository_preparation_failure_headline(
    output: &str,
    repository: &str,
    storage_size: &str,
) -> String {
    let output = output.to_lowercase();
    let found = |needles: &[&str]| needles.iter().any(|needle| output.contains(needle));
    let recreate = "Correcting it requires inspecting and deliberately destroying this failed workspace, then recreating it";
    if found(&["no space left on device", "disk quota exceeded"]) {
        format!(
            "workspace disk full while preparing repository {repository}: its {storage_size} volume is too small for this checkout. {recreate} with a larger --storage-size (for example --storage-size 16Gi)"
        )
    } else if found(&[
        "container not found",
        "unable to upgrade connection",
        "pod not found",
        "pods \"",
        "does not have a host assigned",
        "no running pod",
        "deployments.apps \"workspace\" not found",
    ]) {
        format!(
            "workspace container unavailable while preparing repository {repository}; its Pod is restarting, not scheduled or its node is down. Check `adm status`, then retry the same create once the workspace Pod runs"
        )
    } else if found(&[
        "could not resolve host",
        "failed to connect to",
        "connection timed out",
        "connection refused",
        "operation timed out",
        "network is unreachable",
    ]) {
        format!(
            "network failure while cloning repository {repository}; the workspace could not reach GitHub. Retry the same create once its network works"
        )
    } else if found(&[
        "repository not found",
        "not found",
        "could not read username",
        "authentication failed",
        "does not appear to be a git repository",
    ]) {
        format!(
            "repository {repository} preparation failed; verify the OWNER/REPO spelling and whether the repository is public or accessible from the workspace. {recreate} with --repo OWNER/REPO"
        )
    } else {
        format!(
            "repository {repository} preparation failed. Retry the same repository after transient failures. {recreate} with corrected options"
        )
    }
}

fn same_creation_spec(existing: &Workspace, requested: &Workspace) -> bool {
    existing.role == requested.role
        && existing.image == requested.image
        && existing.workspace_image == requested.workspace_image
        && existing.repositories_image == requested.repositories_image
        && existing.storage_class == requested.storage_class
        && existing.storage_size == requested.storage_size
        && existing.cpu == requested.cpu
        && existing.memory == requested.memory
        && existing.agent_enabled == requested.agent_enabled
        && existing.allow_node_local_storage == requested.allow_node_local_storage
        && existing.repositories == requested.repositories
        && existing.repository == requested.repository
        && existing.branch == requested.branch
        && existing.base == requested.base
        && existing.cwd == requested.cwd
        && existing.model == requested.model
        && existing.credential_env == requested.credential_env
        && existing.herdr_space == requested.herdr_space
        && existing.manager == requested.manager
        && existing.harness == requested.harness
        && existing.prompt == requested.prompt
        && existing.effort == requested.effort
        && existing.connectors == requested.connectors
        && existing.own_connector == requested.own_connector
        && existing.template == requested.template
        && existing.hidden_tools == requested.hidden_tools
        && existing.ticket == requested.ticket
        && existing.skip_queue == requested.skip_queue
        && existing.no_control == requested.no_control
        && existing.browser_image == requested.browser_image
}

pub fn destroy(cli: &Cli, name: &str) -> Result<Workspace> {
    let started = Instant::now();
    let store = cli.store()?;
    let mut w = store.find(name)?;
    if w.phase == "deleted" {
        lifecycle_complete("destroy", &w.name, "already deleted", started);
        return Ok(w);
    }
    lifecycle_stage(
        cli,
        "destroy",
        &w.name,
        "checking namespace ownership",
        || {
            match verify_ownership(cli, &w) {
                Ok(()) => {}
                Err(error) => {
                    if !format!("{error:#}").contains("NotFound") {
                        return Err(error);
                    }
                }
            }
            Ok(())
        },
    )?;
    w.phase = "deleting".into();
    if !store.save_if_phase(&w, "deleting")? {
        w = store.find(&w.id)?;
        if w.phase == "deleted" {
            lifecycle_complete("destroy", &w.name, "already deleted", started);
            return Ok(w);
        }
        anyhow::ensure!(
            w.phase == "deleting",
            "workspace {} changed lifecycle phase before namespace cleanup",
            w.name
        );
    }
    crate::workspace_power::wait_for_start_apply(&w.id);
    if w.queue.is_some() {
        lifecycle_stage(cli, "destroy", &w.name, "freeing its agent slot", || {
            crate::agent_queue::release_slot(cli, &w);
            Ok(())
        })?;
    }
    let remove_namespace = || {
        kubectl(
            cli,
            &[
                "delete",
                "namespace",
                &w.namespace,
                "--ignore-not-found=true",
                "--wait=true",
                "--timeout=180s",
            ],
            None,
        )
    };
    let removed = lifecycle_stage(
        cli,
        "destroy",
        &w.name,
        "waiting for namespace removal",
        remove_namespace,
    );
    if let Err(error) = removed {
        // adm-failover removes the Pods from a dead node, but only once it has
        // been down for as long as this waited (ADM-295).
        let Some(nodes) = crate::lifecycle::waits_for_nodes(cli, &w) else {
            return Err(error);
        };
        let stage = format!(
            "waiting for its Pods to be removed from {}, which is down",
            nodes.join(", ")
        );
        lifecycle_stage(cli, "destroy", &w.name, &stage, || {
            crate::lifecycle::without_worker(remove_namespace)
        })?;
    }
    if w.repository_bases.is_some() {
        // Not waited for (ADM-196): a node has one VolumeAttachment for every
        // workspace's bases PV, so Kubernetes can keep this one Terminating
        // until the other workspaces on its node are gone. It holds no data.
        let volume = repository_bases_volume_name(&w);
        lifecycle_stage(
            cli,
            "destroy",
            &w.name,
            "removing the repository bases volume",
            || {
                kubectl(
                    cli,
                    &[
                        "delete",
                        "pv",
                        &volume,
                        "--ignore-not-found=true",
                        "--wait=false",
                    ],
                    None,
                )?;
                Ok(())
            },
        )?;
    }
    w.phase = "deleted".into();
    w.last_error = None;
    store.save(&w)?;
    if let Err(error) = crate::repo_registry::collect_repository_bases(&store) {
        eprintln!(
            "adm repository bases cleanup after destroying {} failed: {error:#}",
            w.name
        );
    }
    lifecycle_complete("destroy", &w.name, "deleted", started);
    Ok(w)
}

#[cfg(test)]
mod lifecycle_fence_tests {
    use super::*;

    #[test]
    fn admitted_workspace_image_update_preserves_identity_and_private_state() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = WorkspaceStore::open_fenced(directory.path(), 3).unwrap();
        let workspace: Workspace = serde_json::from_value(json!({
            "id":"e39f7d2667d64ca8a75c9c926611991d", "name":"upgrade-me",
            "role":"coding", "namespace":"adm-e39f7d2667d64ca8",
            "phase":"ready", "image":"adm-dev:old", "storage_class":"adm-replicated",
            "storage_size":"1Gi", "cpu":"1", "memory":"1Gi", "agent_enabled":true,
            "repositories":false, "catalog":{}, "repository":"nick/repo", "cwd":"/repos/nick/repo",
            "model":{"provider":"test","id":"model"}, "created_at":1,
            "last_error":null
        }))
        .unwrap();
        store.insert(&workspace).unwrap();
        let request: crate::lifecycle::OperationRequest = serde_json::from_value(json!({
            "kind":"update", "operationId":"c0a0ad14-a514-4c27-9e4c-acb1a05b272c",
            "workspaceId":workspace.id, "image":"adm-dev:new"
        }))
        .unwrap();
        store.admit_lifecycle_operation(&request).unwrap();
        let updated = store.find(&workspace.id).unwrap();
        assert_eq!(updated.image, "adm-dev:new");
        assert_eq!(updated.id, workspace.id);
        assert_eq!(updated.namespace, workspace.namespace);
        assert_eq!(updated.repository, workspace.repository);
        assert_eq!(updated.cwd, workspace.cwd);
        assert_eq!(updated.model, workspace.model);
        assert_eq!(updated.phase, "ready");
    }

    /// Without the lock, another process can take itself for the last user of
    /// the database and remove the -wal under the open store (ADM-386).
    #[test]
    fn opening_the_store_again_leaves_the_locks_of_the_open_one() {
        let directory = tempfile::tempdir().unwrap();
        let locked = || {
            let answer = std::process::Command::new("python3")
                .args([
                    "-c",
                    "import fcntl,sys
with open(sys.argv[1],'r+b') as file:
    try: fcntl.lockf(file,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: print('locked')
    else: print('free')",
                ])
                .arg(directory.path().join("workspaces.sqlite"))
                .output()
                .unwrap();
            assert!(answer.status.success(), "{answer:?}");
            String::from_utf8(answer.stdout).unwrap().trim() == "locked"
        };
        let first = WorkspaceStore::open_fenced(directory.path(), 1).unwrap();
        assert!(locked(), "an open store locks its file");
        drop(WorkspaceStore::open_fenced(directory.path(), 1).unwrap());
        assert!(locked(), "opening it again dropped the first one's lock");
        drop(first);
        assert!(!locked(), "a closed store leaves no lock");
    }

    #[test]
    fn stale_lifecycle_fence_cannot_insert_a_new_operation() {
        let directory = tempfile::tempdir().unwrap();
        let mut stale = WorkspaceStore::open_fenced(directory.path(), 1).unwrap();
        let _current = WorkspaceStore::open_fenced(directory.path(), 2).unwrap();
        let request: crate::lifecycle::OperationRequest = serde_json::from_value(json!({
            "kind":"create",
            "operationId":"c0a0ad14-a514-4c27-9e4c-acb1a05b272c",
            "spec": {
                "name":"fenced-insert", "role":"coding", "image":"adm-dev:test",
                "storage_class":"adm-replicated", "storage_size":"1Gi", "cpu":"1",
                "memory":"1Gi", "agent_enabled":false, "repositories":false,
                "catalog":{}, "model":null
            }
        }))
        .unwrap();
        assert!(stale.admit_lifecycle_operation(&request).is_err());
        assert!(
            stale
                .lifecycle_operation("c0a0ad14-a514-4c27-9e4c-acb1a05b272c")
                .is_err()
        );
    }

    #[test]
    fn recording_a_provisioning_error_cannot_reopen_an_admitted_deletion() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = WorkspaceStore::open_fenced(directory.path(), 4).unwrap();
        let mut workspace: Workspace = serde_json::from_value(json!({
            "id":"e39f7d2667d64ca8a75c9c926611991d", "name":"deletion-race",
            "role":"coding", "namespace":"adm-e39f7d2667d64ca8",
            "phase":"provisioning", "image":"adm-dev:test", "storage_class":"adm-replicated",
            "storage_size":"1Gi", "cpu":"1", "memory":"1Gi", "agent_enabled":true,
            "repositories":false, "catalog":{}, "model":{"provider":"test","id":"model"},
            "created_at":1, "last_error":null
        }))
        .unwrap();
        store.insert(&workspace).unwrap();
        workspace.phase = "deleting".into();
        store.save(&workspace).unwrap();
        store
            .record_workspace_error(&workspace.id, "provisioning failed")
            .unwrap();
        let persisted = store.find(&workspace.id).unwrap();
        assert_eq!(persisted.phase, "deleting");
        assert_eq!(persisted.last_error.as_deref(), Some("provisioning failed"));
        assert!(
            store
                .claim_runtime_lease(&workspace.id, "pod-uid", 30)
                .is_err()
        );
    }
}

#[cfg(test)]
mod resource_request_tests {
    use super::*;

    #[test]
    fn requests_are_capped_by_any_kubernetes_quantity_form() {
        assert_eq!(kubernetes_quantity("250m"), Some(0.25));
        assert_eq!(kubernetes_quantity("2"), Some(2.0));
        assert_eq!(kubernetes_quantity("512Mi"), Some(512.0 * 1024.0 * 1024.0));
        assert_eq!(kubernetes_quantity("1G"), Some(1e9));
        assert_eq!(kubernetes_quantity("1e9"), Some(1e9));
        assert_eq!(kubernetes_quantity("2E"), Some(2e18));
        assert_eq!(kubernetes_quantity("lots"), None);
        assert_eq!(capped_request("1Gi", "1e9"), "1e9");
        assert_eq!(capped_request("1Gi", "2G"), "1Gi");
        assert_eq!(capped_request("500m", "0.5"), "500m");
        assert_eq!(capped_request("500m", "lots"), "500m");
    }

    /// After an update is taken back, this release reads workspaces that a
    /// newer one stored, with fields it doesn't know (ADM-264).
    #[test]
    fn a_workspace_stored_by_a_newer_release_still_loads() {
        let mut stored = json!({
            "id":"e39f7d2667d64ca8a75c9c926611991d", "name":"emails-131",
            "role":"coding", "namespace":"adm-e39f7d2667d64ca8",
            "phase":"ready", "image":"adm-code:test", "storage_class":"adm-replicated",
            "storage_size":"8Gi", "cpu":"3", "memory":"6Gi", "agent_enabled":true,
            "repositories":true, "cwd":"/repos", "model":null,
            "credential_env":[], "herdr_space":null, "created_at":1, "last_error":null
        });
        serde_json::from_value::<Workspace>(stored.clone()).unwrap();
        stored["created_by_bot"] = json!("0c8a1f7e5d3b49aa9a1be2f3c4d5e6f7");
        stored["a_field_of_a_newer_release"] = json!({"any":"value"});
        serde_json::from_value::<Workspace>(stored).unwrap();
    }

    /// TASK-310: a namespace's LimitRange gives limits to every container
    /// that has none, so exactly the containers resize governs (the agent's
    /// and the Docker engine's) leave them out, and every other container,
    /// init containers included, keeps explicit requests and limits. The
    /// LimitRange is applied before the Deployments whose Pods it sizes.
    #[test]
    fn the_limit_range_sizes_only_the_agent_and_docker_containers() {
        for (role, browser_image, governed) in [
            (
                "coding",
                None,
                vec![("workspace", "dev"), ("docker", "docker")],
            ),
            ("bot", None, vec![("workspace", "bot")]),
            ("bot", Some("adm-code:test"), vec![("workspace", "bot")]),
        ] {
            let mut spec = json!({
                "id":"e39f7d2667d64ca8a75c9c926611991d", "name":"sized",
                "role":role, "namespace":"adm-e39f7d2667d64ca8",
                "phase":"ready", "image":"adm-code:test", "storage_class":"adm-replicated",
                "storage_size":"8Gi", "cpu":"3", "memory":"6Gi", "agent_enabled":true,
                "repositories":role == "coding", "cwd":"/repos", "model":null,
                "credential_env":[], "herdr_space":null, "created_at":1, "last_error":null
            });
            if let Some(browser) = browser_image {
                spec["browser_image"] = json!(browser);
            }
            let workspace: Workspace = serde_json::from_value(spec).unwrap();
            let egress = crate::workspace_egress::EgressPolicy::closed();
            let items = manifest(&workspace, &egress).unwrap()["items"]
                .as_array()
                .unwrap()
                .clone();
            let position = |kind: &str| items.iter().position(|item| item["kind"] == kind);
            let limit_range = position("LimitRange").expect("a LimitRange");
            assert!(limit_range < position("Deployment").unwrap());
            assert_eq!(
                items[limit_range]["spec"]["limits"],
                json!([{"type":"Container","default":{"cpu":"3","memory":"6Gi"},
                    "defaultRequest":{"cpu":if role == "coding" {"500m"} else {"100m"},
                        "memory":if role == "coding" {"1Gi"} else {"128Mi"}}}])
            );
            let mut sized_by_limit_range = Vec::new();
            for deployment in items.iter().filter(|item| item["kind"] == "Deployment") {
                let pod = &deployment["spec"]["template"]["spec"];
                for container in pod["containers"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .chain(pod["initContainers"].as_array().into_iter().flatten())
                {
                    let resources = &container["resources"];
                    let name = container["name"].as_str().unwrap();
                    if resources["limits"].is_null() {
                        sized_by_limit_range
                            .push((deployment["metadata"]["name"].as_str().unwrap(), name));
                        continue;
                    }
                    for kind in ["requests", "limits"] {
                        for resource in ["cpu", "memory"] {
                            assert!(
                                resources[kind][resource].is_string(),
                                "{role} {name} has no {kind}.{resource}: {resources}"
                            );
                        }
                    }
                }
            }
            assert_eq!(sized_by_limit_range, governed, "{role}");
        }
    }

    fn test_workspace(
        role: &str,
        harness: Option<&str>,
        no_control: bool,
        browser: bool,
    ) -> Workspace {
        let mut spec = json!({
            "id": "e39f7d2667d64ca8a75c9c926611991d",
            "name": "worker",
            "role": role,
            "namespace": "adm-e39f7d2667d64ca8",
            "phase": "ready",
            "image": "adm-code:test",
            "storage_class": "adm-replicated",
            "storage_size": "8Gi",
            "cpu": if role == "coding" { "2" } else { "500m" },
            "memory": if role == "coding" { "4Gi" } else { "1Gi" },
            "agent_enabled": true,
            "repositories": role == "coding",
            "cwd": "/repos",
            "model": null,
            "credential_env": [],
            "herdr_space": null,
            "no_control": no_control,
            "created_at": 1,
            "last_error": null
        });
        if let Some(h) = harness {
            spec["harness"] = json!(h);
        }
        if browser {
            spec["browser_image"] = json!("adm-code:test");
        }
        serde_json::from_value(spec).unwrap()
    }

    /// ADM-393 (piece 5e): only an agy coding workspace's Pod gets the harness
    /// label, the second projected token (audience adm-agy-gateway), gateway
    /// env vars, and egress to adm-agy-gateway:7436. Every other workspace's
    /// isolation policy and Deployment stay byte-for-byte unchanged.
    #[test]
    fn only_agy_workspaces_get_gateway_token_label_env_and_egress() {
        let egress = crate::workspace_egress::EgressPolicy::closed();
        let agy = test_workspace("coding", Some("agy"), false, false);
        let agy_manifest = manifest(&agy, &egress).unwrap();
        let items = agy_manifest["items"].as_array().unwrap();
        let find = |kind: &str, name: &str| {
            items
                .iter()
                .find(|item| item["kind"] == kind && item["metadata"]["name"] == name)
                .unwrap()
        };

        // Deployment: Pod template gets adm.dev/harness: agy, selector stays unchanged.
        let deployment = find("Deployment", "workspace");
        assert_eq!(
            deployment["spec"]["selector"]["matchLabels"].get("adm.dev/harness"),
            None,
            "immutable Deployment selector must not gain adm.dev/harness"
        );
        assert_eq!(
            deployment["spec"]["template"]["metadata"]["labels"]["adm.dev/harness"],
            "agy"
        );
        // Docker engine Pod must NOT get adm.dev/harness.
        let docker = find("Deployment", "docker");
        assert_eq!(
            docker["spec"]["template"]["metadata"]["labels"].get("adm.dev/harness"),
            None
        );

        let pod = &deployment["spec"]["template"]["spec"];
        let volumes = pod["volumes"].as_array().unwrap();
        let gw_vol = volumes
            .iter()
            .find(|v| v["name"] == "agy-gateway-token")
            .expect("agy Pod needs a second projected token volume");
        assert_eq!(
            gw_vol["projected"],
            json!({
                "sources": [{
                    "serviceAccountToken": {
                        "audience": "adm-agy-gateway",
                        "expirationSeconds": 3600,
                        "path": "token"
                    }
                }]
            })
        );
        // Mounted read-only at a path of its own on `dev` only (not sidecar or initContainers).
        let dev = &pod["containers"][0];
        assert_eq!(dev["name"], "dev");
        let gw_mount = dev["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["name"] == "agy-gateway-token")
            .expect("dev container mounts agy-gateway-token");
        assert_eq!(gw_mount["readOnly"], true);
        let mount_path = gw_mount["mountPath"].as_str().unwrap();
        assert_ne!(mount_path, "/var/run/secrets/kubernetes.io/serviceaccount");
        for other in pod["containers"]
            .as_array()
            .unwrap()
            .iter()
            .skip(1)
            .chain(pod["initContainers"].as_array().unwrap().iter())
        {
            assert!(
                !other["volumeMounts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|m| m["name"] == "agy-gateway-token"),
                "only dev container may mount agy-gateway-token: {other}"
            );
        }

        let env = dev["env"].as_array().unwrap();
        assert!(
            env.contains(&json!({
                "name": "ADM_AGY_GATEWAY_URL",
                "value": "http://adm-agy-gateway.adm-system.svc.cluster.local:7436"
            })),
            "missing ADM_AGY_GATEWAY_URL: {env:?}"
        );
        assert!(
            env.contains(&json!({
                "name": "ADM_AGY_GATEWAY_TOKEN_FILE",
                "value": format!("{mount_path}/token")
            })),
            "missing ADM_AGY_GATEWAY_TOKEN_FILE: {env:?}"
        );

        // Isolation policy allows adm-agy-gateway:7436 (main port only).
        let agy_policy = isolation_policy(&agy, &egress).unwrap();
        let gateway_rule = json!({
            "to": [{
                "namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "adm-system"}},
                "podSelector": {"matchLabels": {"app.kubernetes.io/name": "adm-agy-gateway"}}
            }],
            "ports": [{"protocol": "TCP", "port": 7436}]
        });
        assert!(
            agy_policy["spec"]["egress"]
                .as_array()
                .unwrap()
                .contains(&gateway_rule),
            "agy isolation policy missing gateway rule: {agy_policy}"
        );
        assert!(!agy_policy.to_string().contains("7438"));
        assert!(!agy_policy.to_string().contains("7437"));

        // Removing the single gateway rule from agy's policy yields byte-for-byte
        // the exact same isolation policy as a Pi coding workspace.
        let pi = test_workspace("coding", None, false, false);
        let pi_policy = isolation_policy(&pi, &egress).unwrap();
        let mut agy_without_gw = agy_policy.clone();
        agy_without_gw["spec"]["egress"]
            .as_array_mut()
            .unwrap()
            .retain(|rule| rule != &gateway_rule);
        assert_eq!(
            serde_json::to_string(&agy_without_gw).unwrap(),
            serde_json::to_string(&pi_policy).unwrap()
        );

        // Every non-agy workspace keeps its isolation policy and Deployment
        // byte-for-byte unchanged (no adm.dev/harness, no second token, no env,
        // no gateway egress).
        let pi_manifest = manifest(&pi, &egress).unwrap();
        let pi_deployment = pi_manifest["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["kind"] == "Deployment" && i["metadata"]["name"] == "workspace")
            .unwrap()
            .clone();
        for (label, other) in [
            ("pi default", test_workspace("coding", None, false, false)),
            (
                "pi explicit",
                test_workspace("coding", Some("pi"), false, false),
            ),
            (
                "claude",
                test_workspace("coding", Some("claude"), false, false),
            ),
            ("none", test_workspace("coding", Some("none"), false, false)),
            ("bot", test_workspace("bot", None, false, false)),
            ("bot no-control", test_workspace("bot", None, true, false)),
            ("bot browser", test_workspace("bot", None, false, true)),
        ] {
            let policy = isolation_policy(&other, &egress).unwrap();
            let policy_text = serde_json::to_string(&policy).unwrap();
            assert!(
                !policy_text.contains("adm-agy-gateway") && !policy_text.contains("7436"),
                "{label} isolation policy must not mention agy gateway: {policy_text}"
            );
            let m = manifest(&other, &egress).unwrap();
            let dep = m["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|i| i["kind"] == "Deployment" && i["metadata"]["name"] == "workspace")
                .unwrap();
            let dep_text = serde_json::to_string(dep).unwrap();
            assert!(
                !dep_text.contains("adm.dev/harness")
                    && !dep_text.contains("adm-agy-gateway")
                    && !dep_text.contains("agy-gateway-token")
                    && !dep_text.contains("ADM_AGY_GATEWAY"),
                "{label} Deployment must not contain agy gateway fields: {dep_text}"
            );
            // Coding harnesses (pi, claude, none) produce the exact same
            // Deployment and isolation policy byte-for-byte.
            if other.role == "coding" {
                assert_eq!(
                    policy_text,
                    serde_json::to_string(&pi_policy).unwrap(),
                    "{label} isolation policy must be byte-for-byte identical to Pi"
                );
                assert_eq!(
                    dep_text,
                    serde_json::to_string(&pi_deployment).unwrap(),
                    "{label} Deployment must be byte-for-byte identical to Pi"
                );
            }
        }
    }
}
