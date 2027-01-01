//! Installation settings (TASK-255): `adm settings` shows and edits them.
//! They live in the lifecycle's database beside the workspaces, so the CLI,
//! the external MCP's in-Pod `adm` and bots all see the same values, and a
//! change applies to the next create without `adm update`. One revisioned
//! document: a set names the revision it read and gets 409 when another set
//! landed first, like `adm agents-file`. Unknown keys and values fail loudly.
//!
//! `default-harness` is the harness of every create that names none (CLI,
//! external MCP, a bot's createAgent). `default-model-pi` and
//! `default-model-claude` are each harness's default model (unset by
//! default), checked against what the harness can run (`src/models.rs`).
//! `default-timezone` is every workspace's clock (`src/installation_defaults.rs`).
//! `egress-allowed-cidrs` and `kubernetes-api-workspaces` change what running
//! workspaces reach, at once (`src/workspace_egress.rs`).

use crate::Cli;
use crate::lifecycle_http::{Answer, Api, Call, Refusal, operator, operator_as_sent};
use crate::workspaces::{WorkspaceStore, now};
use anyhow::{Context, Result, bail, ensure};
use axum::{Router, http::Method};
use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::io::{BufRead, IsTerminal, Write};
use std::sync::Arc;

pub const SETTINGS_TABLES: &str = "CREATE TABLE IF NOT EXISTS installation_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,document TEXT NOT NULL,updated_at INTEGER NOT NULL);";

pub const DEFAULT_HARNESS: &str = "default-harness";

struct Setting {
    key: &'static str,
    description: &'static str,
    /// The values it takes; empty for a free-form setting, whose values
    /// `validate` checks.
    choices: &'static [&'static str],
    /// `None`: unset until someone sets it, and `adm settings unset` clears it.
    default: Option<&'static str>,
}

const SETTINGS: &[Setting] = &[
    Setting {
        key: DEFAULT_HARNESS,
        description: "the agent of every adm create, bot createAgent and external MCP create that names no --harness; none makes a shell with no agent (bots' createAgent refuses it)",
        choices: &["pi", "claude", "agy", "none"],
        default: Some("pi"),
    },
    Setting {
        key: crate::models::DEFAULT_MODEL_PI,
        description: "the model of every Pi agent created without --model, as PROVIDER/MODEL_ID from a logged-in provider; unset, Pi picks its own",
        choices: &[],
        default: None,
    },
    Setting {
        key: crate::models::DEFAULT_MODEL_CLAUDE,
        description: "the model of every Claude Code agent created without --model: opus, sonnet, haiku or a claude-* model id; unset, Claude picks its own",
        choices: &[],
        default: None,
    },
    Setting {
        key: crate::models::DEFAULT_MODEL_AGY,
        description: "the model of every agy agent created without --model: a bare gemini-* or claude-* model id (lowercase letters, digits, dots and dashes)",
        choices: &[],
        default: Some(crate::models::DEFAULT_AGY_MODEL),
    },
    Setting {
        key: crate::models::DEFAULT_CLAUDE_EFFORT,
        description: "Claude Code's effort level for every Claude agent created without --effort (a person changes it in the session with /effort)",
        choices: crate::models::CLAUDE_EFFORT_LEVELS,
        default: Some("medium"),
    },
    Setting {
        key: crate::installation_defaults::DEFAULT_TIMEZONE,
        description: "the clock of every workspace created without --timezone, as an IANA zone name such as America/Toronto; unset, UTC. Existing workspaces keep theirs; only one with no zone at all gets this at its next adm update-workspace",
        choices: &[],
        default: None,
    },
    Setting {
        key: crate::workspace_egress::ALLOWED_CIDRS,
        description: "private IPv4 ranges every workspace may reach, separated by commas, such as 192.168.1.20/32; unset, none. The cluster's own node, Pod and Service addresses stay closed. A change applies to every workspace at once",
        choices: &[],
        default: None,
    },
    Setting {
        key: crate::workspace_egress::KUBERNETES_API_WORKSPACES,
        description: "the workspaces that may reach this cluster's Kubernetes API, at its address and port only, as names separated by commas; unset, none. It stays with the workspace, not the name: one created again needs it again. A change applies at once",
        choices: &[],
        default: None,
    },
    Setting {
        key: crate::workspace_power::IDLE_STOP,
        description: "how long a coding agent may sit idle, with nobody attached, before ADM stops it and frees its agent slot; a prompt starts it again. Such as 90m, 2h or 1d; off never stops one",
        choices: &[],
        default: Some("2h"),
    },
    Setting {
        key: crate::workspace_power::IDLE_CLEAR,
        description: "how long a bot may sit idle, with nobody attached, before ADM empties its chat, so its next turn doesn't reread a long one; its files, loops and wakeup stay. Such as 30m or 2h; off never does",
        choices: &[],
        default: Some("1h"),
    },
    Setting {
        key: crate::agent_queue::QUEUE_CLUSTER_QUEUE,
        description: "the Kueue ClusterQueue coding agents wait in for a slot; when the cluster has no such ClusterQueue (or no Kueue), agents start straight away",
        choices: &[],
        default: Some("coding-agents"),
    },
    Setting {
        key: crate::agent_queue::QUEUE_SLOT_RESOURCE,
        description: "the Kueue resource each queued coding agent takes one of, beside its CPU and memory",
        choices: &[],
        default: Some("claude-slots"),
    },
    Setting {
        key: crate::agent_queue::QUEUE_SLOTS_PER_NODE,
        description: "how many coding agents may run for each live node, when the ClusterQueue is in ADM's Cohort; the ClusterQueue's CPU and memory quota must have room for that many",
        choices: &[],
        default: Some("3"),
    },
    Setting {
        key: crate::agent_queue::QUEUE_TRACKER_CONNECTOR,
        description: "the MCP connector (adm mcp) ADM reads a queued agent's --ticket priority from; unreachable, the agent queues on its project's weight",
        choices: &[],
        default: Some("tracker"),
    },
];

