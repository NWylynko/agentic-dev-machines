mod agent_queue;
mod agent_slots;
mod agent_states;
mod agents_file;
mod agy_gateway;
mod agy_screen;
mod auto_name;
mod bot_key_schedule;
mod bot_keys;
mod bot_maker;
mod bot_messages;
mod claude_agents;
mod claude_login;
mod claude_usage;
mod client_release;
mod cluster;
mod cluster_requirements;
mod connectors;
mod controller_rollout;
mod create_dialogue;
mod dev_images;
mod diagnostics;
mod external_mcp;
mod failover;
mod helm_install;
mod herdr;
mod image_builds;
mod images;
mod infisical;
mod installation_defaults;
mod last_restart;
mod lease;
mod lifecycle;
mod lifecycle_http;
mod lifecycle_routes;
mod longhorn_storage;
mod loops;
mod lost_agents;
mod manager_messages;
mod models;
mod no_control;
mod node_cache;
mod node_files;
mod node_report;
mod pod_wait;
mod port_forward;
mod provider_auth;
mod provider_auth_routes;
mod published_releases;
mod refused_prompt;
mod registry_pull;
mod repo_registry;
mod repos;
mod runner;
mod runtime_access;
mod settings;
mod setup;
mod setup_connection;
mod setup_control_plane;
mod shell_sessions;
mod storage_classes;
mod storage_report;
mod system_log;
mod templates;
mod termination;
mod token_digest;
mod token_use;
mod turned_away;
mod update;
mod update_check;
mod workspace_egress;
mod workspace_power;
mod workspace_size;
mod workspace_tables;
mod workspaces;

use anyhow::{Context, Result, bail};
use clap::{CommandFactory, FromArgMatches, Parser, Subcommand, ValueEnum, parser::ValueSource};
use serde_json::{Value, json};
use std::{
    io::{IsTerminal, Read, Write},
    net::IpAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use workspaces::{CreateOptions, WorkspaceStore};

#[derive(Parser)]
#[command(
    name = "adm",
    version,
    about = "Isolated Kubernetes workspaces and durable unattended agents"
)]
pub struct Cli {
    #[arg(long, global = true, env = "ADM_STATE_DIR")]
    pub state_dir: Option<PathBuf>,
    #[arg(long, global = true, default_value = "kubectl")]
    pub kubectl: String,
    /// Host kubeconfig file list used by coding agents; defaults to ~/.kube/config.
    #[arg(long, global = true, env = "KUBECONFIG")]
    pub kubeconfig: Option<String>,
    #[arg(long, global = true, default_value = "http://127.0.0.1:7432")]
    pub runner_url: String,
    #[arg(
        long,
        global = true,
        env = "ADM_LIFECYCLE_URL",
        default_value = "http://127.0.0.1:7433"
    )]
    pub lifecycle_url: String,
    #[arg(skip)]
    pub lifecycle_url_explicit: bool,
    #[arg(skip)]
    pub lifecycle_forward: bool,
    #[arg(
        long,
        global = true,
        env = "ADM_LIFECYCLE_NAMESPACE",
        default_value = "adm-system"
    )]
    pub lifecycle_namespace: String,
    /// File containing the lifecycle service bearer token.
    #[arg(long, global = true, env = "ADM_LIFECYCLE_TOKEN_FILE")]
    pub lifecycle_token_file: Option<PathBuf>,
    #[arg(skip)]
    pub lifecycle_token_secret: bool,
    #[arg(
        long,
        global = true,
        env = "ADM_RUNTIME_STATUS_PORT",
        default_value_t = 7432
    )]
    pub runtime_status_port: u16,
    #[arg(skip)]
    pub lifecycle_fence: Option<lease::LeaseFence>,
    #[arg(skip)]
    pub lifecycle_operation_id: Option<String>,
    /// Why the command-scoped lifecycle port-forward failed; only `adm doctor`
    /// runs on without it, to report the cause.
    #[arg(skip)]
    pub lifecycle_connect_error: Option<String>,
    /// Runtime installation or development checkout containing the runner and terminal.
    #[arg(long, global = true, env = "ADM_PROJECT_DIR", default_value_os_t = default_project_dir())]
    pub project_dir: PathBuf,
    #[command(subcommand)]
    pub command: Action,
}

