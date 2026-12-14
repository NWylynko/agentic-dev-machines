//! The installation's defaults for new workspaces (TASK-241): the timezone
//! and default model chosen in `adm setup`. They belong to the cluster, not to
//! one client, so `adm setup`/`adm update` hand them to the lifecycle
//! container (`ADM_DEFAULT_TIMEZONE`, `ADM_DEFAULT_MODEL`) and admission fills
//! any create that does not choose its own. That covers the external MCP's
//! in-Pod `adm` (no setup config, a UTC Pod), bots' `createAgent` and a second
//! laptop alike.

use anyhow::{Context, Result};
use serde_json::{Value, json};

pub const TIMEZONE_ENV: &str = "ADM_DEFAULT_TIMEZONE";
pub const MODEL_ENV: &str = "ADM_DEFAULT_MODEL";

/// Writes the installing client's defaults into the lifecycle container's
/// environment: the timezone chosen in setup (else that machine's, as
/// `adm create` used to pick) and the default model. An unset one is removed.
pub fn set_lifecycle_defaults(env: &mut Vec<Value>, config: &crate::setup::Config) {
    for (variable, value) in [
        (TIMEZONE_ENV, crate::setup::workspace_timezone(config)),
        (MODEL_ENV, config.model.clone()),
    ] {
        env.retain(|entry| entry["name"] != variable);
        if let Some(value) = value {
            env.push(json!({"name":variable,"value":value}));
        }
    }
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

fn default_model() -> Result<Option<Value>> {
    from_env(MODEL_ENV)
        .map(|model| {
            crate::setup::validate_model(&model).with_context(|| {
                format!("the lifecycle's {MODEL_ENV} is invalid; run adm setup")
            })?;
            let (provider, id) = model.split_once('/').expect("validated PROVIDER/MODEL_ID");
            Ok(json!({"provider":provider,"id":id}))
        })
        .transpose()
}

fn unset(spec: &serde_json::Map<String, Value>, field: &str) -> bool {
    spec.get(field).is_none_or(Value::is_null)
}

/// Fills a create spec's timezone and model from the installation's defaults
/// when the caller chose none. A Claude Code agent never gets the default
/// model: it is a Pi model, and `adm-claude` would pass its id to Claude as
/// `--model`.
pub fn apply_to_create(spec: &mut Value) -> Result<()> {
    let spec = spec
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    if unset(spec, "timezone")
        && let Some(timezone) = default_timezone()?
    {
        spec.insert("timezone".into(), timezone.into());
    }
    // Not for Claude (its model is not Pi's) nor a workspace with no agent.
    if unset(spec, "model")
        && !matches!(
            spec.get("harness").and_then(Value::as_str),
            Some(crate::claude_agents::CLAUDE_HARNESS | crate::claude_agents::NO_AGENT_HARNESS)
        )
        && let Some(model) = default_model()?
    {
        spec.insert("model".into(), model);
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
