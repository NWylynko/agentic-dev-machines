//! Installation settings (TASK-255): `adm settings` shows and edits them.
//! They live in the lifecycle's database beside the workspaces, so the CLI,
//! the external MCP's in-Pod `adm` and bots all see the same values, and a
//! change applies to the next create without `adm update`. One revisioned
//! document: a set names the revision it read and gets 409 when another set
//! landed first, like `adm agents-file`. Unknown keys and values fail loudly.
//!
//! The first setting is `default-harness`: the harness of every create that
//! names none (CLI, external MCP, a bot's createAgent).

use crate::Cli;
use crate::workspaces::{WorkspaceStore, now};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use serde_json::{Map, Value, json};
use std::io::{BufRead, IsTerminal, Write};

pub const SETTINGS_TABLES: &str = "CREATE TABLE IF NOT EXISTS installation_settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,document TEXT NOT NULL,updated_at INTEGER NOT NULL);";

pub const DEFAULT_HARNESS: &str = "default-harness";

struct Setting {
    key: &'static str,
    description: &'static str,
    choices: &'static [&'static str],
    default: &'static str,
}

const SETTINGS: &[Setting] = &[Setting {
    key: DEFAULT_HARNESS,
    description: "the agent of every adm create, bot createAgent and external MCP create that names no --harness; none makes a shell with no agent (bots' createAgent refuses it)",
    choices: &["pi", "claude", "none"],
    default: "pi",
}];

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

fn validate(key: &str, value: &str) -> Result<()> {
    let setting = setting(key)?;
    ensure!(
        setting.choices.contains(&value),
        "{key} must be one of {}, not {value:?}",
        setting.choices.join(", ")
    );
    Ok(())
}

/// The stored document: its revision (0 before the first set), the values
/// set so far, and when it last changed.
pub struct StoredSettings {
    pub revision: u64,
    values: Map<String, Value>,
    updated_at: Option<u64>,
}

impl StoredSettings {
    /// A setting's value, else its default.
    pub fn value(&self, key: &str) -> Result<String> {
        let setting = setting(key)?;
        Ok(self
            .values
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or(setting.default)
            .to_owned())
    }

    fn to_json(&self) -> Result<Value> {
        let settings = SETTINGS
            .iter()
            .map(|setting| {
                Ok(json!({
                    "key": setting.key,
                    "value": self.value(setting.key)?,
                    "default": setting.default,
                    "choices": setting.choices,
                    "description": setting.description,
                }))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(json!({"revision": self.revision, "updatedAt": self.updated_at, "settings": settings}))
    }
}

impl WorkspaceStore {
    pub fn installation_settings(&self) -> Result<StoredSettings> {
        let row = self
            .connection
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

    /// Sets one value when the document is still at `base_revision`; returns
    /// the current revision instead when another set landed first.
    fn set_installation_setting(
        &mut self,
        key: &str,
        value: &str,
        base_revision: u64,
    ) -> Result<std::result::Result<(), u64>> {
        validate(key, value)?;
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
        values.insert(key.to_owned(), value.into());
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

/// `GET /v1/settings` and `PUT /v1/settings/KEY` for the operator.
pub fn operator_route(
    cli: &Cli,
    store: &mut WorkspaceStore,
    method: &str,
    path: &str,
    body: &[u8],
) -> Option<Result<(u16, Value)>> {
    if method == "GET" && path == "/v1/settings" {
        return Some(
            store
                .installation_settings()
                .and_then(|settings| Ok((200, settings.to_json()?))),
        );
    }
    let key = path.strip_prefix("/v1/settings/")?;
    if method != "PUT" {
        return None;
    }
    Some((|| {
        cli.check_lifecycle_fence()?;
        let request: Value = serde_json::from_slice(body).context("invalid settings request")?;
        let value = request["value"]
            .as_str()
            .context("a setting's value must be a string")?;
        let base = request["baseRevision"]
            .as_u64()
            .context("a settings change must name the baseRevision it read")?;
        match store.set_installation_setting(key, value, base)? {
            Ok(()) => {
                eprintln!("adm lifecycle: setting {key} is now {value}");
                Ok((200, store.installation_settings()?.to_json()?))
            }
            Err(current) => Ok((
                409,
                json!({"error":{"code":"SETTINGS_CONFLICT","message":format!(
                    "installation settings changed since revision {base} (now revision {current}); read them again and retry"
                )}}),
            )),
        }
    })())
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
    let harness = store.installation_settings()?.value(DEFAULT_HARNESS)?;
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    spec.insert("harness".into(), harness.into());
    Ok(true)
}

/// The installation's default harness, as a client reads it.
pub fn default_harness(cli: &Cli) -> Result<String> {
    let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
    document["settings"]
        .as_array()
        .and_then(|settings| settings.iter().find(|s| s["key"] == DEFAULT_HARNESS))
        .and_then(|setting| setting["value"].as_str())
        .map(str::to_owned)
        .context("the lifecycle's settings have no default-harness; run adm update")
}

#[derive(clap::Subcommand)]
pub enum SettingsAction {
    /// Print one setting's value.
    Get { key: String },
    /// Change one setting; it applies to the next create at once.
    Set { key: String, value: String },
}

pub fn run(cli: &Cli, action: Option<&SettingsAction>) -> Result<()> {
    match action {
        Some(SettingsAction::Get { key }) => {
            setting(key)?;
            let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
            let value = find(&document, key)?["value"]
                .as_str()
                .context("setting has no value")?
                .to_owned();
            println!("{value}");
            Ok(())
        }
        Some(SettingsAction::Set { key, value }) => {
            validate(key, value)?;
            let document = cli.request_lifecycle("GET", "/v1/settings", None)?;
            set(cli, &document, key, value)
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

fn set(cli: &Cli, document: &Value, key: &str, value: &str) -> Result<()> {
    let revision = document["revision"]
        .as_u64()
        .context("installation settings have no revision")?;
    let saved = cli.request_lifecycle(
        "PUT",
        &format!("/v1/settings/{key}"),
        Some(&json!({"value": value, "baseRevision": revision})),
    )?;
    println!(
        "{key} is now {value} (revision {}). It applies to the next create.",
        saved["revision"]
    );
    Ok(())
}

fn print_settings(document: &Value) -> Result<()> {
    let settings = document["settings"]
        .as_array()
        .context("installation settings are missing")?;
    for (index, setting) in settings.iter().enumerate() {
        println!(
            "{}. {} = {}  ({}; one of {}; default {})",
            index + 1,
            setting["key"].as_str().unwrap_or(""),
            setting["value"].as_str().unwrap_or(""),
            setting["description"].as_str().unwrap_or(""),
            setting["choices"]
                .as_array()
                .map(|choices| choices
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "))
                .unwrap_or_default(),
            setting["default"].as_str().unwrap_or(""),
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
    set(cli, document, key, value)
}