fn setting(key: &str) -> Result<&'static Setting> {
    SETTINGS
        .iter()
        .find(|setting| setting.key == key)
        .with_context(|| {
            format!(
                "unknown setting {key}; settings are {}",
                SETTINGS
                    .iter()
                    .map(|setting| setting.key)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        })
}

/// Checks a value for `key` and returns the form it is stored in.
fn validate(key: &str, value: &str) -> Result<String> {
    let setting = setting(key)?;
    if setting.choices.is_empty() {
        if crate::agent_queue::SETTINGS.contains(&key) {
            return crate::agent_queue::setting_value(key, value);
        }
        if key == crate::installation_defaults::DEFAULT_TIMEZONE {
            let value = value.trim();
            crate::setup::validate_timezone(value)?;
            return Ok(value.to_owned());
        }
        if [
            crate::workspace_power::IDLE_STOP,
            crate::workspace_power::IDLE_CLEAR,
        ]
        .contains(&key)
        {
            return crate::workspace_power::idle_setting(key, value);
        }
        if key == crate::workspace_egress::ALLOWED_CIDRS {
            return crate::workspace_egress::allowed_cidrs_setting(value);
        }
        if key == crate::workspace_egress::KUBERNETES_API_WORKSPACES {
            return crate::workspace_egress::api_workspaces_setting(value);
        }
        return crate::models::setting_value(key, value);
    }
    ensure!(
        setting.choices.contains(&value),
        "{key} must be one of {}, not {value:?}",
        setting.choices.join(", ")
    );
    Ok(value.to_owned())
}

/// The stored document: its revision (0 before the first set), the values
/// set so far, and when it last changed.
pub struct StoredSettings {
    pub revision: u64,
    values: Map<String, Value>,
    updated_at: Option<u64>,
}

impl StoredSettings {
    /// A setting's value, else its default; `None` when it has neither.
    pub fn value(&self, key: &str) -> Result<Option<String>> {
        let setting = setting(key)?;
        Ok(self
            .values
            .get(key)
            .and_then(Value::as_str)
            .or(setting.default)
            .map(str::to_owned))
    }

    fn described(&self, store: &WorkspaceStore) -> Result<DescribedSettings> {
        let settings = SETTINGS
            .iter()
            .map(|setting| {
                let mut value = self.value(setting.key)?;
                if setting.key == crate::workspace_egress::KUBERNETES_API_WORKSPACES
                    && let Some(ids) = &value
                {
                    value = crate::workspace_egress::workspace_names(store, ids)?;
                }
                Ok(DescribedSetting {
                    key: setting.key,
                    value,
                    default: setting.default,
                    choices: setting.choices,
                    description: setting.description,
                })
            })
            .collect::<Result<_>>()?;
        Ok(DescribedSettings {
            revision: self.revision,
            updated_at: self.updated_at,
            settings,
        })
    }
}