#[derive(Subcommand)]
pub enum Action {
    /// Create an isolated workspace or a repository-free bot.
    Create(CreateOptions),
    /// Print provisioning resources without mutating the cluster.
    Manifest(CreateOptions),
    /// Removed (TASK-255): prints `adm create NAME --harness claude` and `adm NAME`.
    #[command(hide = true, disable_help_flag = true)]
    Claude {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Open agent NAME in its own harness, like `adm attach NAME`.
    #[command(external_subcommand)]
    Open(Vec<String>),
    /// List cluster-owned workspaces.
    List {
        #[arg(long)]
        all: bool,
        /// Print workspace records as JSON, without each agent's first task (adm status NAME --json has it).
        #[arg(long)]
        json: bool,
    },
    /// Show a concise workspace, runtime, and agent summary.
    Status {
        name: String,
        /// Print the complete local, cluster, and agent records as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show detailed workspace, runtime, and agent diagnostics.
    Inspect {
        name: String,
        /// Print the complete local, cluster, and agent records as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Permanently stop a workspace and remove its owned resources.
    Destroy {
        name: String,
        /// Stable lifecycle operation UUID used to replay this deletion request.
        #[arg(long)]
        operation_id: Option<String>,
        /// Wait for the lifecycle owner to finish removing the workspace.
        #[arg(long)]
        wait: bool,
        /// Print the operation receipt, or with --wait the workspace record, as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Rebind a Kubernetes coding workspace to the selected client kubeconfig without replacing it.
    Reconnect {
        name: String,
        /// Print the workspace's connection as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Open an agent in its own harness (Pi, Claude Code or agy), like adm NAME.
    ///
    /// Leaving: in Claude Code, Ctrl-b d detaches and leaves it running. Ctrl-C goes to Claude Code, and twice quits it. In agy, Ctrl-b d leaves it and Ctrl-C goes to agy; it finishes its turn. In Pi, Ctrl-C detaches and the agent keeps running.
    Attach {
        name: String,
        /// Show runtime diagnostics (Pi only).
        #[arg(long)]
        diagnostics: bool,
        /// Open straight into a new conversation; the current one stays reachable with /resume.
        /// Refused while the agent is working.
        #[arg(long = "new")]
        new_conversation: bool,
    },
    /// Open a development shell in a new session that survives a dropped connection.
    Shell {
        name: String,
        /// Reattach to this live session instead of opening a new one (see `adm shells`).
        #[arg(conflicts_with_all = ["manage", "command"])]
        session: Option<String>,
        /// Expose current-workspace status, history, prompt, and abort inside this shell.
        #[arg(long)]
        manage: bool,
        #[arg(last = true)]
        command: Vec<String>,
    },
    /// List a workspace's live shell sessions.
    Shells { name: String },
    /// Run a command inside the development container.
    Exec {
        name: String,
        #[arg(last = true, required = true)]
        command: Vec<String>,
    },
    /// Forward a development port to this client while this command runs.
    Port {
        name: String,
        port: u16,
        #[arg(long)]
        local_port: Option<u16>,
        /// Address to listen on. Defaults to this device's loopback.
        #[arg(long, default_value = "127.0.0.1")]
        bind: String,
        /// Bind 0.0.0.0 and print every address other devices on this network can open.
        #[arg(long, conflicts_with = "bind")]
        lan: bool,
        /// Forward a port published by a Docker container, from the workspace's Docker engine.
        #[arg(long)]
        docker: bool,
    },
    /// Give an agent another name. Its ID, files, history and running work stay as they are.
    Rename {
        #[arg(value_name = "OLD|ID")]
        workspace: String,
        #[arg(value_name = "NEW")]
        new_name: String,
        /// Print the workspace record as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Send work without keeping a terminal attached.
    Prompt {
        name: String,
        message: String,
        /// Switch a Pi agent to this model first, as PROVIDER/MODEL_ID from a logged-in provider;
        /// it stays on it. Refused while the agent is working.
        #[arg(long, value_name = "PROVIDER/MODEL_ID")]
        model: Option<String>,
        #[arg(long)]
        request_id: Option<String>,
        /// Wait for the turn this prompt starts to end, then print the agent's final reply
        /// (exit 1 with the error if the turn failed).
        #[arg(long)]
        wait: bool,
        /// With --wait: give up waiting after this long (e.g. 90s, 5m; default 10m). The turn
        /// keeps running.
        #[arg(long, requires = "wait", value_name = "DURATION", value_parser = parse_wait_duration)]
        timeout: Option<std::time::Duration>,
        /// Which conversation takes this prompt: `clear` starts the agent on a new, empty
        /// conversation with it (only while idle; code, commits and files stay), `continue`
        /// keeps the current one even when its prompt cache went cold and reloading it costs a
        /// lot. Omitted: the current one, refused for a Claude Code agent whose cache is cold.
        #[arg(long, value_enum, value_name = "CHOICE")]
        conversation: Option<PromptConversation>,
        /// Shorthand for `--conversation clear`.
        #[arg(long, conflicts_with = "conversation")]
        clear: bool,
        /// Print the runner's answer; with --wait, that includes the turn, as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Stop current work; optionally include background loops.
    Abort {
        name: String,
        #[arg(long)]
        background: bool,
        /// Print the agent's state after the abort as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Empty a bot's chat; its files, loops, goals and wakeup stay.
    ///
    /// Refuses while the bot works, waits for an answer or has unsent text in
    /// its input box. The old chat stays in /resume.
    Clear {
        /// Bot name or immutable ID.
        name: String,
        /// Print the answer as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Print a session's persisted history, as JSON.
    History {
        name: String,
        #[arg(long, default_value_t = 0)]
        after: u64,
    },
    /// Start a stopped workspace and wait until it is ready.
    ///
    /// It gets its files, repositories and agent history back, on the images last
    /// recorded for it. A coding agent the cluster queues waits for a slot again;
    /// it starts by itself when one is free, also if you stop waiting here.
    /// Cancels a stop that still waits for the agent's work.
    Start {
        name: String,
        /// Print the workspace record as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Explain workspace runtime ownership (no host runner).
    Serve,
    /// Run the in-cluster lifecycle owner.
    LifecycleServe {
        #[arg(long, default_value = "0.0.0.0")]
        host: String,
        #[arg(long, default_value_t = 7433)]
        port: u16,
    },
    /// What the lifecycle becomes when Kubernetes stops it: gives up its Lease.
    #[command(name = "__release-lease", hide = true)]
    ReleaseLease {
        #[arg(long)]
        holder: String,
        #[arg(long)]
        epoch: u64,
    },
    /// Run the in-cluster node failover sweep (the adm-failover Deployment).
    #[command(hide = true)]
    FailoverServe {
        /// Sweep once and exit.
        #[arg(long)]
        once: bool,
    },
    /// Keep this node's shared cache folder under its cap (the adm-node-cache DaemonSet).
    #[command(hide = true)]
    NodeCacheServe {
        /// The node cache folder.
        #[arg(long, default_value = node_cache::NODE_CACHE_MOUNT)]
        root: PathBuf,
        /// Sweep once and exit.
        #[arg(long)]
        once: bool,
    },
    /// Keep a foreground loopback connection to the lifecycle service.
    LifecycleForward,
    /// Stop a workspace and free its CPU, memory and agent slot, keeping its work.
    ///
    /// Kept: ~, /repos (commits, branches, uncommitted edits) and the agent's history.
    /// Lost: running shells and dev servers, and everything on the scratch disk, which is
    /// caches, git-ignored files in /repos (node_modules, build output, .env files) and all
    /// Docker state (images, containers, volumes and databases in them).
    ///
    /// A busy agent finishes first: the stop waits for its turn, running loop iteration and
    /// active goals, and it takes no new work meanwhile. Ctrl-C leaves the stop pending; run it
    /// again to pick it up, or adm start NAME to cancel it. adm start, or any command that
    /// needs the workspace, starts it again.
    Stop {
        name: String,
        /// Abort the agent's current work and stop now.
        #[arg(long)]
        force: bool,
        /// Print the workspace record as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Check prerequisites, cluster access, storage, and lifecycle health.
    Doctor {
        /// StorageClass to inspect; otherwise use the configured default.
        #[arg(long, default_value = "adm-replicated", hide_default_value = true)]
        storage_class: String,
        /// Print the complete diagnostic report as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show each node's disk room, what uses it, and what can be removed.
    Storage {
        /// Print the report as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show each node's memory and CPU: what it has, what is used now, and what workspaces reserve and may use.
    Nodes {
        /// Print the report as JSON, in bytes and cores.
        #[arg(long)]
        json: bool,
    },
    /// Show where coding agents' time went: queued, starting, working, idle, stopped, with averages per project.
    ///
    /// Destroyed agents are included. With NAME, lists each change and when it happened.
    Timeline {
        /// Only these agents, by name or ID.
        #[arg(value_name = "NAME|ID")]
        names: Vec<String>,
        /// Agents that changed within this time, such as 24h or 7d [default: 7d, or any time with NAME]
        #[arg(long, value_parser = loops::parse_interval)]
        since: Option<u64>,
        /// Print every agent's states, and the averages, as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Show how much of the Claude 5-hour and 7-day limits is used, and when they reset.
    ///
    /// The newest numbers any running Claude Code agent or bot got, with their age.
    /// With --by, the tokens that agents and bots used instead, destroyed ones included.
    Usage {
        /// Show the tokens used per ticket, agent or model.
        #[arg(long, value_enum)]
        by: Option<token_use::By>,
        /// With --by: tokens used within this time, such as 24h or 30d [default: 7d]
        #[arg(long, value_parser = loops::parse_interval, requires = "by")]
        since: Option<u64>,
        /// Print the numbers as JSON; one that isn't known is null.
        #[arg(long)]
        json: bool,
    },
    /// The cluster image cache and the images in each workspace's Docker.
    Images {
        #[command(subcommand)]
        command: images::ImagesAction,
    },
    /// Print the logs of the cluster-owned ADM services, merged in time order.
    SystemLog {
        /// Only this service (lifecycle, provider-auth, failover, node-cache, external-mcp).
        #[arg(long)]
        service: Option<String>,
        /// How far back to read, as a kubectl duration (e.g. 10m, 6h).
        #[arg(long, default_value = "1h")]
        since: String,
        /// Keep streaming new lines as they arrive.
        #[arg(long)]
        follow: bool,
    },
    /// Configure workspace defaults and optionally install the cluster controller.
    Setup(storage_classes::StorageOptions),
    /// Connect this client to an already-installed cluster without changing it.
    Connect,
    /// Update the managed CLI and the cluster's controller; workspaces keep their images.
    Update {
        /// Install a specific published release tag.
        #[arg(long)]
        version: Option<String>,
        /// Use an explicit release asset directory.
        #[arg(long)]
        base_url: Option<String>,
        /// Removed (TASK-226): refused with a pointer to `adm update-workspace`.
        #[arg(long = "workspace", hide = true)]
        workspaces: Vec<String>,
        /// Removed with `--workspace`; accepted only to refuse it the same way.
        #[arg(long, hide = true)]
        operation_id: Option<String>,
    },
    /// Change a running workspace's memory and CPU limits in place, without replacing its Pod.
    #[command(group = clap::ArgGroup::new("size").required(true).multiple(true))]
    Resize {
        #[arg(value_name = "NAME|ID")]
        workspace: String,
        /// New CPU limit (for example 4 or 1500m), for the agent and, in a coding workspace, its Docker engine.
        #[arg(long, group = "size")]
        cpu: Option<String>,
        /// New memory limit (for example 8Gi), for the agent and, in a coding workspace, its Docker engine.
        #[arg(long, group = "size")]
        memory: Option<String>,
    },
    /// Move workspaces to the installed ADM release's images, without updating ADM itself.
    ///
    /// A workspace on a custom image moves to the `latest` build of that image's repository.
    #[command(name = "update-workspace")]
    UpdateWorkspace {
        /// Workspace names or immutable IDs, updated one at a time in this order.
        #[arg(required = true, value_name = "NAME|ID")]
        workspaces: Vec<String>,
        /// Resume the same durable workspace update operation (one workspace only).
        #[arg(long)]
        operation_id: Option<String>,
        /// Role image to run instead of the release's adm-code/adm-bot or a custom image's `latest` build (one workspace only).
        #[arg(long, value_name = "IMAGE")]
        image: Option<String>,
        /// Bot only: give the bot a headless Chromium browser in a separate, isolated Pod that can reach only the public internet.
        #[arg(long)]
        browser: bool,
    },
    #[command(name = "__update-services", hide = true)]
    UpdateServices {
        #[arg(long = "workspace")]
        workspaces: Vec<String>,
        #[arg(long)]
        operation_id: Option<String>,
    },
    /// Generate shell completion scripts.
    Completions { shell: CompletionShell },
    /// Authenticate a provider for every workspace in this ADM installation.
    Login { provider: Option<String> },
    /// Revoke the shared provider login.
    Logout { provider: String },
    /// Manage this installation's MCP connectors and which new workspaces get them.
    Mcp {
        #[command(subcommand)]
        command: connectors::McpAction,
    },
    /// List, set, run and stop what agents have scheduled: loops, goals and the pending wakeup.
    Loops {
        #[command(subcommand)]
        command: loops::LoopsAction,
    },
    /// Connect the cluster to GitHub for every coding workspace and repository.
    Repos {
        #[command(subcommand)]
        command: repos::ReposAction,
    },
    /// Give every coding workspace's shells a short-lived Infisical token (INFISICAL_TOKEN) from one machine identity.
    Infisical {
        #[command(subcommand)]
        command: infisical::InfisicalAction,
    },
    /// Serve this CLI to Claude (iOS, claude.ai, Desktop, Claude Code) as an MCP connector, and approve or revoke its clients.
    #[command(name = "external-mcp")]
    ExternalMcp {
        #[command(subcommand)]
        command: external_mcp::ExternalMcpAction,
    },
    /// Let one service, such as your own website, pass your messages to one bot and read its answers.
    #[command(name = "bot-key")]
    BotKey {
        #[command(subcommand)]
        command: bot_keys::BotKeyAction,
    },
    /// Let one service, such as your own website, make bots without control, and list and delete those.
    #[command(name = "bot-maker-key")]
    BotMakerKey {
        #[command(subcommand)]
        command: bot_maker::BotMakerKeyAction,
    },
    /// Edit the installation-wide AGENTS.md shared by every coding agent.
    #[command(name = "agents-file")]
    AgentsFile {
        /// Print the saved document and its revision instead of editing it.
        #[arg(long)]
        show: bool,
    },
    /// Show and change installation settings (default harness, models, timezone); no arguments lists them, and edits one in a terminal.
    Settings {
        #[command(subcommand)]
        action: Option<settings::SettingsAction>,
    },
    /// Save named sets of create options, and MCP tools to hide, for adm create --template NAME.
    Template {
        #[command(subcommand)]
        action: templates::TemplateAction,
    },
    /// Bridge explicit Herdr lifecycle events to workspace ownership.
    Herdr {
        #[command(subcommand)]
        command: Option<herdr::HerdrAction>,
    },
    /// Run Chromium automation inside a development workspace.
    Browser {
        name: String,
        url: String,
        /// Save a PNG of the page to this path on the client.
        #[arg(long)]
        screenshot: Option<String>,
        /// Show Chromium stderr, including dbus and zygote startup noise.
        #[arg(long)]
        verbose: bool,
    },
}

/// `adm prompt --conversation` (ADM-188): the runner input's `conversation`.
#[derive(Clone, Copy, ValueEnum)]
pub enum PromptConversation {
    /// Keep the current conversation, reloading it even when its cache went cold.
    Continue,
    /// Start a new, empty conversation with this prompt as its first.
    Clear,
}

impl PromptConversation {
    fn as_input_field(self) -> &'static str {
        match self {
            PromptConversation::Continue => "continue",
            PromptConversation::Clear => "clear",
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
pub enum CompletionShell {
    /// Z shell.
    Zsh,
}

fn default_project_dir() -> PathBuf {
    if let Ok(executable) = std::env::current_exe()
        && let Some(root) = executable.parent().and_then(|bin| bin.parent())
        && (root.join("runtime").is_dir() || root.join("VERSION").is_file())
    {
        return root.to_path_buf();
    }
    let compiled = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    if compiled.join("packages/runner/src/main.ts").is_file() {
        return compiled;
    }
    if let Ok(mut current) = std::env::current_dir() {
        loop {
            if current.join("packages/runner/src/main.ts").is_file() {
                return current;
            }
            if !current.pop() {
                break;
            }
        }
    }
    compiled
}

/// `adm --version`: the release this client was installed from, the same name
/// the lifecycle's release has (`adm doctor`), beside the crate's version.
fn version_text() -> &'static str {
    let project_dir = std::env::var_os("ADM_PROJECT_DIR")
        .filter(|path| !path.is_empty())
        .map_or_else(default_project_dir, PathBuf::from);
    let release = client_release::installed_release(&project_dir)
        .ok()
        .flatten()
        .unwrap_or_else(|| "unreleased build".to_owned());
    // clap keeps the version for the whole run.
    Box::leak(format!("{} ({release})", env!("CARGO_PKG_VERSION")).into_boxed_str())
}

/// The global connection options work on every command, and only `adm --help`
/// lists them: repeated in each command's help they drown its own (ADM-82).
/// Before `build()`, which copies a global option only to the commands that
/// don't have it yet, each command gets its own hidden copy.
fn hide_connection_options(command: &mut clap::Command) {
    let global = command
        .get_arguments()
        .filter(|argument| argument.is_global_set())
        .map(|argument| argument.clone().hide(true))
        .collect::<Vec<_>>();
    for subcommand in command.get_subcommands_mut() {
        *subcommand = std::mem::take(subcommand)
            .args(global.clone())
            .after_help("Connection options, for every command: adm --help");
        hide_connection_options(subcommand);
    }
}

impl Cli {
    fn clone_for_lifecycle(&self) -> Self {
        Self {
            state_dir: self.state_dir.clone(),
            kubectl: self.kubectl.clone(),
            kubeconfig: self.kubeconfig.clone(),
            runner_url: self.runner_url.clone(),
            lifecycle_url: self.lifecycle_url.clone(),
            lifecycle_url_explicit: self.lifecycle_url_explicit,
            lifecycle_forward: self.lifecycle_forward,
            lifecycle_namespace: self.lifecycle_namespace.clone(),
            lifecycle_token_file: self.lifecycle_token_file.clone(),
            lifecycle_token_secret: self.lifecycle_token_secret,
            runtime_status_port: self.runtime_status_port,
            lifecycle_fence: self.lifecycle_fence.clone(),
            lifecycle_operation_id: self.lifecycle_operation_id.clone(),
            lifecycle_connect_error: None,
            project_dir: self.project_dir.clone(),
            command: Action::LifecycleServe {
                host: "0.0.0.0".into(),
                port: 7433,
            },
        }
    }
    fn help_command() -> clap::Command {
        const WORKSPACE: &[&str] = &[
            "create",
            "list",
            "status",
            "inspect",
            "stop",
            "start",
            "destroy",
            "rename",
            "reconnect",
            "attach",
            "shell",
            "shells",
            "exec",
            "port",
            "prompt",
            "abort",
            "clear",
            "history",
            "loops",
            "browser",
        ];
        let mut command = Self::command().version(version_text());
        hide_connection_options(&mut command);
        command.build();
        // Every visible subcommand outside WORKSPACE lands under management, so a
        // new command can never be missing from the top-level help.
        let help_line = |subcommand: &clap::Command| {
            format!(
                "  {:<16} {}",
                subcommand.get_name(),
                subcommand.get_about().unwrap_or_default()
            )
        };
        let workspace = WORKSPACE
            .iter()
            .map(|name| {
                help_line(
                    command
                        .find_subcommand(name)
                        .expect("workspace help command"),
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let workspace = format!(
            "  {:<16} {}\n{workspace}",
            "NAME",
            "Open agent NAME in its own harness (Pi, Claude Code or agy), like adm attach NAME; leave Claude Code and agy with Ctrl-b d (Ctrl-C goes to them)"
        );
        let management = command
            .get_subcommands()
            .filter(|subcommand| {
                !subcommand.is_hide_set() && !WORKSPACE.contains(&subcommand.get_name())
            })
            .map(help_line)
            .collect::<Vec<_>>()
            .join("\n");
        let template = format!(
            "{{before-help}}{{name}} {{version}}\n{{about-with-newline}}{{usage-heading}} {{usage}}\n\nWorkspace use:\n{workspace}\n\nADM management:\n{management}\n\nOptions:\n{{options}}{{after-help}}"
        );
        command = command.help_template(template);
        command
    }

    pub fn checkout_file(&self, relative: &str) -> Result<PathBuf> {
        let path = self.project_dir.join(relative);
        anyhow::ensure!(
            path.is_file(),
            "missing {relative} under {}; reinstall with install.sh, or pass --project-dir pointing at an ADM checkout",
            self.project_dir.display()
        );
        Ok(path)
    }

    pub fn runtime_command(&self, component: &str) -> Result<Command> {
        let mut command = Command::new("node");
        command.current_dir(&self.project_dir);
        if self.project_dir.join("runtime").is_dir() {
            command.arg(self.checkout_file(&format!("runtime/{component}.mjs"))?);
        } else if component == "shell-management" {
            command
                .args(["--import", "tsx"])
                .arg(self.checkout_file("packages/runner/src/shell-management.ts")?);
        } else {
            command
                .args(["--import", "tsx"])
                .arg(self.checkout_file(&format!("packages/{component}/src/main.ts"))?);
        }
        Ok(command)
    }

    pub fn state_path(&self) -> PathBuf {
        self.state_dir.clone().unwrap_or_else(|| {
            std::env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    PathBuf::from(std::env::var_os("HOME").expect("HOME must be set"))
                        .join(".local/share")
                })
                .join("adm")
        })
    }
    pub fn kubeconfig_reference(&self) -> Result<String> {
        let configured = self.kubeconfig.as_deref().filter(|value| !value.is_empty());
        let value = if let Some(configured) = configured {
            configured.to_owned()
        } else {
            let default = PathBuf::from(
                std::env::var_os("HOME").context("HOME must be set when KUBECONFIG is unset")?,
            )
            .join(".kube/config");
            let default = if default.is_absolute() {
                default
            } else {
                std::env::current_dir()?.join(default)
            };
            default
                .into_os_string()
                .into_string()
                .map_err(|_| anyhow::anyhow!("default kubeconfig path must be valid UTF-8"))?
        };
        let paths = value
            .split(':')
            .map(|entry| {
                anyhow::ensure!(
                    !entry.is_empty(),
                    "KUBECONFIG must not contain empty path entries"
                );
                let path = PathBuf::from(entry);
                let absolute = if path.is_absolute() {
                    path
                } else {
                    std::env::current_dir()?.join(path)
                };
                let text = absolute
                    .into_os_string()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("KUBECONFIG paths must be valid UTF-8"))?;
                anyhow::ensure!(
                    !text.contains('\0'),
                    "KUBECONFIG paths must not contain NUL bytes"
                );
                Ok(text)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(paths.join(":"))
    }
    pub fn kubectl_command(&self) -> Result<Command> {
        let mut command = Command::new(&self.kubectl);
        command.env("KUBECONFIG", self.kubeconfig_reference()?);
        Ok(command)
    }
    pub fn store(&self) -> Result<WorkspaceStore> {
        WorkspaceStore::open_fenced(
            &self.state_path(),
            self.lifecycle_fence
                .as_ref()
                .map_or(0, lease::LeaseFence::epoch),
        )
    }
    pub fn workspace(
        &self,
        name_or_id: &str,
        include_deleted: bool,
    ) -> Result<workspaces::Workspace> {
        find_workspace(&self.workspaces(true)?, name_or_id, include_deleted).cloned()
    }
    pub fn active_workspace(&self, name_or_id: &str) -> Result<workspaces::Workspace> {
        let workspace = self.workspace(name_or_id, false)?;
        anyhow::ensure!(
            workspace.phase != "deleting",
            "workspace {} has been deleted",
            workspace.name
        );
        Ok(workspace)
    }
    /// For commands that need the Pod: starts a stopped workspace (ADM-68).
    pub fn awake_workspace(&self, name_or_id: &str) -> Result<workspaces::Workspace> {
        workspace_power::awake(self, self.active_workspace(name_or_id)?)
    }
    pub fn workspaces(&self, include_deleted: bool) -> Result<Vec<workspaces::Workspace>> {
        let items: Vec<workspaces::Workspace> =
            serde_json::from_value(self.request_lifecycle("GET", "/v1/workspaces", None)?)?;
        Ok(items
            .into_iter()
            .filter(|workspace| include_deleted || workspace.phase != "deleted")
            .collect())
    }
    pub fn request_lifecycle(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value> {
        if self.lifecycle_token_secret && self.lifecycle_token_file.is_none() {
            let token = lifecycle::client_token(self)?;
            return lifecycle::request_with_token(
                &self.lifecycle_url,
                Some(&token),
                method,
                path,
                body,
            );
        }
        lifecycle::request(
            &self.lifecycle_url,
            self.lifecycle_token_file.as_deref(),
            method,
            path,
            body,
        )
    }
    pub fn request_lifecycle_wait(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value> {
        if self.lifecycle_token_secret && self.lifecycle_token_file.is_none() {
            let token = lifecycle::client_token(self)?;
            return lifecycle::request_with_token_wait(
                &self.lifecycle_url,
                Some(&token),
                method,
                path,
                body,
            );
        }
        lifecycle::request_wait(
            &self.lifecycle_url,
            self.lifecycle_token_file.as_deref(),
            method,
            path,
            body,
        )
    }
    pub fn wait_for_lifecycle_workspace(
        &self,
        operation_id: &str,
        workspace_id: &str,
        action: &str,
        name: &str,
    ) -> Result<workspaces::Workspace> {
        // The lifecycle bounds every operation, and refreshes a waiting one's
        // `updatedAt` every few seconds: give up only on one that stands still.
        let limit = Duration::from_secs(210);
        let mut deadline = Instant::now() + limit;
        let mut last_update = Value::Null;
        let mut last_stage = String::new();
        loop {
            let receipt =
                self.request_lifecycle("GET", &format!("/v1/operations/{operation_id}"), None)?;
            if receipt["updatedAt"] != last_update {
                last_update = receipt["updatedAt"].clone();
                deadline = Instant::now() + limit;
            }
            let stage = receipt["stage"].as_str().unwrap_or("pending");
            if stage != last_stage {
                eprintln!("adm: {action} {name}: {stage}");
                last_stage = stage.to_owned();
            }
            if matches!(
                receipt["status"].as_str(),
                Some("completed" | "failed" | "superseded")
            ) {
                if let Some(stages) = receipt["timings"]["stages"].as_object() {
                    for (stage, timing) in stages {
                        if let (Some(outcome), Some(elapsed)) =
                            (timing["status"].as_str(), timing["elapsedSeconds"].as_f64())
                        {
                            eprintln!("adm: {action} {name}: {stage} {outcome} in {elapsed:.3}s");
                        }
                    }
                }
                if let Some(split) = pod_wait::describe_split(&receipt["timings"]["podWait"]) {
                    eprintln!("adm: {action} {name}: Pod: {split}");
                }
                if let Some(elapsed) = receipt["timings"]["elapsedSeconds"].as_f64() {
                    eprintln!("adm: {action} {name}: {stage} in {elapsed:.3}s");
                }
            }
            match receipt["status"].as_str() {
                // Waiting in Kueue's line (ADM-184): created, not started.
                Some("completed" | agent_queue::QUEUED) => {
                    let value = self.request_lifecycle(
                        "GET",
                        &format!("/v1/workspaces/{workspace_id}"),
                        None,
                    )?;
                    return serde_json::from_value(value)
                        .context("decode completed lifecycle workspace");
                }
                Some("failed") => anyhow::bail!(
                    "{}",
                    receipt["lastError"]
                        .as_str()
                        .unwrap_or("lifecycle operation failed")
                ),
                // A newer update replaced this one (TASK-163).
                Some("superseded") => anyhow::bail!(
                    "{action} {name}: operation {operation_id} was superseded by update operation {}; it will not run again",
                    receipt["supersededBy"].as_str().unwrap_or("unknown")
                ),
                _ => {}
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "{action} {name} is still pending; operation {operation_id} can be inspected or replayed"
            );
            thread::sleep(Duration::from_millis(100));
        }
    }
    pub fn check_lifecycle_fence(&self) -> Result<()> {
        if let Some(fence) = &self.lifecycle_fence {
            lease::verify(fence)?;
        }
        Ok(())
    }
    pub fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        let id = path
            .strip_prefix("/v1/workspaces/")
            .and_then(|path| path.split('/').next())
            .context("workspace runtime request must target an immutable workspace ID")?;
        let workspace = self.workspace(id, false)?;
        runtime_access::request(self, &workspace, method, path, body)
    }
}

/// How long `adm prompt --wait` waits without `--timeout` (TASK-244).
const DEFAULT_PROMPT_WAIT: Duration = Duration::from_secs(600);

/// `--timeout` of `adm prompt --wait`: `90s`, `5m`, `1h`, or plain seconds,
/// from 1 s to 1 h (the runner's bound).
fn parse_wait_duration(value: &str) -> std::result::Result<Duration, String> {
    let (number, unit) = match value.find(|c: char| !c.is_ascii_digit()) {
        Some(index) => value.split_at(index),
        None => (value, "s"),
    };
    let seconds = number
        .parse::<u64>()
        .ok()
        .and_then(|number| match unit {
            "s" => Some(number),
            "m" => number.checked_mul(60),
            "h" => number.checked_mul(3600),
            _ => None,
        })
        .filter(|seconds| (1..=3600).contains(seconds))
        .ok_or_else(|| format!("{value} is not a duration from 1s to 1h, such as 90s or 5m"))?;
    Ok(Duration::from_secs(seconds))
}

fn format_wait(duration: Duration) -> String {
    let seconds = duration.as_secs();
    if seconds.is_multiple_of(3600) {
        format!("{}h", seconds / 3600)
    } else if seconds.is_multiple_of(60) {
        format!("{}m", seconds / 60)
    } else {
        format!("{seconds}s")
    }
}

/// Prints the final reply of a waited-for turn, or fails with why there is none.
/// With `--json` the answer is already printed, and only the failure is left.
fn finish_prompt_wait(name: &str, turn: &Value, timeout: Duration, json: bool) -> Result<()> {
    match turn["status"].as_str() {
        Some("completed") => {
            if !json {
                println!("{}", turn["reply"].as_str().unwrap_or_default());
            }
            Ok(())
        }
        Some("failed") => anyhow::bail!(
            "{name}'s turn failed: {}",
            turn["error"].as_str().unwrap_or("no cause reported")
        ),
        Some("running") => anyhow::bail!(
            "{name} is still running after {}; the turn continues. Follow it with adm status {name} and adm history {name}",
            format_wait(timeout)
        ),
        Some("waiting") => {
            // None while Claude hasn't written its question down yet, and for
            // a screen that isn't a question (ADM-343).
            let question = question_lines(turn);
            let separator = if question.is_empty() { "" } else { ":\n" };
            anyhow::bail!(
                "{name} is waiting on its own question; answer it with adm {name}{separator}{}",
                question.join("\n")
            )
        }
        _ => anyhow::bail!(
            "the workspace runtime did not report how the turn ended (it may predate adm prompt --wait; run adm update-workspace {name}): {turn}"
        ),
    }
}

pub fn print_json(value: &impl serde::Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn workspace_activity(workspace: &workspaces::Workspace) -> Value {
    if workspace.phase == "deleted" {
        json!({"status":"deleted"})
    } else if !workspace.agent_enabled {
        // Only a workspace with no agent (harness none, TASK-268). When it is
        // ready and its runtime could not be read, report that instead of
        // hiding it behind `none` (ADM-340).
        if workspace.phase == "ready"
            && let Some(activity) = workspace
                .runtime_status
                .as_ref()
                .and_then(|status| status.get("activity"))
            && activity["status"] == "unavailable"
        {
            activity.clone()
        } else {
            json!({"status":"none"})
        }
    } else {
        workspace
            .runtime_status
            .as_ref()
            .and_then(|status| status.get("activity"))
            .cloned()
            .unwrap_or_else(
                || json!({"status":"unavailable","error":"runtime status is unavailable"}),
            )
    }
}

/// The workspace `name_or_id` means: an ID first, then the live one of that
/// name, then a deleted one.
fn find_workspace<'a>(
    items: &'a [workspaces::Workspace],
    name_or_id: &str,
    include_deleted: bool,
) -> Result<&'a workspaces::Workspace> {
    let live = |workspace: &&workspaces::Workspace| workspace.phase != "deleted";
    items
        .iter()
        .find(|workspace| workspace.id == name_or_id && (include_deleted || live(workspace)))
        .or_else(|| {
            items
                .iter()
                .find(|workspace| workspace.name == name_or_id && live(workspace))
        })
        .or_else(|| {
            items
                .iter()
                .find(|workspace| include_deleted && workspace.name == name_or_id)
        })
        .with_context(|| format!("workspace not found: {name_or_id}"))
}

/// Names the bots behind an agent (ADM-256): `managerName` beside `manager`,
/// and `createdBy`/`createdByName`, the first manager it had. `all` has the
/// deleted workspaces too, since a bot that is gone may have created it. By
/// ID, so another bot with the old one's name is never taken for it.
fn name_managers(report: &mut Value, all: &[workspaces::Workspace]) {
    let Some(manager) = report["manager"].as_str().map(str::to_owned) else {
        return;
    };
    let creator = report["previous_managers"][0]
        .as_str()
        .unwrap_or(&manager)
        .to_owned();
    let name = |id: &str| {
        all.iter()
            .find(|workspace| workspace.id == id)
            .map(|workspace| workspace.name.as_str())
    };
    report["managerName"] = json!(name(&manager));
    report["createdByName"] = json!(name(&creator));
    report["createdBy"] = json!(creator);
}

/// `adm-dev`, or `homelab (from old-bot)` for an agent another bot created.
/// A bot without a record goes by its ID.
fn manager_text(workspace: &Value) -> String {
    let bot = |name: &str, id: &str| {
        workspace[name]
            .as_str()
            .or(workspace[id].as_str())
            .map(str::to_owned)
    };
    let Some(manager) = bot("managerName", "manager") else {
        return "—".to_owned();
    };
    match bot("createdByName", "createdBy") {
        Some(creator) if workspace["createdBy"] != workspace["manager"] => {
            format!("{manager} (from {creator})")
        }
        _ => manager,
    }
}

fn workspace_list_value(
    workspace: &workspaces::Workspace,
    all: &[workspaces::Workspace],
) -> Result<Value> {
    let mut value = serde_json::to_value(workspace)?;
    name_managers(&mut value, all);
    value["activity"] = workspace_activity(workspace);
    Ok(value)
}

/// Which agent works in a workspace (TASK-240): `claude` for a Claude Code
/// agent (spec `harness`, Pi takes no turns), `claude+pi` when Claude Code was
/// started next to Pi (the removed `adm claude`/`--claude`; the runner reports
/// the in-Pod marker as `claudeCode`), else `pi`. `adm update` refuses while a
/// `claude+pi` workspace exists (TASK-255). `none` is a workspace with no
/// agent, just a shell (TASK-268).
fn workspace_harness(workspace: &Value) -> &'static str {
    if workspace["harness"] == claude_agents::CLAUDE_HARNESS {
        claude_agents::CLAUDE_HARNESS
    } else if workspace["harness"] == claude_agents::AGY_HARNESS {
        claude_agents::AGY_HARNESS
    } else if workspace["harness"] == claude_agents::NO_AGENT_HARNESS {
        claude_agents::NO_AGENT_HARNESS
    } else if workspace["runtime_status"]["claudeCode"] == true {
        "claude+pi"
    } else {
        "pi"
    }
}

const WORKSPACE_SUMMARY_HEADERS: [&str; 12] = [
    "NAME",
    "ROLE",
    "HARNESS",
    "PHASE",
    "AGENT CONFIG",
    "RUNTIME",
    "ACTIVITY",
    "MANAGER",
    "DISK",
    "RELEASE",
    "NODE",
    "ID",
];

/// The ADM release a workspace runs (TASK-226): the tag of its
/// `workspace_image`, which is always the release's stock `adm-workspace`
/// image, even when the role image is custom. `None` for an untagged image.
pub(crate) fn workspace_release(workspace_image: &str) -> Option<&str> {
    let image = workspace_image
        .split_once('@')
        .map_or(workspace_image, |(name, _)| name);
    let (name, tag) = image.rsplit_once(':')?;
    (!tag.contains('/') && !name.is_empty() && !tag.is_empty()).then_some(tag)
}

fn workspace_summary(workspace: &Value, activity: &Value) -> [String; 12] {
    let phase = workspace["phase"].as_str().unwrap_or("unknown");
    let runtime = workspace.get("runtime_status").unwrap_or(&Value::Null);
    let (runtime_readiness, node) = if phase == "deleted" {
        ("deleted".to_owned(), "—".to_owned())
    } else if runtime["error"].is_string() && runtime["podPhase"] != "Failed" {
        ("unavailable".to_owned(), "—".to_owned())
    } else {
        let pod_phase = runtime["podPhase"].as_str().unwrap_or("Unknown");
        let readiness = if runtime["podPhase"] == "Queued" {
            "queued".to_owned()
        } else if runtime["podPhase"] == "Stopped" {
            "stopped".to_owned()
        } else if runtime["podPhase"] == "Missing" {
            "missing".to_owned()
        } else if runtime["podPhase"] == "Failed" {
            "NotReady (Failed)".to_owned()
        } else if runtime["ready"] == true {
            "Ready".to_owned()
        } else if pod_phase == "Pending" {
            "Pending".to_owned()
        } else if pod_phase == "Unknown" {
            "unavailable".to_owned()
        } else {
            format!("NotReady ({pod_phase})")
        };
        let node = runtime["nodeName"]
            .as_str()
            .filter(|node| !node.is_empty())
            .unwrap_or("—");
        (readiness, node.to_owned())
    };
    [
        workspace["name"].as_str().unwrap_or("unknown").to_owned(),
        workspace["role"].as_str().unwrap_or("unknown").to_owned(),
        workspace_harness(workspace).to_owned(),
        phase.to_owned(),
        if workspace["agent_enabled"] == true {
            "enabled".to_owned()
        } else {
            "disabled".to_owned()
        },
        runtime_readiness,
        match activity["status"].as_str() {
            _ if let Some(idle) = workspace_power::describe_idle(workspace, activity) => idle,
            Some(agent_queue::QUEUED) => agent_queue::describe_place(activity),
            Some(status) => status.to_owned(),
            None => "unavailable".to_owned(),
        },
        manager_text(workspace),
        // Real bytes Longhorn stores for the workspace (work + scratch, per copy).
        match workspace["runtime_status"]["diskBytes"].as_u64() {
            _ if phase == "deleted" => "—".to_owned(),
            Some(bytes) => longhorn_storage::gib(bytes),
            None if workspace["runtime_status"]["diskUnavailable"].is_string() => "—".to_owned(),
            None => "unknown".to_owned(),
        },
        workspace["workspace_image"]
            .as_str()
            .and_then(workspace_release)
            .unwrap_or("—")
            .to_owned(),
        node,
        workspace["id"].as_str().unwrap_or("unknown").to_owned(),
    ]
}

fn print_workspace_summaries(summaries: &[[String; 12]]) {
    let widths = std::array::from_fn::<_, 12, _>(|column| {
        summaries
            .iter()
            .map(|row| row[column].len())
            .max()
            .unwrap_or(0)
            .max(WORKSPACE_SUMMARY_HEADERS[column].len())
    });
    for (index, header) in WORKSPACE_SUMMARY_HEADERS.iter().enumerate() {
        if index > 0 {
            print!("  ");
        }
        print!("{header:<width$}", width = widths[index]);
    }
    println!();
    for row in summaries {
        for (index, value) in row.iter().enumerate() {
            if index > 0 {
                print!("  ");
            }
            print!("{value:<width$}", width = widths[index]);
        }
        println!();
    }
}

fn print_workspace_list(items: &[Value]) {
    workspace_tables::print(items);
    for workspace in items {
        print_summary_errors(workspace);
    }
}

fn workspace_list_report(
    items: &[&workspaces::Workspace],
    all: &[workspaces::Workspace],
) -> Result<Vec<Value>> {
    items
        .iter()
        .map(|workspace| {
            let mut report = serde_json::to_value(workspace)?;
            // A Claude agent's whole first task, thousands of tokens each, is
            // no part of a list (ADM-82).
            if let Some(report) = report.as_object_mut() {
                report.remove("prompt");
            }
            name_managers(&mut report, all);
            report["requested_model"] = report["model"].clone();
            report["release"] = json!(workspace_release(&workspace.workspace_image));
            report["activity"] = workspace_activity(workspace);
            let selected_model = workspace
                .runtime_status
                .as_ref()
                .and_then(|status| status.get("selectedModel"))
                .cloned()
                .unwrap_or(Value::Null);
            report["effective_model"] = selected_model.clone();
            report["model"] = selected_model;
            report["harness"] = json!(workspace_harness(&report));
            Ok(report)
        })
        .collect()
}

fn workspace_status(cli: &Cli, name: &str) -> Result<Value> {
    let known = cli.workspaces(true)?;
    let workspace = find_workspace(&known, name, true)?;
    let cluster = if workspace.phase == "deleted" {
        Value::Null
    } else {
        match workspaces::cluster_status(cli, workspace) {
            Ok(value) => value,
            Err(error) => json!({"status":"unavailable","error":format!("{error:#}")}),
        }
    };
    let activity = workspace_activity(workspace);
    let agent = if workspace.phase == "deleted" {
        json!({"status":"deleted"})
    } else if workspace.agent_enabled {
        json!({
            "status": activity["status"],
            "error": activity["error"],
            "pendingQuestions": activity.get("pendingQuestions"),
            "waitsFor": workspace.runtime_status.as_ref().and_then(|status| status.get("waitsFor")),
            "selectedModel": workspace.runtime_status.as_ref().and_then(|status| status.get("selectedModel")),
            "wakeup": workspace.runtime_status.as_ref().and_then(|status| status.get("wakeup")).filter(|wakeup| !wakeup.is_null()),
            "loops": workspace.runtime_status.as_ref().and_then(|status| status.get("loops")).filter(|loops| !loops.is_null()),
            "clears": workspace.runtime_status.as_ref().and_then(|status| status.get("clears")),
        })
    } else {
        json!({"status":"disabled"})
    };
    let providers = match diagnostics::provider_logins(cli) {
        Ok(providers) => json!(providers),
        Err(error) => json!({"status":"unavailable","error":format!("{error:#}")}),
    };
    let github = repos::github_status(cli);
    let disk = if workspace.phase == "deleted" {
        Value::Null
    } else {
        storage_report::workspace_disk(cli, workspace)
            .unwrap_or_else(|error| json!({"error":format!("{error:#}")}))
    };
    // TASK-176: a cache the image put on the replicated work volume.
    let caches = if workspace.phase == "deleted"
        || workspaces::has_no_pods(workspace)
        || workspace.role != "coding"
    {
        Value::Null
    } else {
        node_cache::cache_placement(cli, &workspace.namespace, &workspace.role)
            .unwrap_or_else(|error| json!({"error":format!("{error:#}")}))
    };
    let mut workspace = serde_json::to_value(workspace)?;
    name_managers(&mut workspace, &known);
    workspace["harness"] = json!(workspace_harness(&workspace));
    Ok(
        json!({"workspace":workspace,"cluster":cluster,"agent":agent,"activity":activity,"providers":providers,"github":github,"disk":disk,"caches":caches}),
    )
}

fn pod_summary(status: &Value) -> (String, String) {
    let Some(pod) = status["cluster"]["pods"]
        .as_array()
        .and_then(|pods| pods.first())
    else {
        return ("missing".into(), "—".into());
    };
    let phase = pod["status"]["phase"].as_str().unwrap_or("Unknown");
    let ready = pod["status"]["conditions"]
        .as_array()
        .and_then(|conditions| {
            conditions
                .iter()
                .find(|condition| condition["type"] == "Ready")
        });
    let containers = pod["status"]["containerStatuses"].as_array();
    let containers_ready = containers.is_none_or(|containers| {
        containers
            .iter()
            .all(|container| container["ready"] == true)
    });
    let readiness =
        if ready.is_some_and(|condition| condition["status"] == "True") && containers_ready {
            "Ready".to_owned()
        } else if ready.is_some_and(|condition| condition["status"] == "False")
            || containers.is_some_and(|_| !containers_ready)
        {
            format!("NotReady ({phase})")
        } else if phase == "Pending" {
            "Pending".to_owned()
        } else {
            format!("Unknown ({phase})")
        };
    let node = pod["spec"]["nodeName"]
        .as_str()
        .filter(|node| !node.is_empty())
        .unwrap_or("—");
    (readiness, node.to_owned())
}

fn print_status(status: &Value) {
    let row = workspace_summary(&status["workspace"], &status["activity"]);
    print_workspace_summaries(&[row]);
    if let Some(manager) = status["workspace"]["manager"].as_str() {
        let workspace = &status["workspace"];
        // The name with the ID after it, or only the ID of a bot with no record.
        let bot = |name: &str, id: &str| match workspace[name].as_str() {
            Some(name) => format!("{name} ({id})"),
            None => id.to_owned(),
        };
        println!(
            "Manager: {}, a bot; the agent reports to it with messageManager",
            bot("managerName", manager)
        );
        if let Some(creator) = workspace["createdBy"].as_str()
            && creator != manager
        {
            println!("Created by: {}", bot("createdByName", creator));
        }
    }
    let name = status["workspace"]["name"].as_str().unwrap_or("NAME");
    match status["workspace"]["harness"].as_str() {
        Some("claude") => println!(
            "Harness: claude (Claude Code in tmux session claude, not Pi; open it with adm {name})"
        ),
        Some(claude_agents::AGY_HARNESS) => println!(
            "Harness: agy (Antigravity CLI over ACP, not Pi; use adm prompt {name}, adm history {name} and adm status {name})"
        ),
        Some(claude_agents::NO_AGENT_HARNESS) => {
            println!("Harness: none (no agent; open a shell with adm {name})")
        }
        Some("claude+pi") => println!(
            "Harness: claude+pi (Claude Code runs next to Pi, which ADM no longer supports: adm update refuses to run until it is gone. Copy what you need, then adm destroy {name} and recreate it with adm create {name} --harness claude or pi)"
        ),
        _ => {}
    }
    if let Some(template) = status["workspace"]["template"].as_str() {
        println!("Template: {template} (as it was when the workspace was created)");
    }
    if let Some(effort) = status["workspace"]["effort"].as_str() {
        println!(
            "Effort: {effort} (Claude Code's effort level; change it in the session with /effort)"
        );
    }
    if let (Some(cpu), Some(memory)) = (
        status["workspace"]["cpu"].as_str(),
        status["workspace"]["memory"].as_str(),
    ) {
        let docker = if status["workspace"]["role"] == "coding" {
            "; its Docker engine gets the same"
        } else {
            ""
        };
        println!(
            "Size: {cpu} CPU, {memory} memory (the agent's limits{docker}; change it with adm resize {name})"
        );
    }
    if let Some(problem) = models::stored_model_problem(&status["workspace"]) {
        println!("Warning: {problem}");
    }
    let operation = &status["workspace"]["runtime_status"]["operation"];
    // A stop says what it waits for in its own line (ADM-68).
    if let (Some(kind), Some(stage)) = (operation["kind"].as_str(), operation["stage"].as_str())
        && kind != "stop"
    {
        println!("In progress: {kind}, {stage}");
    }
    if let Some(line) = last_restart::status_line(&status["workspace"]) {
        println!("{line}");
    }
    for line in agent_queue::status_lines(&status["workspace"], &status["activity"]) {
        println!("{line}");
    }
    for line in workspace_power::status_lines(&status["workspace"]) {
        println!("{line}");
    }
    print_summary_errors(status);
    for line in pending_question_lines(&status["workspace"], &status["activity"]) {
        println!("{line}");
    }
    if let Some(line) = wakeup_line(&status["agent"]["wakeup"], now_millis()) {
        println!("{line}");
    }
    for entry in status["agent"]["loops"].as_array().into_iter().flatten() {
        let prompt = entry["prompt"].as_str().unwrap_or_default();
        if let Some(waiting) = entry["waitingFor"].as_str() {
            println!("Loop due, waits for {waiting}: {prompt}");
        } else if let Some(error) = entry["error"].as_str() {
            println!("Warning: the last run of a loop failed: {error} (it is for: {prompt})");
        }
    }
    for clear in status["agent"]["clears"].as_array().into_iter().flatten() {
        if let Some(line) = chat_cleared_line(clear) {
            println!("{line}");
        }
    }
    if !status["disk"].is_null() {
        storage_report::print_workspace_disk(&status["disk"]);
    }
    for line in node_cache::replicated_cache_lines(&status["caches"]) {
        println!("Warning: {line}");
    }
    if let Some(error) = status["cluster"]["error"].as_str() {
        println!("Cluster details unavailable: {error}");
    }
    if let Some(reason) = status["cluster"]["containerReason"].as_str() {
        println!("Pod runtime: {reason}");
    }
    if let Some(providers) = status["providers"].as_array() {
        for line in diagnostics::provider_login_lines(providers) {
            if line.contains("login expired") || line.contains("adm login ") {
                println!("{line}");
            }
        }
    }
    if status.get("github").is_some() {
        println!("{}", repos::status_text(&status["github"]));
    }
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// When a workspace was created and how long ago that is: `2026-10-14
/// 21:17Z (3 days ago)`.
fn created_text(created: u64, now: u64) -> String {
    let age = now.saturating_sub(created);
    let (count, unit) = match age {
        0..60 => return format!("{} (just now)", external_mcp::utc(created)),
        60..3600 => (age / 60, "minute"),
        3600..86_400 => (age / 3600, "hour"),
        _ => (age / 86_400, "day"),
    };
    let plural = if count == 1 { "" } else { "s" };
    format!(
        "{} ({count} {unit}{plural} ago)",
        external_mcp::utc(created)
    )
}

/// The agent's own next check-in (scheduleWakeup, ADM-192): when it is due,
/// how overdue a pending one is, and why a failed one failed.
fn wakeup_line(wakeup: &Value, now_ms: u64) -> Option<String> {
    let at = wakeup["at"].as_u64()?;
    let due = external_mcp::utc(at / 1000);
    let target = wakeup["target"].as_str().unwrap_or("pi");
    let reason = wakeup["reason"].as_str().unwrap_or("");
    Some(match wakeup["status"].as_str()? {
        "failed" => format!(
            "Warning: wakeup due {due} ({target}) failed: {} (it was for: {reason})",
            wakeup["error"].as_str().unwrap_or("no error recorded")
        ),
        _ if let Some(waiting) = wakeup["waitingFor"].as_str() => format!(
            "Warning: wakeup due {due} ({target}) waits for {waiting}; ADM delivers it once that is gone (it is for: {reason})"
        ),
        _ if now_ms > at + 60_000 => format!(
            "Warning: wakeup due {due} ({target}) is overdue by {} min and not delivered: {reason}",
            (now_ms - at) / 60_000
        ),
        _ => format!("Wakeup: due {due} ({target}): {reason}"),
    })
}

/// When ADM emptied a bot's chat, and why (ADM-201).
fn chat_cleared_line(clear: &Value) -> Option<String> {
    let at = external_mcp::utc(clear["at"].as_u64()? / 1000);
    Some(match clear["by"].as_str()? {
        "idle" => format!("Chat cleared: {at}, because it was idle"),
        "person" => format!("Chat cleared: {at}, with adm clear"),
        "schedule" => format!("Chat cleared: {at}, for a loop's run"),
        "bot" => format!(
            "Chat cleared: {at}, by the bot itself: {}",
            clear["reason"].as_str().unwrap_or("no reason given")
        ),
        by => format!("Chat cleared: {at} ({by})"),
    })
}

/// What a waiting Claude Code agent asks (TASK-161), with its heading.
fn pending_question_lines(workspace: &Value, activity: &Value) -> Vec<String> {
    let mut lines = question_lines(activity);
    if !lines.is_empty() {
        let name = workspace["name"].as_str().unwrap_or("NAME");
        lines.insert(
            0,
            format!("Waiting on its own question (answer it with adm {name}):"),
        );
    }
    lines
}

/// The `pendingQuestions` of an activity or a waited-for turn: Claude's
/// AskUserQuestion, read from its transcript by the runner.
fn question_lines(waiting: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    for question in waiting["pendingQuestions"].as_array().into_iter().flatten() {
        let header = question["header"]
            .as_str()
            .map(|header| format!("{header}: "))
            .unwrap_or_default();
        let multiple = if question["multiSelect"] == true {
            " (choose any)"
        } else {
            ""
        };
        lines.push(format!(
            "  {header}{}{multiple}",
            question["question"].as_str().unwrap_or("")
        ));
        for option in question["options"].as_array().into_iter().flatten() {
            let label = option["label"].as_str().unwrap_or("");
            lines.push(match option["description"].as_str() {
                Some(description) => format!("    - {label}: {description}"),
                None => format!("    - {label}"),
            });
        }
    }
    lines
}

fn print_summary_errors(status: &Value) {
    let workspace = status.get("workspace").unwrap_or(status);
    let activity = status.get("activity").unwrap_or(&status["activity"]);
    let identity = format!(
        "{} ({})",
        workspace["name"].as_str().unwrap_or("unknown"),
        workspace["id"].as_str().unwrap_or("unknown")
    );
    // The Pod wasn't read, so nothing is known about the agent either (ADM-315).
    let unread = activity["status"] == "unavailable"
        && activity["error"].is_string()
        && activity["error"] == workspace["runtime_status"]["error"];
    if workspace["phase"] != "deleted" {
        if let Some(error) = workspace["runtime_status"]["error"].as_str() {
            if unread {
                println!("State unknown for {identity}: {error}");
            } else if workspace["runtime_status"]["podPhase"] == "Failed" {
                println!("Runtime failure for {identity}: {error}");
            } else {
                println!("Runtime unavailable for {identity}: {error}");
            }
        } else if workspace["runtime_status"].is_null() {
            println!("Runtime unavailable for {identity}: runtime observation is missing");
        } else if workspace["runtime_status"]["podPhase"] == "Missing" {
            println!("Runtime unavailable for {identity}: workspace Pod is missing");
        }
    }
    if let Some(error) = activity["error"].as_str().filter(|_| !unread) {
        match activity["status"].as_str() {
            Some("unavailable") => println!("Agent unavailable for {identity}: {error}"),
            Some("error") => println!("Agent failure for {identity}: {error}"),
            _ => println!("Agent error for {identity}: {error}"),
        }
    } else if activity["status"] == "unavailable" && !unread {
        println!("Agent unavailable for {identity}: workspace runtime did not report a cause");
    }
    if let Some(agents_file) = workspace["runtime_status"].get("agentsFile") {
        match agents_file["status"].as_str() {
            Some("unavailable") => println!(
                "Shared agents file unavailable for {identity}: {}",
                agents_file["error"]
                    .as_str()
                    .unwrap_or("the runtime did not report a cause")
            ),
            Some("current") => {
                if let Some(revision) = agents_file["revision"].as_u64() {
                    println!("Shared agents file: installation revision {revision}");
                }
            }
            _ => {}
        }
    }
    for connector in workspace["runtime_status"]["connectors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|connector| connector["status"] != "connected")
    {
        println!(
            "MCP connector {} unavailable for {identity}: {}",
            connector["name"].as_str().unwrap_or("unknown"),
            connector["error"]
                .as_str()
                .unwrap_or("the runtime did not report a cause")
        );
    }
    let browser = &workspace["runtime_status"]["browser"];
    if browser["status"] == "error" {
        println!(
            "Browser tools unavailable for {identity}: {}",
            browser["error"]
                .as_str()
                .unwrap_or("the runtime did not report a cause")
        );
    }
    if let Some(error) = workspace["last_error"].as_str() {
        println!("Workspace failure for {identity}: {error}");
    }
    if let Some(line) = refused_prompt::summary_line(workspace) {
        println!("{line}");
    }
}

/// A stored model as `PROVIDER/ID`.
fn model_text(model: &Value) -> Option<String> {
    let provider = model.get("provider")?.as_str()?;
    let id = model.get("id")?.as_str()?;
    Some(format!("{provider}/{id}"))
}

fn print_inspect(status: &Value) -> Result<()> {
    let workspace = &status["workspace"];
    println!("Workspace");
    for (label, key) in [
        ("Name", "name"),
        ("ID", "id"),
        ("Role", "role"),
        ("Local phase", "phase"),
        ("Namespace", "namespace"),
        ("Repository", "repository"),
        ("Working directory", "cwd"),
        ("Image", "image"),
        ("Storage class", "storage_class"),
        ("Storage size", "storage_size"),
        ("CPU", "cpu"),
        ("Memory", "memory"),
        ("Agent enabled", "agent_enabled"),
        ("Repositories", "repositories"),
        // Pi's model; Claude Code picks its own (TASK-240).
        ("Pi model", "model"),
        ("Herdr space", "herdr_space"),
        ("Manager", "manager"),
        ("Control", "no_control"),
        ("Browser", "browser_image"),
        ("Harness", "harness"),
        ("Effort", "effort"),
        ("MCP connectors", "connectors"),
        ("Hidden MCP tools", "hidden_tools"),
        ("Template", "template"),
        ("Created at", "created_at"),
        ("Last error", "last_error"),
    ] {
        // A Claude Code or agy agent's model is its own harness's.
        let label = if key == "model"
            && matches!(
                workspace["harness"].as_str(),
                Some(claude_agents::CLAUDE_HARNESS | claude_agents::AGY_HARNESS)
            ) {
            "Model"
        } else {
            label
        };
        let value = &workspace[key];
        let own = &workspace["own_connector"];
        let rendered = match value {
            // Only this bot has it (ADM-386).
            Value::Array(_) if key == "connectors" && own.is_object() => format!(
                "{}, its own ({})",
                own["name"].as_str().unwrap_or("?"),
                own["url"].as_str().unwrap_or("?")
            ),
            // Created before ADM-218 without --mcp: every installation connector.
            Value::Null if key == "connectors" => "all".to_owned(),
            Value::Array(names) if key == "connectors" && names.is_empty() => "none".to_owned(),
            Value::Array(names) if key == "connectors" || key == "hidden_tools" => names
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", "),
            // One form for every model (TASK-255): PROVIDER/ID, claude/ID for Claude.
            Value::Object(_) if key == "model" && model_text(value).is_some() => {
                model_text(value).expect("checked")
            }
            Value::Number(created) if key == "created_at" => {
                created_text(created.as_u64().unwrap_or(0), now_millis() / 1000)
            }
            Value::String(id) if key == "manager" => match workspace["managerName"].as_str() {
                Some(name) => format!("{name} ({id})"),
                None => id.clone(),
            },
            Value::Bool(true) if key == "no_control" => "none (--no-control)".to_owned(),
            Value::Null if key == "no_control" && workspace["role"] == "bot" => {
                "coding agents and other bots".to_owned()
            }
            Value::String(_) if key == "browser_image" => "yes".to_owned(),
            Value::Null if key == "browser_image" && workspace["role"] == "bot" => {
                "none".to_owned()
            }
            Value::Null => "—".to_owned(),
            Value::String(text) => text.clone(),
            _ => serde_json::to_string(value)?,
        };
        println!("  {label}: {rendered}");
    }

    let cluster = &status["cluster"];
    println!("Cluster");
    if cluster.is_null() {
        if workspace["phase"] == "deleted" {
            println!("  Runtime: destroyed (workspace deleted)");
        } else {
            println!("  Pod: not queried");
        }
    } else if let Some(error) = cluster["error"].as_str() {
        println!("  Unavailable: {error}");
    } else {
        println!(
            "  Namespace: {}",
            workspace["namespace"].as_str().unwrap_or("unknown")
        );
        if let Some(pod) = cluster["pods"].as_array().and_then(|pods| pods.first()) {
            println!(
                "  Pod: {}",
                pod["metadata"]["name"].as_str().unwrap_or("unknown")
            );
            println!(
                "  Phase: {}",
                pod["status"]["phase"].as_str().unwrap_or("unknown")
            );
            let (runtime, node) = pod_summary(status);
            println!("  Ready: {runtime}");
            println!("  Node: {node}");
            if let Some(reason) =
                pod["status"]["containerStatuses"]
                    .as_array()
                    .and_then(|containers| {
                        containers
                            .iter()
                            .find_map(|container| container["state"]["waiting"]["reason"].as_str())
                    })
            {
                println!("  Container: {reason}");
            }
        } else {
            println!("  Pod: missing");
        }
    }
    println!("Agent");
    if let Some(object) = status["agent"].as_object() {
        for (key, value) in object {
            let rendered = match value {
                Value::Null => "—".to_owned(),
                Value::String(text) => text.clone(),
                _ => serde_json::to_string(value)?,
            };
            println!("  {key}: {rendered}");
        }
    } else {
        println!("  {}", status["agent"]);
    }
    Ok(())
}

/// A Claude Code agent nobody attaches to must start on a task (TASK-255):
/// without a terminal, or with --no-attach, a Claude create needs --prompt,
/// whether it names --harness claude or follows the installation's
/// default-harness. The external MCP's adm has no terminal, so this covers it.
fn require_task_without_terminal(cli: &Cli, options: &CreateOptions) -> Result<()> {
    if options.prompt.is_some() || attaches_terminal(options) {
        return Ok(());
    }
    match options.harness.as_deref() {
        Some(claude_agents::CLAUDE_HARNESS) => bail!(
            "{}; without a terminal nobody types to it, so pass --prompt",
            claude_agents::missing_claude_task()
        ),
        Some(_) => Ok(()),
        None if settings::default_harness(cli)? == claude_agents::CLAUDE_HARNESS => bail!(
            "{}: the installation's default-harness is claude, and without a terminal nobody types to it; pass --prompt, or --harness pi",
            claude_agents::missing_claude_task()
        ),
        None => Ok(()),
    }
}

fn is_claude(workspace: &workspaces::Workspace) -> bool {
    workspace.harness.as_deref() == Some(claude_agents::CLAUDE_HARNESS)
}

fn is_agy(workspace: &workspaces::Workspace) -> bool {
    workspace.harness.as_deref() == Some(claude_agents::AGY_HARNESS)
}

fn has_no_agent(workspace: &workspaces::Workspace) -> bool {
    workspace.harness.as_deref() == Some(claude_agents::NO_AGENT_HARNESS)
}

/// `adm prompt`, `abort`, `history` and `loops` need an agent (TASK-268).
fn require_agent(workspace: &workspaces::Workspace) -> Result<()> {
    anyhow::ensure!(
        !has_no_agent(workspace),
        "workspace {} has no agent (harness none); use adm shell {} or adm exec {} -- CMD",
        workspace.name,
        workspace.name,
        workspace.name
    );
    anyhow::ensure!(
        workspace.phase != agent_queue::QUEUED || workspace.stopped_at.is_some(),
        "{} is queued for a coding-agent slot and has not started; adm status {} shows its place in line",
        workspace.name,
        workspace.name
    );
    Ok(())
}

/// The command an interactive `adm shell NAME` runs: a login zsh in the
/// workspace's working directory.
fn interactive_shell_launch(workspace: &workspaces::Workspace) -> [String; 8] {
    [
        "env",
        "ZDOTDIR=/workspace/.adm/zsh",
        "zsh",
        "-l",
        "-c",
        "cd -- \"$1\" && export PWD=\"$1\" USER=\"$(id -un)\" SHELL=/usr/bin/zsh && exec zsh -l",
        "adm-shell",
        workspaces::agent_working_directory(workspace),
    ]
    .map(str::to_owned)
}

/// Opens a new interactive shell session in a workspace with no agent
/// (harness none, TASK-268), as `adm shell NAME` does: what `adm NAME`,
/// `adm attach NAME` and `adm create` open for it.
fn open_no_agent_shell(cli: &Cli, workspace: &workspaces::Workspace) -> Result<()> {
    anyhow::ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "{} has no agent (harness none), and its shell opens only in a terminal; run commands with adm exec {} -- CMD",
        workspace.name,
        workspace.name
    );
    workspaces::verify_ownership(cli, workspace)?;
    eprintln!("{}", workspaces::navigation_guidance(workspace, true));
    shell_sessions::open(cli, workspace, None, &interactive_shell_launch(workspace))
}

fn create_workspace(cli: &Cli, options: &CreateOptions) -> Result<workspaces::Workspace> {
    let workspace = options.workspace()?;
    require_task_without_terminal(cli, options)?;
    if let Some(repository) = &options.new_repo {
        repos::create_repository(cli, repository)?;
    } else if let Some(repository) = &workspace.repository {
        repos::register_repository(cli, repository, None)?;
    }
    let operation_id = options
        .operation_id
        .clone()
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let mut spec = lifecycle::CreateIntent::from_workspace(&workspace);
    spec.with_connectors = options.with_mcp.clone();
    let receipt = cli.request_lifecycle(
        "POST",
        "/v1/operations",
        Some(&json!({
            "operationId": operation_id,
            "kind": "create",
            "spec": templates::leave_out(options, &spec)?,
        })),
    )?;
    print_warnings(&receipt);
    if let Some(image) = receipt["image"].as_str() {
        eprintln!("adm: image {image}");
    }
    let operation_id = receipt["operationId"]
        .as_str()
        .context("lifecycle receipt omitted operationId")?;
    let workspace_id = receipt["workspaceId"]
        .as_str()
        .context("lifecycle receipt omitted workspaceId")?;
    cli.wait_for_lifecycle_workspace(operation_id, workspace_id, "create", &workspace.name)
}

/// What `adm create` prints when it opens no terminal: one line, or the
/// record with --json (ADM-82).
fn print_created(workspace: &workspaces::Workspace, json: bool) -> Result<()> {
    if json {
        return print_json(workspace);
    }
    let (name, id) = (&workspace.name, &workspace.id);
    if workspace.phase == agent_queue::QUEUED {
        println!(
            "Created {name} ({id}): queued for a coding-agent slot; it starts by itself when Kueue admits it. adm status {name} shows its place in line"
        );
    } else {
        println!("Created {name} ({id}): {}", workspace.phase);
    }
    Ok(())
}

fn print_destroyed(workspace: &workspaces::Workspace, json: bool) -> Result<()> {
    if json {
        return print_json(workspace);
    }
    println!("Destroyed {} ({})", workspace.name, workspace.id);
    Ok(())
}

/// Starts a command in the directory the workspace's agent and shell start
/// in (ADM-82). The container's own is never /repos (see `workingDir` in
/// `workspaces.rs`), and a /repos that is down must not stop `adm exec`.
fn in_working_directory(workspace: &workspaces::Workspace) -> [&str; 5] {
    [
        "sh",
        "-c",
        r#"cd -- "$1" || echo "adm: $1 is not available; running in $PWD" >&2; shift; exec "$@""#,
        "adm-exec",
        workspaces::agent_working_directory(workspace),
    ]
}

/// The lifecycle's size warnings (TASK-310), on stderr.
fn print_warnings(answer: &Value) {
    for warning in answer["warnings"].as_array().into_iter().flatten() {
        if let Some(warning) = warning.as_str() {
            eprintln!("Warning: {warning}");
        }
    }
}

/// `adm resize` (TASK-310): new limits for a running workspace, applied in
/// place by the lifecycle.
fn resize_workspace(cli: &Cli, name: &str, cpu: Option<&str>, memory: Option<&str>) -> Result<()> {
    let workspace = cli.workspace(name, false)?;
    let mut body = serde_json::Map::new();
    if let Some(cpu) = cpu {
        body.insert("cpu".into(), json!(cpu));
    }
    if let Some(memory) = memory {
        body.insert("memory".into(), json!(memory));
    }
    let answer = cli.request_lifecycle_wait(
        "POST",
        &format!("/v1/workspaces/{}/resize", workspace.id),
        Some(&Value::Object(body)),
    )?;
    print_warnings(&answer);
    let resized = &answer["workspace"];
    let pods: Vec<&str> = answer["pods"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let size = format!(
        "{} CPU and {} memory",
        resized["cpu"].as_str().unwrap_or("?"),
        resized["memory"].as_str().unwrap_or("?")
    );
    if pods.is_empty() {
        println!(
            "resized {} ({}) to {size}; no Pod is running, so the next one starts at this size",
            workspace.name, workspace.id
        );
    } else {
        println!(
            "resized {} ({}) to {size} in place; {} kept running",
            workspace.name,
            workspace.id,
            pods.join(" and ")
        );
    }
    Ok(())
}

/// Whether a create opens a terminal: not with --no-attach or without a TTY.
fn attaches_terminal(options: &CreateOptions) -> bool {
    !options.no_attach
        && !options.json
        && std::io::stdin().is_terminal()
        && std::io::stdout().is_terminal()
}

/// `adm NAME` and `adm attach NAME` (TASK-255): open the workspace's agent in
/// its own harness: the Pi terminal, Claude Code's tmux session or agy's.
fn open_agent(
    cli: &Cli,
    workspace: &workspaces::Workspace,
    options: runtime_access::AttachOptions,
) -> Result<()> {
    anyhow::ensure!(
        workspace.phase != "deleting",
        "workspace {} ({}) is being deleted",
        workspace.name,
        workspace.id
    );
    anyhow::ensure!(
        workspace.phase != agent_queue::QUEUED || workspace.stopped_at.is_some(),
        "{} is queued for a coding-agent slot and has not started; adm status {} shows its place in line",
        workspace.name,
        workspace.name
    );
    if has_no_agent(workspace) {
        for (given, option) in [
            (options.new_conversation, "--new"),
            (options.diagnostics, "--diagnostics"),
        ] {
            anyhow::ensure!(
                !given,
                "{option} is for a Pi agent; {} has no agent (harness none)",
                workspace.name
            );
        }
        return open_no_agent_shell(cli, &workspace_power::awake(cli, workspace.clone())?);
    }
    if is_agy(workspace) {
        for (given, option) in [
            (options.new_conversation, "--new"),
            (options.diagnostics, "--diagnostics"),
        ] {
            anyhow::ensure!(
                !given,
                "{option} is for a Pi agent; {} runs agy, whose chats are its own (/new, /resume)",
                workspace.name
            );
        }
        anyhow::ensure!(
            std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
            "{} runs agy, whose screen opens only in a terminal; use adm status, adm prompt or adm history {} instead",
            workspace.name,
            workspace.name
        );
        return agy_screen::open(cli, &workspace_power::awake(cli, workspace.clone())?);
    }
    if !is_claude(workspace) {
        let workspace = workspace_power::awake(cli, workspace.clone())?;
        return runtime_access::attach(cli, &workspace, options);
    }
    for (given, option) in [
        (options.new_conversation, "--new"),
        (options.diagnostics, "--diagnostics"),
    ] {
        anyhow::ensure!(
            !given,
            "{option} is for a Pi agent; {} runs Claude Code, whose chats are its own (/clear, /resume)",
            workspace.name
        );
    }
    anyhow::ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "{} runs Claude Code, which opens only in a terminal; use adm status, adm prompt or adm history {} instead",
        workspace.name,
        workspace.name
    );
    attach_claude(cli, &workspace_power::awake(cli, workspace.clone())?)
}

/// Attach this terminal to the workspace's long-lived Claude Code
/// (image/adm-claude), starting it first if it isn't running.
fn attach_claude(cli: &Cli, workspace: &workspaces::Workspace) -> Result<()> {
    workspaces::verify_ownership(cli, workspace)?;
    let mut child = cli.kubectl_command()?;
    child.args([
        "exec",
        "-it",
        "-n",
        &workspace.namespace,
        "deployment/workspace",
        "-c",
        workspaces::workspace_container_name(&workspace.role),
        "--",
        "adm-claude",
        "attach",
    ]);
    eprintln!(
        "adm: attaching to Claude Code in {}. Ctrl-b d detaches and leaves it running; Ctrl-C goes to Claude Code.",
        workspace.name
    );
    let status = child
        .status()
        .context("connect to the development container")?;
    anyhow::ensure!(
        status.success(),
        "Claude Code in workspace {} ({}) exited with {status}; retry with `adm {}`",
        workspace.name,
        workspace.id,
        workspace.name
    );
    Ok(())
}

fn run(cli: &Cli) -> Result<()> {
    match &cli.command {
        Action::Claude { .. } => unreachable!("refused in refuse_removed_commands"),
        Action::Open(words) => {
            let [name] = words.as_slice() else {
                bail!(
                    "adm NAME takes no options; use adm attach {} [--new] [--diagnostics] for a Pi agent's options",
                    words[0]
                );
            };
            let workspace = cli
                .workspaces(false)?
                .into_iter()
                .find(|workspace| &workspace.name == name || &workspace.id == name)
                .with_context(|| format!("no agent {name}; create it with adm create {name}"))?;
            open_agent(cli, &workspace, runtime_access::AttachOptions::default())
        }
        Action::Create(options) => {
            let workspace = create_workspace(cli, options)?;
            // Waiting for a slot (ADM-184): nothing to attach to yet.
            if workspace.phase == agent_queue::QUEUED {
                return print_created(&workspace, options.json);
            }
            // A Claude Code agent (named or from default-harness) was started
            // by the lifecycle; a terminal attaches to it, never to Pi.
            if is_claude(&workspace) {
                if !attaches_terminal(options) {
                    return print_created(&workspace, options.json);
                }
                return attach_claude(cli, &workspace);
            }
            // An agy agent opens on agy's own screen (ADM-406).
            if is_agy(&workspace) {
                if !attaches_terminal(options) {
                    return print_created(&workspace, options.json);
                }
                return agy_screen::open_created(cli, &workspace).with_context(|| {
                    format!(
                        "workspace {} was created with ID {}, but its screen did not open; try again with `adm {}`",
                        workspace.name, workspace.id, workspace.name
                    )
                });
            }
            // No agent (TASK-268): a terminal gets the workspace's shell.
            if has_no_agent(&workspace) {
                if !attaches_terminal(options) {
                    return print_created(&workspace, options.json);
                }
                return open_no_agent_shell(cli, &workspace);
            }
            if options.herdr {
                eprintln!(
                    "adm: workspace {} is ready; opening a Herdr space and attaching there",
                    workspace.name
                );
                let opened = herdr::open_created_space(
                    cli,
                    &workspace.name,
                    &std::env::current_dir().context("read local client working directory")?,
                )
                .with_context(|| herdr_partial_success(&workspace, None))?;
                herdr::configure_bound_space(cli, &workspace, &opened.workspace_id).with_context(
                    || herdr_partial_success(&workspace, Some(&opened.workspace_id)),
                )?;
                herdr::queue_attach_in_created_pane(cli, &workspace, &opened).with_context(
                    || herdr_partial_success(&workspace, Some(&opened.workspace_id)),
                )?;
                let delivery = herdr::event_delivery_status(cli)
                    .unwrap_or_else(|error| format!("unavailable ({error:#})"));
                println!(
                    "Opened Herdr space {} (tab {}, pane {}). Close-event delivery: {}.",
                    opened.workspace_id, opened.tab_id, opened.pane_id, delivery
                );
                return Ok(());
            }
            if !attaches_terminal(options) {
                return print_created(&workspace, options.json);
            }
            eprintln!(
                "adm: workspace {} is ready; attaching to its durable agent",
                workspace.name
            );
            runtime_access::attach(cli, &workspace, runtime_access::AttachOptions::default()).with_context(|| {
                format!(
                    "workspace {} was created with ID {}, but attach failed; recover with `adm attach {}`",
                    workspace.name, workspace.id, workspace.id
                )
            })
        }
        Action::Manifest(options) => {
            // Rendered here, so the model is checked here; a manifest's harness
            // is the one named (Pi when none is).
            let mut workspace = options.workspace()?;
            if let Some(model) = &workspace.model {
                let harness = workspace.harness.as_deref().unwrap_or("pi");
                anyhow::ensure!(
                    harness != claude_agents::NO_AGENT_HARNESS,
                    "harness none runs no agent, so it takes no --model"
                );
                workspace.model = Some(models::fit_to_harness(harness, model)?);
            }
            let egress = workspace_egress::EgressPolicy::without_settings(cli)?;
            print_json(&workspaces::manifest(&workspace, &egress)?)
        }
        Action::List { all, json } => {
            let known = cli.workspaces(true).map_err(|error| {
                if diagnostics::is_lifecycle_transport_error(&error) {
                    diagnostics::explain_unreachable_lifecycle(cli, error)
                } else {
                    error
                }
            })?;
            let items = known
                .iter()
                .filter(|workspace| *all || workspace.phase != "deleted")
                .collect::<Vec<_>>();
            if *json {
                print_json(&workspace_list_report(&items, &known)?)
            } else {
                let reports = items
                    .iter()
                    .map(|workspace| workspace_list_value(workspace, &known))
                    .collect::<Result<Vec<_>>>()?;
                print_workspace_list(&reports);
                diagnostics::print_expired_provider_logins(cli);
                Ok(())
            }
        }
        Action::Status { name, json } => {
            let status = workspace_status(cli, name)?;
            if *json {
                print_json(&status)
            } else {
                print_status(&status);
                Ok(())
            }
        }
        Action::Inspect { name, json } => {
            let status = workspace_status(cli, name)?;
            if *json {
                print_json(&status)
            } else {
                print_inspect(&status)
            }
        }
        Action::Destroy {
            name,
            operation_id,
            wait,
            json,
        } => {
            let workspace = cli.workspace(name, true)?;
            if workspace.phase == "deleted" && workspace.deletion_operation_id.is_none() {
                return print_destroyed(&workspace, *json);
            }
            if let Some(existing_operation) = workspace.deletion_operation_id.as_deref()
                && let Some(requested) = operation_id.as_deref()
                && requested != existing_operation
            {
                let admitted = cli.request_lifecycle(
                    "GET", &format!("/v1/operations/{requested}"), None,
                ).with_context(|| format!(
                    "workspace {} is already tracked by destroy operation {}; resume that operation",
                    workspace.name, existing_operation,
                ))?;
                anyhow::ensure!(
                    admitted["kind"] == "delete" && admitted["workspaceId"] == workspace.id,
                    "operation {requested} does not delete workspace {}",
                    workspace.id,
                );
            }
            let operation_id = operation_id
                .clone()
                .or_else(|| workspace.deletion_operation_id.clone())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let receipt = cli.request_lifecycle(
                "POST",
                "/v1/operations",
                Some(&serde_json::to_value(
                    lifecycle::OperationRequest::Delete {
                        operation_id,
                        workspace_id: workspace.id.clone(),
                    },
                )?),
            )?;
            let operation_id = receipt["operationId"]
                .as_str()
                .context("lifecycle receipt omitted operationId")?;
            let workspace_id = receipt["workspaceId"]
                .as_str()
                .context("lifecycle receipt omitted workspaceId")?;
            if *wait {
                let workspace = cli.wait_for_lifecycle_workspace(
                    operation_id,
                    workspace_id,
                    "destroy",
                    &workspace.name,
                )?;
                print_destroyed(&workspace, *json)
            } else if *json {
                print_json(&receipt)
            } else if receipt["status"] == "completed" {
                print_destroyed(&workspace, false)
            } else {
                println!(
                    "Destroying {} ({}): accepted, not finished yet; adm destroy {} --wait waits until it is gone",
                    workspace.name, workspace.id, workspace.id
                );
                Ok(())
            }
        }
        Action::Reconnect { name, json } => {
            let workspace = cli.active_workspace(name)?;
            anyhow::ensure!(
                workspace.role == "coding",
                "only Kubernetes coding workspaces have a kubeconfig binding to reconnect"
            );
            let workspace = workspace_power::awake(cli, workspace)?;
            workspaces::verify_ownership(cli, &workspace)
                .context("verify workspace namespace ownership using the selected kubeconfig")?;
            let kubeconfig = cli.kubeconfig_reference()?;
            let answer = cli.request(
                "PUT",
                &format!("/v1/workspaces/{}/kubernetes-connection", workspace.id),
                Some(&json!({"kubectl": cli.kubectl, "kubeconfig": kubeconfig})),
            )?;
            if *json {
                return print_json(&answer);
            }
            println!(
                "Reconnected {} ({}) with {kubeconfig}",
                workspace.name, workspace.id
            );
            Ok(())
        }
        Action::Attach {
            name,
            diagnostics,
            new_conversation,
        } => {
            let workspace = cli.active_workspace(name)?;
            open_agent(
                cli,
                &workspace,
                runtime_access::AttachOptions {
                    diagnostics: *diagnostics,
                    new_conversation: *new_conversation,
                },
            )
        }
        Action::Shell {
            name,
            session,
            manage,
            command,
        } => {
            let workspace = cli.awake_workspace(name)?;
            workspaces::verify_ownership(cli, &workspace)?;
            let terminal = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
            anyhow::ensure!(
                session.is_none() || terminal,
                "reattaching to a shell session needs a terminal"
            );
            if session.is_none() && command.is_empty() {
                eprintln!("{}", workspaces::navigation_guidance(&workspace, true));
            }
            if *manage {
                return runtime_access::managed_shell(
                    cli,
                    &workspace,
                    workspaces::agent_working_directory(&workspace),
                    command,
                );
            }
            let launch = interactive_shell_launch(&workspace);
            if let Some(session) = session {
                return shell_sessions::open(cli, &workspace, Some(session), &[]);
            }
            if command.is_empty() && terminal {
                return shell_sessions::open(cli, &workspace, None, &launch);
            }
            // One-shot: an explicit command, or no terminal to keep a session for.
            let mut child = cli.kubectl_command()?;
            child.args([
                "exec",
                "-n",
                &workspace.namespace,
                "deployment/workspace",
                "-c",
                workspaces::workspace_container_name(&workspace.role),
            ]);
            child.arg("-it");
            child.arg("--");
            child.args(if command.is_empty() {
                launch.as_slice()
            } else {
                command.as_slice()
            });
            let status = child.status().context("connect to development container")?;
            anyhow::ensure!(status.success(), "remote command exited with {status}");
            Ok(())
        }
        Action::Shells { name } => {
            let workspace = cli.awake_workspace(name)?;
            workspaces::verify_ownership(cli, &workspace)?;
            shell_sessions::list(cli, &workspace)
        }
        Action::Exec { name, command } => {
            let workspace = cli.awake_workspace(name)?;
            workspaces::verify_ownership(cli, &workspace)?;
            let status = cli
                .kubectl_command()?
                .args([
                    "exec",
                    "-n",
                    &workspace.namespace,
                    "deployment/workspace",
                    "-c",
                    workspaces::workspace_container_name(&workspace.role),
                    "--",
                ])
                .args(in_working_directory(&workspace))
                .args(command)
                .status()
                .context("run command in development container")?;
            anyhow::ensure!(status.success(), "remote command exited with {status}");
            Ok(())
        }
        Action::Port {
            name,
            port,
            local_port,
            bind,
            lan,
            docker,
        } => {
            let workspace = cli.active_workspace(name)?;
            anyhow::ensure!(workspace.role == "coding", "bots have no development ports");
            let workspace = workspace_power::awake(cli, workspace)?;
            workspaces::verify_ownership(cli, &workspace)?;
            let local = local_port.unwrap_or(*port);
            let bind = if *lan { "0.0.0.0" } else { bind.as_str() };
            // adm owns the listener for the whole session (TASK-317), so a
            // reconnect never rebinds it and the printed URLs stay valid.
            let listener = std::net::TcpListener::bind((bind, local))
                .with_context(|| format!("listen on {bind}:{local}"))?;
            announce_port_forward(bind, local)?;
            port_forward::serve(
                cli,
                &port_forward::Target {
                    workspace: &workspace,
                    resource: if *docker {
                        "deployment/docker"
                    } else {
                        "deployment/workspace"
                    },
                    remote_port: *port,
                },
                listener,
            )
        }
        Action::Prompt {
            name,
            message,
            model,
            request_id,
            wait,
            timeout,
            conversation,
            clear,
            json,
        } => {
            let workspace = cli.active_workspace(name)?;
            require_agent(&workspace)?;
            // Checked before a stopped workspace is started for it.
            let model = model
                .as_deref()
                .map(|model| {
                    anyhow::ensure!(
                        !is_claude(&workspace),
                        "{} runs Claude Code, which changes its own model: use /model in it (adm {})",
                        workspace.name,
                        workspace.name
                    );
                    anyhow::ensure!(
                        !is_agy(&workspace),
                        "{} runs agy, whose model is fixed at create (adm create --harness agy --model ID)",
                        workspace.name
                    );
                    models::fit_to_harness("pi", &models::typed_model(model))
                })
                .transpose()?;
            if workspace_power::needs_start(&workspace) {
                eprintln!(
                    "adm: the prompt is sent once {} is ready; Ctrl-C before that starts it without sending the prompt",
                    workspace.name
                );
            }
            let workspace = workspace_power::awake(cli, workspace)?;
            let mut body = match request_id {
                Some(request_id) => json!({"message":message,"requestId":request_id}),
                None => json!({"message":message}),
            };
            let conversation = if *clear {
                Some(PromptConversation::Clear)
            } else {
                *conversation
            };
            if let Some(conversation) = conversation {
                body["conversation"] = json!(conversation.as_input_field());
            }
            if let Some(model) = &model {
                cli.request(
                    "PUT",
                    &format!("/v1/workspaces/{}/model", workspace.id),
                    Some(&json!({"provider":model["provider"],"modelId":model["id"]})),
                )
                .with_context(|| format!("the prompt was not sent to {}", workspace.name))?;
            }
            let path = format!("/v1/workspaces/{}/input", workspace.id);
            if !wait {
                let answer = cli.request("POST", &path, Some(&body))?;
                if *json {
                    return print_json(&answer);
                }
                println!(
                    "Sent to {}{}",
                    workspace.name,
                    if answer["queued"] == true {
                        "; it is working, and takes this next"
                    } else {
                        ""
                    }
                );
                return Ok(());
            }
            let timeout = timeout.unwrap_or(DEFAULT_PROMPT_WAIT);
            body["waitMs"] = json!(timeout.as_millis() as u64);
            // The runner answers when the turn ends or at waitMs; leave room
            // for the port-forward and the admission itself.
            let answer = runtime_access::request_within(
                cli,
                &workspace,
                "POST",
                &path,
                Some(&body),
                timeout + Duration::from_secs(60),
            )?;
            if *json {
                print_json(&answer)?;
            }
            finish_prompt_wait(&workspace.name, &answer["turn"], timeout, *json)
        }
        Action::Abort {
            name,
            background,
            json,
        } => {
            let workspace = cli.active_workspace(name)?;
            require_agent(&workspace)?;
            let workspace = workspace_power::awake(cli, workspace)?;
            let was_idle = workspace_activity(&workspace)["status"] == "idle";
            let answer = cli.request(
                "POST",
                &format!("/v1/workspaces/{}/abort", workspace.id),
                Some(&json!({"background":background})),
            )?;
            if *json {
                return print_json(&answer);
            }
            println!(
                "Aborted {}{}",
                workspace.name,
                if was_idle {
                    " (nothing was running)"
                } else {
                    ""
                }
            );
            Ok(())
        }
        Action::Clear { name, json } => {
            let workspace = cli.active_workspace(name)?;
            anyhow::ensure!(
                workspace.role == "bot",
                "{0} is a coding agent: only a bot's chat can be cleared. Start its next task in a new chat with adm prompt {0} TEXT --clear",
                workspace.name
            );
            let workspace = workspace_power::awake(cli, workspace)?;
            let answer = cli.request(
                "POST",
                &format!("/v1/workspaces/{}/clear", workspace.id),
                Some(&json!({})),
            )?;
            if *json {
                return print_json(&answer);
            }
            if answer["cleared"] == true {
                println!(
                    "Cleared {}'s chat; the old one is in /resume",
                    workspace.name
                );
            } else {
                println!("{}'s chat is empty already", workspace.name);
            }
            Ok(())
        }
        Action::History { name, after } => {
            let workspace = cli.workspace(name, true)?;
            require_agent(&workspace)?;
            let workspace = workspace_power::awake(cli, workspace)?;
            print_json(&cli.request(
                "GET",
                &format!("/v1/workspaces/{}/history?after={after}", workspace.id),
                None,
            )?)
        }
        Action::Start { name, json } => workspace_power::run_start(cli, name, *json),
        Action::Serve => anyhow::bail!(
            "the host does not run agent harnesses; workspace Pods own runtime execution"
        ),
        Action::LifecycleServe { host, port } => {
            lifecycle::serve(cli.clone_for_lifecycle(), host, *port)
        }
        Action::ReleaseLease { holder, epoch } => {
            lease::release(cli, holder, *epoch)?;
            eprintln!("adm lifecycle stopped");
            Ok(())
        }
        Action::FailoverServe { once } => {
            // A sweep is idempotent, and the other replica or the next Pod repeats it.
            termination::exit_on_sigterm(|| {})?;
            failover::serve_failover(cli, *once)
        }
        Action::NodeCacheServe { root, once } => {
            termination::exit_on_sigterm(|| {})?;
            node_cache::serve(root, *once)
        }
        Action::LifecycleForward => setup_connection::serve(cli),
        Action::Stop { name, force, json } => workspace_power::run_stop(cli, name, *force, *json),
        Action::Doctor {
            storage_class,
            json,
        } => diagnostics::doctor(cli, storage_class, *json),
        Action::Storage { json } => storage_report::run_storage(cli, *json),
        Action::Nodes { json } => node_report::run(cli, *json),
        Action::Timeline { names, since, json } => agent_states::run(cli, names, *since, *json),
        Action::Usage {
            by: Some(by),
            since,
            json,
        } => token_use::run(cli, *by, *since, *json),
        Action::Usage { json, .. } => claude_usage::run(cli, *json),
        Action::Images { command } => images::run_images(cli, command),
        Action::SystemLog {
            service,
            since,
            follow,
        } => system_log::run(cli, service.as_deref(), since, *follow),
        Action::Setup(options) => setup::run(cli, options),
        Action::Connect => setup::connect(cli),
        Action::Update {
            version,
            base_url,
            workspaces,
            operation_id,
        } => update::run(
            cli,
            version.as_deref(),
            base_url.as_deref(),
            workspaces,
            operation_id.as_deref(),
        ),
        Action::UpdateServices {
            workspaces,
            operation_id,
        } => update::update_services(cli, workspaces, operation_id.as_deref()),
        Action::UpdateWorkspace {
            workspaces,
            operation_id,
            image,
            browser,
        } => update::update_workspaces(
            cli,
            workspaces,
            operation_id.as_deref(),
            image.as_deref(),
            *browser,
        ),
        Action::Resize {
            workspace,
            cpu,
            memory,
        } => resize_workspace(cli, workspace, cpu.as_deref(), memory.as_deref()),
        Action::Rename {
            workspace,
            new_name,
            json,
        } => {
            workspaces::validate_name(new_name)?;
            let workspace = cli.workspace(workspace, false)?;
            let renamed = cli.request_lifecycle(
                "POST",
                &format!("/v1/workspaces/{}/rename", workspace.id),
                Some(&json!({"name": new_name})),
            )?;
            if *json {
                return print_json(&renamed);
            }
            println!(
                "Renamed {} ({}) to {new_name}",
                workspace.name, workspace.id
            );
            Ok(())
        }
        Action::Completions { shell } => {
            let mut command = Cli::command();
            match shell {
                CompletionShell::Zsh => clap_complete::generate(
                    clap_complete::aot::Shell::Zsh,
                    &mut command,
                    "adm",
                    &mut std::io::stdout(),
                ),
            }
            Ok(())
        }
        Action::Login { provider } => provider_auth::login(cli, provider.as_deref()),
        Action::Logout { provider } => provider_auth::logout(cli, provider),
        Action::Mcp { command } => connectors::run(cli, command),
        Action::Loops { command } => loops::run(cli, command),
        Action::Repos { command } => repos::run(cli, command),
        Action::Infisical { command } => infisical::run(cli, command),
        Action::ExternalMcp { command } => external_mcp::run(cli, command),
        Action::BotKey { command } => bot_keys::run(cli, command),
        Action::BotMakerKey { command } => bot_maker::run(cli, command),
        Action::AgentsFile { show } => agents_file::run(cli, *show),
        Action::Settings { action } => settings::run(cli, action.as_ref()),
        Action::Template { action } => templates::run(cli, action),
        Action::Herdr { command } => {
            herdr::run(cli, command.as_ref().unwrap_or(&herdr::HerdrAction::Hook))
        }
        Action::Browser {
            name,
            url,
            screenshot,
            verbose,
        } => run_browser(cli, name, url, screenshot.as_deref(), *verbose),
    }
}

fn run_browser(
    cli: &Cli,
    name: &str,
    url: &str,
    screenshot: Option<&str>,
    verbose: bool,
) -> Result<()> {
    let workspace = cli.active_workspace(name)?;
    anyhow::ensure!(
        workspace.role == "coding",
        "bots have no coding browser environment"
    );
    let workspace = workspace_power::awake(cli, workspace)?;
    workspaces::verify_ownership(cli, &workspace)?;
    if let Some(path) = screenshot {
        ensure_client_screenshot_path(path)?;
    }
    let pod_screenshot = screenshot.map(|_| {
        format!(
            "/tmp/adm-browser-screenshot-{}.png",
            uuid::Uuid::new_v4().simple()
        )
    });
    let mut command = workspace_exec(cli, &workspace)?;
    command.args(["node", "/opt/adm/browser.mjs", url]);
    if let Some(path) = &pod_screenshot {
        command.args(["--screenshot", path]);
    }
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    let output = command.output().context("run browser in the workspace")?;
    if verbose {
        std::io::stderr().write_all(&output.stderr)?;
    }
    std::io::stdout().write_all(&output.stdout)?;
    if !output.status.success() {
        return Err(anyhow::Error::msg(browser_failure_line(&output.stderr)));
    }
    if !verbose {
        write_filtered_browser_stderr(&output.stderr)?;
    }
    if let (Some(client_path), Some(pod_path)) = (screenshot, pod_screenshot.as_deref()) {
        copy_pod_screenshot(cli, &workspace, pod_path, client_path)?;
        remove_pod_screenshot(cli, &workspace, pod_path)?;
    }
    Ok(())
}

fn workspace_exec(cli: &Cli, workspace: &workspaces::Workspace) -> Result<Command> {
    let mut command = cli.kubectl_command()?;
    command.args([
        "exec",
        "-n",
        &workspace.namespace,
        "deployment/workspace",
        "-c",
        "dev",
        "--",
    ]);
    Ok(command)
}

fn ensure_client_screenshot_path(path: &str) -> Result<()> {
    anyhow::ensure!(
        !path.is_empty() && !path.contains('\0'),
        "cannot save screenshot to {path}: path is empty"
    );
    let dest = PathBuf::from(path);
    if dest.exists() && !dest.is_file() {
        anyhow::bail!("cannot save screenshot to {path}: not a file");
    }
    let parent = screenshot_parent(&dest);
    if !parent.is_dir() {
        let reason = if parent.exists() {
            "not a directory"
        } else {
            "directory does not exist"
        };
        anyhow::bail!("cannot save screenshot to {path}: {reason}");
    }
    let probe = parent.join(format!(
        ".adm-screenshot-{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::File::create(&probe).map_err(|error| screenshot_save_error(path, error))?;
    std::fs::remove_file(&probe).map_err(|error| screenshot_save_error(path, error))?;
    Ok(())
}

fn screenshot_save_error(path: &str, error: impl std::fmt::Display) -> anyhow::Error {
    anyhow::Error::msg(format!("cannot save screenshot to {path}: {error}"))
}

fn screenshot_parent(dest: &Path) -> &Path {
    match dest.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn chromium_stderr_line_is_noise(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("dbus") || lower.contains("oom score")
}

fn browser_failure_line(stderr: &[u8]) -> String {
    String::from_utf8_lossy(stderr)
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty() && !chromium_stderr_line_is_noise(line))
        .unwrap_or("browser automation failed")
        .to_string()
}

fn write_filtered_browser_stderr(stderr: &[u8]) -> Result<()> {
    let mut out = std::io::stderr().lock();
    for line in String::from_utf8_lossy(stderr).lines() {
        if line.trim().is_empty() || chromium_stderr_line_is_noise(line) {
            continue;
        }
        writeln!(out, "{line}")?;
    }
    Ok(())
}

fn copy_pod_screenshot(
    cli: &Cli,
    workspace: &workspaces::Workspace,
    pod_path: &str,
    client_path: &str,
) -> Result<()> {
    let dest = PathBuf::from(client_path);
    let partial = screenshot_parent(&dest).join(format!(
        ".adm-screenshot-{}.partial",
        uuid::Uuid::new_v4().simple()
    ));
    let mut file = std::fs::File::create(&partial)
        .map_err(|error| screenshot_save_error(client_path, error))?;
    let mut command = workspace_exec(cli, workspace)?;
    command.args(["cat", "--", pod_path]);
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    let mut child = command.spawn().context("read screenshot from workspace")?;
    let mut stdout = child.stdout.take().context("screenshot stream")?;
    let mut stderr_pipe = child.stderr.take().context("screenshot error stream")?;
    let stderr_thread = thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buffer);
        buffer
    });
    let copied = std::io::copy(&mut stdout, &mut file);
    drop(file);
    let status = child.wait().context("read screenshot from workspace")?;
    let cat_stderr = stderr_thread
        .join()
        .unwrap_or_else(|_| b"screenshot stream failed".to_vec());
    let bytes = match copied {
        Ok(bytes) => bytes,
        Err(error) => {
            let _ = std::fs::remove_file(&partial);
            return Err(screenshot_save_error(client_path, error));
        }
    };
    let png = std::fs::read(&partial).unwrap_or_default();
    if !status.success() || bytes == 0 || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        let _ = std::fs::remove_file(&partial);
        let detail = browser_failure_line(&cat_stderr);
        if detail == "browser automation failed" {
            anyhow::bail!("screenshot was not written");
        }
        anyhow::bail!("screenshot was not written: {detail}");
    }
    std::fs::rename(&partial, &dest).map_err(|error| screenshot_save_error(client_path, error))?;
    Ok(())
}

fn remove_pod_screenshot(
    cli: &Cli,
    workspace: &workspaces::Workspace,
    pod_path: &str,
) -> Result<()> {
    let status = workspace_exec(cli, workspace)?
        .args(["rm", "-f", "--", pod_path])
        .stdin(Stdio::null())
        .status()
        .context("remove temporary screenshot from workspace")?;
    anyhow::ensure!(
        status.success(),
        "could not remove temporary screenshot from workspace"
    );
    Ok(())
}

const PORT_FORWARD_WARNING: &str = "Warning: anyone on this network can open this port with no authentication; it closes when this command exits.";

fn announce_port_forward(bind: &str, local: u16) -> Result<()> {
    if is_loopback_bind(bind) {
        eprintln!(
            "Preview: {} (available on this client while the port forward is running)",
            preview_url(bind, local)
        );
        return Ok(());
    }
    if is_wildcard_bind(bind) {
        let urls = reachable_interface_urls(local)?;
        if urls.is_empty() {
            eprintln!(
                "No non-loopback address was found on this machine; the port is bound to {bind}."
            );
        } else {
            for url in urls {
                eprintln!("{url}");
            }
        }
    } else {
        eprintln!("{}", preview_url(bind, local));
    }
    eprintln!("{PORT_FORWARD_WARNING}");
    Ok(())
}

fn is_loopback_bind(bind: &str) -> bool {
    matches!(bind, "127.0.0.1" | "::1" | "localhost")
}

fn is_wildcard_bind(bind: &str) -> bool {
    matches!(bind, "0.0.0.0" | "::" | "::0")
}

fn preview_url(bind: &str, local: u16) -> String {
    if bind.contains(':') {
        format!("http://[{bind}]:{local}")
    } else {
        format!("http://{bind}:{local}")
    }
}

fn reachable_interface_urls(local: u16) -> Result<Vec<String>> {
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    let rc = unsafe { libc::getifaddrs(&mut head) };
    if rc != 0 {
        anyhow::bail!(
            "list network interfaces: {}",
            std::io::Error::last_os_error()
        );
    }
    let mut urls = Vec::new();
    let mut cursor = head;
    while !cursor.is_null() {
        let interface = unsafe { &*cursor };
        if let Some(ip) = sockaddr_ip(interface.ifa_addr)
            && publishable_address(&ip)
        {
            urls.push(preview_url(&ip.to_string(), local));
        }
        cursor = interface.ifa_next;
    }
    unsafe { libc::freeifaddrs(head) };
    urls.sort();
    urls.dedup();
    Ok(urls)
}

fn sockaddr_ip(addr: *const libc::sockaddr) -> Option<IpAddr> {
    if addr.is_null() {
        return None;
    }
    let family = i32::from(unsafe { (*addr).sa_family });
    if family == libc::AF_INET {
        let v4 = unsafe { &*(addr.cast::<libc::sockaddr_in>()) };
        Some(IpAddr::V4(std::net::Ipv4Addr::from(
            v4.sin_addr.s_addr.to_ne_bytes(),
        )))
    } else if family == libc::AF_INET6 {
        let v6 = unsafe { &*(addr.cast::<libc::sockaddr_in6>()) };
        Some(IpAddr::V6(std::net::Ipv6Addr::from(v6.sin6_addr.s6_addr)))
    } else {
        None
    }
}

fn publishable_address(ip: &IpAddr) -> bool {
    match ip {
        IpAddr::V4(address) => {
            !(address.is_loopback()
                || address.is_unspecified()
                || address.is_multicast()
                || address.is_link_local())
        }
        IpAddr::V6(address) => {
            !(address.is_loopback()
                || address.is_unspecified()
                || address.is_multicast()
                || address.is_unicast_link_local())
        }
    }
}

fn herdr_partial_success(workspace: &workspaces::Workspace, herdr_space: Option<&str>) -> String {
    match herdr_space {
        Some(space_id) => format!(
            "workspace {} was created with ID {} and Herdr space {}; handoff failed; recover with `adm attach {}`",
            workspace.name, workspace.id, space_id, workspace.id
        ),
        None => format!(
            "workspace {} was created with ID {}, but Herdr space creation failed; recover with `adm attach {}`",
            workspace.name, workspace.id, workspace.id
        ),
    }
}

fn main() {
    if std::env::args_os().len() == 1 {
        let mut command = Cli::help_command();
        command.print_help().expect("write CLI help");
        return;
    }
    let matches = Cli::help_command().get_matches();
    let mut cli = Cli::from_arg_matches(&matches).expect("validated CLI arguments");
    if let Err(error) = refuse_removed_commands(&cli)
        .and_then(|()| configure_defaults(&mut cli, &matches))
        .and_then(|()| {
            client_release::identify_client_release(
                &cli.project_dir,
                matches!(
                    cli.command,
                    Action::Update { .. } | Action::UpdateServices { .. }
                ),
            )?;
            match &cli.command {
                // A create without a name gets one below (ADM-86), another one
                // each time: a retry by operation ID would ask for something else.
                // An empty one that was given, as from an unset variable, is refused.
                Action::Create(options)
                    if options.name.is_empty()
                        && !options.given.iter().any(|given| given == "name") =>
                {
                    anyhow::ensure!(
                        options.operation_id.is_none(),
                        "--operation-id needs a workspace name: adm create NAME --operation-id ID"
                    )
                }
                Action::Create(options) => workspaces::validate_name(&options.name)?,
                Action::Manifest(options) if options.name.is_empty() => {
                    bail!("adm manifest needs a workspace name: adm manifest NAME")
                }
                Action::Manifest(options) if options.template.is_some() => {
                    bail!(
                        "adm manifest takes no --template: the lifecycle fills a create from its template, and a manifest is printed without it"
                    )
                }
                _ => {}
            }
            let _connection = if cli.lifecycle_forward
                && !matches!(
                    cli.command,
                    Action::Connect
                        | Action::SystemLog { .. }
                        | Action::Update { .. }
                        | Action::UpdateServices { .. }
                        | Action::Herdr {
                            command: Some(herdr::HerdrAction::RouteShell { .. }),
                        }
                ) {
                match setup_connection::connect(&cli) {
                    Ok(connection) => {
                        cli.lifecycle_url = connection.url.clone();
                        Some(connection)
                    }
                    Err(error) if matches!(cli.command, Action::Doctor { .. }) => {
                        cli.lifecycle_connect_error = Some(format!("{error:#}"));
                        None
                    }
                    Err(error) if matches!(cli.command, Action::List { .. }) => {
                        return Err(diagnostics::explain_unreachable_lifecycle(&cli, error));
                    }
                    Err(error) => return Err(error),
                }
            } else {
                None
            };
            // In a terminal, a create asks for what its flags left out (TASK-255).
            let asker = cli.clone_for_lifecycle();
            if let Action::Create(options) = &mut cli.command {
                templates::prepare_create(&asker, options)?;
                if attaches_terminal(options) {
                    create_dialogue::ask_missing(&asker, options)?;
                } else if options.name.is_empty() {
                    options.name = auto_name::generate(&asker)?;
                    // Before it starts, so a create that fails can be retried by name.
                    eprintln!(
                        "adm: creating workspace {}; adm rename gives it another name",
                        options.name
                    );
                }
            }
            run(&cli)
        })
    {
        eprintln!("adm: {error:#}");
        std::process::exit(1);
    }
}

/// Whether `name` is a built-in `adm` command (hidden ones too), which wins
/// over `adm NAME`, so no workspace may take it (TASK-255).
pub(crate) fn is_adm_command(name: &str) -> bool {
    name == "help"
        || Cli::command().get_subcommands().any(|command| {
            command.get_name() == name || command.get_all_aliases().any(|alias| alias == name)
        })
}

/// What TASK-255 removed fails with its replacement before reading any
/// configuration or reaching the cluster.
fn refuse_removed_commands(cli: &Cli) -> Result<()> {
    match &cli.command {
        Action::Claude { args } => bail!(
            "{}",
            removed_adm_claude(
                args.first()
                    .map(String::as_str)
                    .filter(|name| !name.starts_with('-'))
            )
        ),
        Action::Create(options) | Action::Manifest(options) if options.claude => {
            bail!("{}", removed_create_claude(&options.name))
        }
        _ => Ok(()),
    }
}

/// `adm claude` made a workspace run Claude Code next to Pi, or added it to
/// one. A workspace runs one harness now (TASK-255).
fn removed_adm_claude(name: Option<&str>) -> String {
    let name = name.unwrap_or("NAME");
    format!(
        "adm claude was removed: a workspace runs one harness now. Create a Claude Code agent with `adm create {name} --harness claude` (or make claude the default with `adm settings set default-harness claude`), and open any agent with `adm {name}`"
    )
}

fn removed_create_claude(name: &str) -> String {
    format!(
        "--claude was removed: a workspace runs one harness now, so Claude Code can't run next to Pi. Use `adm create {name} --harness claude` (or `adm settings set default-harness claude`), and open it later with `adm {name}`"
    )
}

fn configure_defaults(cli: &mut Cli, matches: &clap::ArgMatches) -> Result<()> {
    cli.lifecycle_url_explicit =
        matches.value_source("lifecycle_url") != Some(ValueSource::DefaultValue);
    let route_shell = matches!(
        cli.command,
        Action::Herdr {
            command: Some(herdr::HerdrAction::RouteShell { .. }),
        }
    );
    let workspace_defaults = matches!(
        cli.command,
        Action::Create(_) | Action::Manifest(_) | Action::Doctor { .. }
    );
    let update_connection_defaults = matches!(
        cli.command,
        Action::Update { .. } | Action::UpdateServices { .. }
    );
    let connection_defaults = route_shell
        || !matches!(
            cli.command,
            Action::Completions { .. }
                | Action::Setup(_)
                | Action::Update { .. }
                | Action::UpdateServices { .. }
                | Action::LifecycleServe { .. }
                | Action::ReleaseLease { .. }
                | Action::FailoverServe { .. }
                | Action::NodeCacheServe { .. }
                | Action::LifecycleForward
                | Action::Manifest(_)
                | Action::Serve
                | Action::Herdr {
                    command: None
                        | Some(herdr::HerdrAction::Hook)
                        | Some(herdr::HerdrAction::Status { .. })
                        | Some(herdr::HerdrAction::Disable)
                        | Some(herdr::HerdrAction::RouteShell { .. })
                        | Some(herdr::HerdrAction::CreateSpace { .. })
                }
        );
    if (connection_defaults || update_connection_defaults)
        && !route_shell
        && !cli.lifecycle_url_explicit
    {
        cli.lifecycle_forward = true;
        cli.lifecycle_token_secret = cli.lifecycle_token_file.is_none();
    }
    if !workspace_defaults && !connection_defaults && !update_connection_defaults {
        return Ok(());
    }
    let config = setup::read_config()?;
    if (connection_defaults || update_connection_defaults)
        && let Some(connection) = &config.lifecycle
    {
        if !cli.lifecycle_url_explicit {
            cli.lifecycle_forward = connection.forward;
            if let Some(url) = &connection.url {
                cli.lifecycle_url = url.clone();
            }
        }
        if matches.value_source("lifecycle_namespace") == Some(ValueSource::DefaultValue) {
            cli.lifecycle_namespace = connection.namespace.clone();
        }
        if matches.value_source("kubectl") == Some(ValueSource::DefaultValue) {
            cli.kubectl = connection.kubectl.clone();
        }
        if matches.value_source("kubeconfig").is_none() {
            cli.kubeconfig = Some(connection.kubeconfig.clone());
        }
        if matches.value_source("lifecycle_token_file").is_none() {
            cli.lifecycle_token_file = connection.token_file.clone();
            cli.lifecycle_token_secret = connection.token_file.is_none();
        }
    }
    if !workspace_defaults {
        return Ok(());
    }
    let (_, arguments) = matches.subcommand().expect("required CLI command");
    let code_default = setup::create_image(cli, &config, "coding")?;
    let bot_default = setup::create_image(cli, &config, "bot")?;
    let workspace_default = setup::default_role_image(cli, "WORKSPACE_IMAGE")?;
    let repositories_default = setup::default_role_image(cli, "REPOSITORIES_IMAGE")?;
    let browser_default = setup::default_role_image(cli, "CODE_IMAGE")?;
    let renders_manifest = matches!(cli.command, Action::Manifest(_));
    match &mut cli.command {
        Action::Create(options) | Action::Manifest(options) => {
            // Global options also show up in `arguments`, so only look at create's own.
            let create = <CreateOptions as clap::Args>::augment_args(clap::Command::new("create"));
            options.given = create
                .get_arguments()
                .map(|argument| argument.get_id().as_str())
                .filter(|id| arguments.value_source(id) == Some(ValueSource::CommandLine))
                .map(str::to_owned)
                .collect();
            let role_was_explicit =
                arguments.value_source("role") != Some(ValueSource::DefaultValue);
            let image_was_explicit =
                arguments.value_source("image") != Some(ValueSource::DefaultValue);
            anyhow::ensure!(
                !image_was_explicit || role_was_explicit || options.template.is_some(),
                "--image requires --role (coding or bot)"
            );
            if !image_was_explicit {
                options.image = if options.role == "bot" {
                    bot_default
                } else {
                    code_default
                };
            }
            options.workspace_image = workspace_default;
            options.repositories_image = repositories_default;
            options.browser_image = browser_default;
            if arguments.value_source("storage_class") == Some(ValueSource::DefaultValue)
                && let Some(storage_class) = config.storage_class
            {
                options.storage_class = storage_class;
            }
            // A create without a timezone gets the installation's at admission
            // (TASK-241); only a manifest, rendered here, uses this machine's.
            if options.timezone.is_none() && renders_manifest {
                options.timezone = setup::local_timezone();
            }
            if let Some(timezone) = &options.timezone {
                setup::validate_timezone(timezone)?;
            }
            // The client never picks a model (TASK-255): admission fills one
            // from the harness's default-model setting and checks a typed
            // --model against the harness, which only the lifecycle knows.
        }
        Action::Doctor { storage_class, .. } => {
            if arguments.value_source("storage_class") == Some(ValueSource::DefaultValue)
                && let Some(configured) = config.storage_class
            {
                *storage_class = configured;
            }
        }
        _ => unreachable!(),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_agent_workspace(phase: &str, runtime_status: Option<Value>) -> workspaces::Workspace {
        serde_json::from_value(json!({
            "id": "e39f7d2667d64ca8a75c9c926611991d",
            "name": "shell-only",
            "role": "coding",
            "namespace": "adm-e39f7d2667d64ca8",
            "phase": phase,
            "runtime_status": runtime_status,
            "image": "adm-dev:test",
            "storage_class": "adm-replicated",
            "storage_size": "1Gi",
            "cpu": "1",
            "memory": "1Gi",
            "agent_enabled": false,
            "repositories": false,
            "harness": "none",
            "model": null,
            "herdr_space": null,
            "created_at": 1,
        }))
        .unwrap()
    }

    #[test]
    fn no_agent_workspace_activity_surfaces_unavailable_only_when_ready() {
        let unavailable = json!({
            "status": "unavailable",
            "error": "runtime status request failed: operation timed out"
        });
        // Ready + unavailable runtime status -> surfaces it with its reason.
        let ready_hung = no_agent_workspace(
            "ready",
            Some(json!({"podPhase": "Running", "ready": true, "activity": unavailable})),
        );
        assert_eq!(workspace_activity(&ready_hung), unavailable);

        // Ready + answering runtime -> `none`.
        let ready_ok = no_agent_workspace(
            "ready",
            Some(json!({"podPhase": "Running", "ready": true, "activity": {"status": "none"}})),
        );
        assert_eq!(workspace_activity(&ready_ok), json!({"status": "none"}));

        // Ready + missing runtime_status (older lifecycle) -> `none`.
        let older = no_agent_workspace("ready", None);
        assert_eq!(workspace_activity(&older), json!({"status": "none"}));

        // Non-ready phases stay `none`, even when runtime_status reports something else.
        for (phase, activity) in [
            ("stopped", json!({"status": "stopped", "since": 1})),
            ("provisioning", unavailable.clone()),
            ("starting", unavailable.clone()),
            (
                "queued",
                json!({"status": "queued", "place": 1, "waiting": 1}),
            ),
        ] {
            let workspace = no_agent_workspace(phase, Some(json!({"activity": activity})));
            assert_eq!(
                workspace_activity(&workspace),
                json!({"status": "none"}),
                "{phase}"
            );
        }

        // Deleted stays `deleted`.
        let deleted = no_agent_workspace("deleted", None);
        assert_eq!(workspace_activity(&deleted), json!({"status": "deleted"}));
    }
}
