//! The installation's default timezone for new workspaces (TASK-241): the
//! `default-timezone` setting (ADM-153, `adm settings`). It belongs to the
//! cluster, not to one client, so admission fills any create that does not
//! choose its own. That covers the external MCP's in-Pod `adm` (a UTC Pod),
//! bots' `createAgent` and a second laptop alike.
//!
//! It and the default model used to be chosen in `adm setup` and handed to
//! the lifecycle container as env vars. Setup/update move an installed
//! lifecycle's values into the settings that replaced them once
//! (`remember_defaults_to_move`, `move_defaults`).

use crate::{Cli, workspaces::WorkspaceStore};
use anyhow::{Context, Result};
use serde_json::{Value, json};

pub const DEFAULT_TIMEZONE: &str = "default-timezone";

/// An env var an older setup/update wrote into the lifecycle container, only
/// read from an installed one, and the setting it moves into.
struct RetiredDefault {
    env: &'static str,
    what: &'static str,
    key: &'static str,
    value: &'static str,
    /// Where setup/update keep the value in the state directory between
    /// reading it and storing it as the setting, so a run that stops after
    /// replacing the lifecycle (which drops the env var) still moves it on
    /// the next run.
    file: &'static str,
}

const RETIRED_DEFAULTS: [RetiredDefault; 2] = [
    RetiredDefault {
        env: "ADM_DEFAULT_MODEL",
        what: "default model",
        key: crate::models::DEFAULT_MODEL_PI,
        value: "PROVIDER/MODEL_ID",
        file: "default-model-migration",
    },
    RetiredDefault {
        env: "ADM_DEFAULT_TIMEZONE",
        what: "default timezone",
        key: DEFAULT_TIMEZONE,
        value: "ZONE",
        file: "default-timezone-migration",
    },
];

/// Before the lifecycle is replaced: keeps the installed lifecycle's retired
/// defaults, if any, to move into their settings afterwards.
pub fn remember_defaults_to_move(cli: &Cli) -> Result<()> {
    let bytes = crate::workspaces::kubectl(
        cli,
        &[
            "get",
            "deployment",
            "adm-lifecycle",
            "-n",
            &cli.lifecycle_namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the installed lifecycle's default model and timezone")?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(());
    }
    let deployment: Value =
        serde_json::from_slice(&bytes).context("decode the installed lifecycle Deployment")?;
    for retired in &RETIRED_DEFAULTS {
        let value = deployment["spec"]["template"]["spec"]["containers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|container| container["name"] == "lifecycle")
            .flat_map(|container| container["env"].as_array().into_iter().flatten())
            .find(|entry| entry["name"] == retired.env)
            .and_then(|entry| entry["value"].as_str())
            .map(str::trim)
            .filter(|value| !value.is_empty());
        if let Some(value) = value {
            let path = cli.state_path().join(retired.file);
            std::fs::create_dir_all(cli.state_path())?;
            std::fs::write(&path, value).with_context(|| format!("write {}", path.display()))?;
        }
    }
    Ok(())
}

/// After the new lifecycle answers: stores each remembered default as its
/// setting.
pub fn move_defaults(connected: &Cli) -> Result<()> {
    RETIRED_DEFAULTS
        .iter()
        .try_for_each(|retired| move_default(connected, retired))
}

/// Stores one remembered default unless its setting is already set. The
/// lifecycle's answer is final either way (a refused value is reported with
/// the command to set one); only an unreachable lifecycle keeps it for the
/// next run.
fn move_default(connected: &Cli, retired: &RetiredDefault) -> Result<()> {
    let RetiredDefault { what, key, .. } = retired;
    let path = connected.state_path().join(retired.file);
    let value = match std::fs::read_to_string(&path) {
        Ok(value) => value.trim().to_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let settings = connected.request_lifecycle("GET", "/v1/settings", None)?;
    let current = settings["settings"]
        .as_array()
        .and_then(|settings| settings.iter().find(|setting| setting["key"] == *key))
        .with_context(|| format!("the updated lifecycle has no setting {key}"))?;
    if let Some(current) = current["value"].as_str() {
        eprintln!(
            "adm: {key} is already {current}; the old installation {what} {value} was not moved"
        );
    } else {
        let saved = connected.request_lifecycle(
            "PUT",
            &format!("/v1/settings/{key}"),
            Some(&json!({"value": value, "baseRevision": settings["revision"]})),
        );
        match saved {
            Ok(_) => eprintln!("adm: moved the {what} {value} to setting {key}"),
            Err(error)
                if error
                    .chain()
                    .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some()) =>
            {
                return Err(error.context(format!(
                    "move the {what} {value} to setting {key}; run this again to retry"
                )));
            }
            Err(error) => eprintln!(
                "adm: the old installation {what} {value} was not moved to setting {key}: {error:#}. Set one with adm settings set {key} {}",
                retired.value
            ),
        }
    }
    std::fs::remove_file(&path).with_context(|| format!("remove {}", path.display()))
}

/// The installation's `default-timezone` setting, checked against the images'
/// tzdata list (ADM-153). A made-up zone stored before they were checked is
/// refused with the way out.
pub(crate) fn default_timezone(connection: &rusqlite::Connection) -> Result<Option<String>> {
    let Some(timezone) =
        crate::settings::read_installation_settings(connection)?.value(DEFAULT_TIMEZONE)?
    else {
        return Ok(None);
    };
    crate::setup::validate_timezone(&timezone).with_context(|| {
        format!(
            "the setting {DEFAULT_TIMEZONE} is wrong; change it with adm settings set {DEFAULT_TIMEZONE} ZONE"
        )
    })?;
    Ok(Some(timezone))
}

/// Fills the timezone of a create that names none from the `default-timezone`
/// setting. An image update keeps a workspace's own timezone
/// (`Workspace::apply_update`) and fills from this setting only when the
/// workspace has no zone at all (ADM-383). A create's model comes from the
/// harness's default-model setting (`models::admit_create_model`).
pub fn apply_to_request(store: &WorkspaceStore, request: &mut Value) -> Result<()> {
    if request["kind"].as_str() != Some("create") {
        return Ok(());
    }
    let target = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    if target.get("timezone").is_none_or(Value::is_null)
        && let Some(timezone) = default_timezone(&store.connection)?
    {
        target.insert("timezone".into(), timezone.into());
    }
    Ok(())
}