/// The answer to both settings routes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DescribedSettings {
    revision: u64,
    updated_at: Option<u64>,
    settings: Vec<DescribedSetting>,
}

#[derive(Serialize)]
struct DescribedSetting {
    key: &'static str,
    value: Option<String>,
    default: Option<&'static str>,
    choices: &'static [&'static str],
    description: &'static str,
}

pub(crate) fn read_installation_settings(
    connection: &rusqlite::Connection,
) -> Result<StoredSettings> {
    let row = connection
        .query_row(
            "SELECT revision,document,updated_at FROM installation_settings WHERE singleton=1",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        None => StoredSettings {
            revision: 0,
            values: Map::new(),
            updated_at: None,
        },
        Some((revision, document, updated_at)) => StoredSettings {
            revision: revision as u64,
            values: serde_json::from_str(&document)
                .context("the lifecycle's installation settings are corrupt")?,
            updated_at: Some(updated_at as u64),
        },
    })
}

impl WorkspaceStore {
    pub fn installation_settings(&self) -> Result<StoredSettings> {
        read_installation_settings(&self.connection)
    }

    /// Sets one value (`None` unsets it) when the document is still at
    /// `base_revision`; returns the current revision instead when another set
    /// landed first. `value` is already validated.
    fn set_installation_setting(
        &mut self,
        key: &str,
        value: Option<&str>,
        base_revision: u64,
    ) -> Result<std::result::Result<(), u64>> {
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::workspaces::ensure_store_fence(&transaction, self.fencing_token)?;
        let current = transaction
            .query_row(
                "SELECT revision,document FROM installation_settings WHERE singleton=1",
                [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let (revision, mut values) = match current {
            None => (0, Map::new()),
            Some((revision, document)) => (
                revision as u64,
                serde_json::from_str::<Map<String, Value>>(&document)?,
            ),
        };
        if revision != base_revision {
            return Ok(Err(revision));
        }
        match value {
            Some(value) => values.insert(key.to_owned(), value.into()),
            None => values.remove(key),
        };
        transaction.execute(
            "INSERT INTO installation_settings(singleton,revision,document,updated_at) VALUES(1,?1,?2,?3) ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,document=excluded.document,updated_at=excluded.updated_at",
            params![
                (revision + 1) as i64,
                serde_json::to_string(&values)?,
                now() as i64
            ],
        )?;
        transaction.commit()?;
        Ok(Ok(()))
    }
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route(
            "/v1/settings",
            operator(&Method::GET, |call| {
                let store = call.cli().store()?;
                Ok((200, store.installation_settings()?.described(&store)?))
            }),
        )
        .route(
            &format!("{SETTING_ROUTE}{{*key}}"),
            operator_as_sent(&Method::PUT, change_setting),
        )
}

const SETTING_ROUTE: &str = "/v1/settings/";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SettingChange {
    /// None unsets it.
    value: Option<String>,
    /// The revision the change was made to.
    base_revision: u64,
}

fn change_setting(call: &Call) -> Answer<DescribedSettings> {
    call.cli().check_lifecycle_fence()?;
    let key = call
        .path_as_sent()
        .strip_prefix(SETTING_ROUTE)
        .context("not a setting's route")?;
    let SettingChange {
        value,
        base_revision,
    } = call.body()?;
    let value = match value {
        None => {
            ensure!(
                resettable(key)?,
                "{key} always has a value; set it to one of its choices instead"
            );
            None
        }
        Some(value) => Some(validate(key, &value)?),
    };
    // A Pi default nobody can use is refused now, not at every create.
    if key == crate::models::DEFAULT_MODEL_PI
        && let Some(model) = &value
    {
        let (provider, _) = model.split_once('/').expect("validated PROVIDER/MODEL_ID");
        crate::claude_agents::require_provider_login(provider)?;
    }
    // Held until every workspace has the new policy.
    let mut egress = changes_egress(key).then(crate::workspace_egress::change);
    let value = match value {
        Some(value) if egress.is_some() => Some(crate::workspace_egress::admit_setting(
            call.cli(),
            key,
            value,
        )?),
        value => value,
    };
    let mut store = call.cli().store()?;
    if let Err(current) = store.set_installation_setting(key, value.as_deref(), base_revision)? {
        return Err(Refusal::new(409, "SETTINGS_CONFLICT")
            .because(format!(
                "installation settings changed since revision {base_revision} (now revision {current}); read them again and retry"
            ))
            .into());
    }
    match &value {
        Some(value) => eprintln!("adm lifecycle: setting {key} is now {value}"),
        None => eprintln!("adm lifecycle: setting {key} is now unset"),
    }
    if let Some(applied) = &mut egress {
        crate::workspace_egress::apply(
            call.cli(),
            applied,
            crate::workspace_egress::Existing::Moved,
        )
        .with_context(|| {
            format!("{key} is saved, but the workspaces don't have it yet; set it again to retry")
        })?;
    }
    if matches!(
        key,
        crate::agent_queue::QUEUE_SLOTS_PER_NODE | crate::agent_queue::QUEUE_SLOT_RESOURCE
    ) {
        crate::agent_slots::settings_changed(call.cli())?;
    }
    Ok((200, store.installation_settings()?.described(&store)?))
}

/// The settings the workspaces' network policy is made from.
fn changes_egress(key: &str) -> bool {
    [
        crate::workspace_egress::ALLOWED_CIDRS,
        crate::workspace_egress::KUBERNETES_API_WORKSPACES,
    ]
    .contains(&key)
}

/// A setting with no default can be unset; a free-form one with a default
/// (the agent queue's names) is reset to it. One with choices always has one.
fn resettable(key: &str) -> Result<bool> {
    let setting = setting(key)?;
    Ok(setting.default.is_none() || setting.choices.is_empty())
}

fn unset(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(|value| value.trim().is_empty())
}

/// Gives a create that names no harness the installation's `default-harness`,
/// and says whether it did.
pub fn apply_default_harness(store: &WorkspaceStore, request: &mut Value) -> Result<bool> {
    if request["kind"] != "create" || !unset(&request["spec"]["harness"]) {
        return Ok(false);
    }
    let harness = store
        .installation_settings()?
        .value(DEFAULT_HARNESS)?
        .context("default-harness has a default")?;
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    spec.insert("harness".into(), harness.into());
    Ok(true)
}

/// The installation's default harness, as a client reads it.
pub fn default_harness(cli: &Cli) -> Result<String> {
    client_value(cli, DEFAULT_HARNESS)?
        .context("the lifecycle's settings have no default-harness; run adm update")
}

/// One setting's value as a client reads it; `None` when it is not set.
pub fn client_value(cli: &Cli, key: &str) -> Result<Option<String>> {
    let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
    Ok(find(&document, key)?["value"].as_str().map(str::to_owned))
}

#[derive(clap::Subcommand)]
pub enum SettingsAction {
    /// Print one setting's value (an empty line when it is not set).
    Get { key: String },
    /// Change one setting; it applies to the next create at once.
    Set { key: String, value: String },
    /// Clear a setting that may be unset (a default model, the timezone, a network setting), or reset a queue name to its default.
    Unset { key: String },
}

pub fn run(cli: &Cli, action: Option<&SettingsAction>) -> Result<()> {
    match action {
        Some(SettingsAction::Get { key }) => {
            setting(key)?;
            let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
            println!("{}", find(&document, key)?["value"].as_str().unwrap_or(""));
            Ok(())
        }
        Some(SettingsAction::Set { key, value }) => {
            let value = validate(key, value)?;
            set(cli, key, Some(&value))
        }
        Some(SettingsAction::Unset { key }) => {
            ensure!(
                resettable(key)?,
                "{key} always has a value; set it to one of its choices instead"
            );
            set(cli, key, None)
        }
        None => {
            let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
            print_settings(&document)?;
            if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() {
                edit_interactively(cli, &document)?;
            }
            Ok(())
        }
    }
}

fn find<'a>(document: &'a Value, key: &str) -> Result<&'a Value> {
    document["settings"]
        .as_array()
        .and_then(|settings| settings.iter().find(|s| s["key"] == key))
        .with_context(|| format!("the lifecycle does not know setting {key}; run adm update"))
}

