//! The installation's defaults for new workspaces (TASK-241): the timezone
//! chosen in `adm setup`. It belongs to the cluster, not to one client, so
//! `adm setup`/`adm update` hand it to the lifecycle container
//! (`ADM_DEFAULT_TIMEZONE`) and admission fills any create that does not
//! choose its own. That covers the external MCP's in-Pod `adm` (no setup
//! config, a UTC Pod), bots' `createAgent` and a second laptop alike.
//!
//! The default model used to travel the same way (`ADM_DEFAULT_MODEL`); it is
//! a setting per harness now (TASK-255, `src/models.rs`), and setup/update
//! move an installed lifecycle's `ADM_DEFAULT_MODEL` into `default-model-pi`
//! once (`remember_model_to_move`, `move_default_model`).

use crate::Cli;
use anyhow::{Context, Result};
use serde_json::{Value, json};

pub const TIMEZONE_ENV: &str = "ADM_DEFAULT_TIMEZONE";
/// Only read from an installed lifecycle, to move it into `default-model-pi`.
const RETIRED_MODEL_ENV: &str = "ADM_DEFAULT_MODEL";

/// Writes the installing client's defaults into the lifecycle container's
/// environment: the timezone chosen in setup (else that machine's, as
/// `adm create` used to pick). An unset one is removed.
pub fn set_lifecycle_defaults(env: &mut Vec<Value>, config: &crate::setup::Config) {
    env.retain(|entry| entry["name"] != TIMEZONE_ENV && entry["name"] != RETIRED_MODEL_ENV);
    if let Some(timezone) = crate::setup::workspace_timezone(config) {
        env.push(json!({"name":TIMEZONE_ENV,"value":timezone}));
    }
}

/// Where setup/update keep an installed lifecycle's `ADM_DEFAULT_MODEL`
/// between reading it and storing it as `default-model-pi`, so a run that
/// stops after replacing the lifecycle (which drops the env var) still moves
/// it on the next run.
fn model_to_move_path(cli: &Cli) -> std::path::PathBuf {
    cli.state_path().join("default-model-migration")
}

/// Before the lifecycle is replaced: keeps the installed lifecycle's
/// `ADM_DEFAULT_MODEL`, if any, to move into `default-model-pi` afterwards.
pub fn remember_model_to_move(cli: &Cli) -> Result<()> {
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
    .context("read the installed lifecycle's default model")?;
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(());
    }
    let deployment: Value =
        serde_json::from_slice(&bytes).context("decode the installed lifecycle Deployment")?;
    let model = deployment["spec"]["template"]["spec"]["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|container| container["name"] == "lifecycle")
        .flat_map(|container| container["env"].as_array().into_iter().flatten())
        .find(|entry| entry["name"] == RETIRED_MODEL_ENV)
        .and_then(|entry| entry["value"].as_str())
        .map(str::trim)
        .filter(|model| !model.is_empty());
    if let Some(model) = model {
        let path = model_to_move_path(cli);
        std::fs::create_dir_all(cli.state_path())?;
        std::fs::write(&path, model).with_context(|| format!("write {}", path.display()))?;
    }
    Ok(())
}

/// After the new lifecycle answers: stores a remembered default model as
/// `default-model-pi` unless that is already set. The lifecycle's answer is
/// final either way (a refused model is reported with the command to set one);
/// only an unreachable lifecycle keeps it for the next run.
pub fn move_default_model(connected: &Cli) -> Result<()> {
    let path = model_to_move_path(connected);
    let model = match std::fs::read_to_string(&path) {
        Ok(model) => model.trim().to_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error).with_context(|| format!("read {}", path.display())),
    };
    let key = crate::models::DEFAULT_MODEL_PI;
    let settings = connected.request_lifecycle("GET", "/v1/settings", None)?;
    let current = settings["settings"]
        .as_array()
        .and_then(|settings| settings.iter().find(|setting| setting["key"] == key))
        .with_context(|| format!("the updated lifecycle has no setting {key}"))?;
    if let Some(current) = current["value"].as_str() {
        eprintln!(
            "adm: {key} is already {current}; the old installation default model {model} was not moved"
        );
    } else {
        let saved = connected.request_lifecycle(
            "PUT",
            &format!("/v1/settings/{key}"),
            Some(&json!({"value": model, "baseRevision": settings["revision"]})),
        );
        match saved {
            Ok(_) => eprintln!("adm: moved the default model {model} to setting {key}"),
            Err(error)
                if error
                    .chain()
                    .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some()) =>
            {
                return Err(error.context(format!(
                    "move the default model {model} to setting {key}; run this again to retry"
                )));
            }
            Err(error) => eprintln!(
                "adm: the old installation default model {model} was not moved to setting {key}: {error:#}. Set one with adm settings set {key} PROVIDER/MODEL_ID"
            ),
        }
    }
    std::fs::remove_file(&path).with_context(|| format!("remove {}", path.display()))
}

fn from_env(variable: &str) -> Option<String> {
    std::env::var(variable)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn default_timezone() -> Result<Option<String>> {
    from_env(TIMEZONE_ENV)
        .map(|timezone| {
            crate::setup::validate_timezone(&timezone).with_context(|| {
                format!("the lifecycle's {TIMEZONE_ENV} is invalid; run adm setup")
            })?;
            Ok(timezone)
        })
        .transpose()
}

fn unset(spec: &serde_json::Map<String, Value>, field: &str) -> bool {
    spec.get(field).is_none_or(Value::is_null)
}

/// Fills a create spec's timezone from the installation's default when the
/// caller chose none. Its model comes from the harness's default-model
/// setting (`models::admit_create_model`).
pub fn apply_to_create(spec: &mut Value) -> Result<()> {
    let spec = spec
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    if unset(spec, "timezone")
        && let Some(timezone) = default_timezone()?
    {
        spec.insert("timezone".into(), timezone.into());
    }
    Ok(())
}

/// An image update without a timezone gets the installation's, the same one a
/// new workspace would get.
pub fn apply_to_update(request: &mut Value) -> Result<()> {
    let request = request
        .as_object_mut()
        .context("invalid lifecycle operation request: not an object")?;
    if unset(request, "timezone")
        && let Some(timezone) = default_timezone()?
    {
        request.insert("timezone".into(), timezone.into());
    }
    Ok(())
}

/// Applies the installation's defaults to an operation request of any kind.
pub fn apply_to_request(value: &mut Value) -> Result<()> {
    match value["kind"].as_str() {
        Some("create") => apply_to_create(&mut value["spec"]),
        Some("update") => apply_to_update(value),
        _ => Ok(()),
    }
}