/// Reads the settings and changes one of them.
pub(crate) fn set(cli: &Cli, key: &str, value: Option<&str>) -> Result<()> {
    let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
    set_at(cli, &document, key, value)
}

fn set_at(cli: &Cli, document: &Value, key: &str, value: Option<&str>) -> Result<()> {
    let revision = document["revision"]
        .as_u64()
        .context("installation settings have no revision")?;
    // No time limit: a network setting is given to every workspace first.
    let saved = cli.request_lifecycle_wait(
        "PUT",
        &format!("/v1/settings/{key}"),
        Some(&json!({"value": value, "baseRevision": revision})),
    )?;
    let now = find(&saved, key)?["value"]
        .as_str()
        .unwrap_or("not set")
        .to_owned();
    println!(
        "{key} is now {now} (revision {}). It applies to {}.",
        saved["revision"],
        if changes_egress(key) {
            "every workspace now"
        } else {
            "the next create"
        }
    );
    Ok(())
}

fn print_settings(document: &Value) -> Result<()> {
    let settings = document["settings"]
        .as_array()
        .context("installation settings are missing")?;
    for (index, setting) in settings.iter().enumerate() {
        let choices = setting["choices"]
            .as_array()
            .map(|choices| {
                choices
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", ")
            })
            .unwrap_or_default();
        let takes = match setting["default"].as_str() {
            Some(default) if choices.is_empty() => format!("default {default}"),
            Some(default) => format!("one of {choices}; default {default}"),
            None => "unset by default; adm settings unset clears it".to_owned(),
        };
        println!(
            "{}. {} = {}  ({}; {takes})",
            index + 1,
            setting["key"].as_str().unwrap_or(""),
            setting["value"].as_str().unwrap_or("(not set)"),
            setting["description"].as_str().unwrap_or(""),
        );
    }
    Ok(())
}

fn ask(question: &str) -> Result<String> {
    print!("{question}");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().lock().read_line(&mut answer)?;
    Ok(answer.trim().to_owned())
}

/// In a terminal, `adm settings` lets a person pick a setting and a value.
fn edit_interactively(cli: &Cli, document: &Value) -> Result<()> {
    let settings = document["settings"].as_array().cloned().unwrap_or_default();
    let picked = ask("Change which setting? (number, Enter to leave them) ")?;
    if picked.is_empty() {
        return Ok(());
    }
    let Some(setting) = picked
        .parse::<usize>()
        .ok()
        .and_then(|number| settings.get(number.checked_sub(1)?))
    else {
        bail!("no setting number {picked}; nothing changed");
    };
    let key = setting["key"].as_str().context("setting has no key")?;
    let free_form = setting["choices"]
        .as_array()
        .is_none_or(|choices| choices.is_empty());
    if setting["default"].is_null() || free_form {
        let answer = ask(&format!(
            "New {key}? ({}, - to {}, Enter to keep it) ",
            if key == crate::installation_defaults::DEFAULT_TIMEZONE {
                "an IANA zone name"
            } else if key == crate::workspace_egress::ALLOWED_CIDRS {
                "IPv4 ranges, separated by commas"
            } else if key == crate::workspace_egress::KUBERNETES_API_WORKSPACES {
                "workspace names, separated by commas"
            } else if key == crate::models::DEFAULT_MODEL_AGY || setting["default"].is_null() {
                "a model"
            } else {
                "a name"
            },
            if setting["default"].is_null() {
                "unset it"
            } else {
                "reset it to its default"
            },
        ))?;
        return match answer.as_str() {
            "" => Ok(()),
            "-" => set_at(cli, document, key, None),
            answer => set_at(cli, document, key, Some(&validate(key, answer)?)),
        };
    }
    let choices = setting["choices"]
        .as_array()
        .map(|choices| {
            choices
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    for (index, choice) in choices.iter().enumerate() {
        let current = if setting["value"] == choice.as_str() {
            " (current)"
        } else {
            ""
        };
        println!("  {}. {choice}{current}", index + 1);
    }
    let answer = ask(&format!("New {key}? (number, Enter to keep it) "))?;
    if answer.is_empty() {
        return Ok(());
    }
    let Some(value) = answer
        .parse::<usize>()
        .ok()
        .and_then(|number| choices.get(number.checked_sub(1)?))
    else {
        bail!("no choice number {answer}; nothing changed");
    };
    set_at(cli, document, key, Some(value))
}
