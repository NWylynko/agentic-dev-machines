//! Which model a harness runs (TASK-255). Each harness has its own default in
//! `adm settings` (`default-model-pi`, `default-model-claude`), and the
//! lifecycle refuses a model the harness can't run, at `adm settings set` and
//! at every create, so the CLI, the external MCP and bots' createAgent are held
//! to the same rule. The client never fills a model itself.
//!
//! Pi takes `PROVIDER/MODEL_ID` from a logged-in provider. Claude Code takes
//! `opus`, `sonnet`, `haiku` or a `claude-*` id, given bare, as `claude/ID` or
//! as `anthropic/claude-*`, and always stored one way: `{provider: "claude",
//! id}` (shown `claude/ID`). `claude` is the login the model runs on (`adm
//! login claude`), and `anthropic/claude-*` is also a valid Pi model, so
//! storing that for Claude would read like a Pi model in `adm list`, `adm
//! status` and `adm inspect`. A workspace with no agent takes no model.
//!
//! Claude Code also takes an effort level (TASK-312): `--effort` at create,
//! else setting `default-claude-effort` (medium unless set), one of the levels
//! the pinned Claude Code takes. Other harnesses take none.

use crate::claude_agents::{AGY_HARNESS, CLAUDE_HARNESS, NO_AGENT_HARNESS};
use crate::workspaces::WorkspaceStore;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

pub const DEFAULT_MODEL_PI: &str = "default-model-pi";
pub const DEFAULT_MODEL_CLAUDE: &str = "default-model-claude";
pub const DEFAULT_MODEL_AGY: &str = "default-model-agy";
pub const DEFAULT_AGY_MODEL: &str = "gemini-4-neon-high";
pub const DEFAULT_CLAUDE_EFFORT: &str = "default-claude-effort";

/// The effort levels the pinned Claude Code takes (`claude --effort`):
/// `image/claude-effort-levels.json`, which `image/claude-effort.test.mjs`
/// checks against that version's `claude --help` and a unit test here
/// checks against this list. `adm-claude` passes the workspace's level as
/// `--effort`, never `CLAUDE_CODE_EFFORT_LEVEL`, which would override the
/// `/effort` a person uses to change it for the session.
pub const CLAUDE_EFFORT_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];

pub(crate) const CLAUDE_ALIASES: [&str; 3] = ["opus", "sonnet", "haiku"];

/// The provider a Claude Code model is stored under.
pub const CLAUDE_MODEL_PROVIDER: &str = "claude";
/// The provider an agy model is stored under.
pub const AGY_MODEL_PROVIDER: &str = "agy";

/// A model as text: `PROVIDER/ID`, or a bare `ID`.
fn shown(provider: Option<&str>, id: &str) -> String {
    match provider {
        Some(provider) => format!("{provider}/{id}"),
        None => id.to_owned(),
    }
}

fn split(model: &str) -> (Option<&str>, &str) {
    match model.split_once('/') {
        Some((provider, id)) => (Some(provider), id),
        None => (None, model),
    }
}

fn claude_refusal(model: &str) -> anyhow::Error {
    anyhow::anyhow!(
        "model {model} can't run on harness claude; claude takes opus, sonnet, haiku or a claude-* model id"
    )
}

/// A Claude Code model id, alias or full: `opus`, `sonnet[1m]`,
/// `claude-opus-5-5`. Ids are short, with no spaces or slashes.
fn is_claude_id(id: &str) -> bool {
    let base = id.split_once('[').map_or(
        id,
        |(base, rest)| {
            if rest.ends_with(']') { base } else { "" }
        },
    );
    let well_formed = !id.is_empty()
        && id.len() <= 100
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._[]".contains(&byte));
    well_formed
        && (CLAUDE_ALIASES.contains(&base)
            || base
                .strip_prefix("claude-")
                .is_some_and(|rest| !rest.is_empty()))
}

/// The id Claude Code runs for a model given as `provider`/`id`, or why it
/// can't run one.
fn claude_model_id(provider: Option<&str>, id: &str) -> Result<String> {
    let runs = match provider {
        None | Some(CLAUDE_MODEL_PROVIDER) => is_claude_id(id),
        Some("anthropic") => id.starts_with("claude-") && is_claude_id(id),
        Some(_) => false,
    };
    if runs {
        Ok(id.to_owned())
    } else {
        Err(claude_refusal(&shown(provider, id)))
    }
}

fn agy_refusal(model: &str, allow_agy_provider: bool) -> anyhow::Error {
    if allow_agy_provider {
        anyhow::anyhow!(
            "model {model} can't run on harness agy; agy takes a gemini-* or claude-* model id (bare or with provider agy; lowercase letters, digits, dots and dashes)"
        )
    } else {
        anyhow::anyhow!(
            "model {model} can't run on harness agy; agy takes a bare gemini-* or claude-* model id (lowercase letters, digits, dots and dashes)"
        )
    }
}

/// An agy model id: starts with `gemini-` or `claude-` and uses only lowercase
/// ASCII letters, digits, dots and dashes.
fn is_agy_id(id: &str) -> bool {
    id.len() <= 100
        && (id
            .strip_prefix("gemini-")
            .is_some_and(|rest| !rest.is_empty())
            || id
                .strip_prefix("claude-")
                .is_some_and(|rest| !rest.is_empty()))
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte))
}

fn agy_model_id(provider: Option<&str>, id: &str, allow_agy_provider: bool) -> Result<String> {
    let runs = match provider {
        None => is_agy_id(id),
        Some(AGY_MODEL_PROVIDER) if allow_agy_provider => is_agy_id(id),
        _ => false,
    };
    if runs {
        Ok(id.to_owned())
    } else {
        Err(agy_refusal(&shown(provider, id), allow_agy_provider))
    }
}

fn pi_model(provider: Option<&str>, id: &str) -> Result<(String, String)> {
    match provider {
        Some(provider) if !provider.is_empty() && !id.is_empty() && !id.contains('/') => {
            Ok((provider.to_owned(), id.to_owned()))
        }
        _ => bail!(
            "harness pi takes a model as PROVIDER/MODEL_ID (for example anthropic/claude-sonnet-5-5), not {}",
            shown(provider, id)
        ),
    }
}

/// Validates a value for a default-model setting and returns the form it is
/// stored in: Pi's `PROVIDER/MODEL_ID`, Claude's or agy's bare id.
pub fn setting_value(key: &str, value: &str) -> Result<String> {
    let value = value.trim();
    ensure!(
        !value.is_empty() && !value.chars().any(char::is_whitespace),
        "{key} must be a model name without spaces"
    );
    let (provider, id) = split(value);
    match key {
        DEFAULT_MODEL_PI => {
            let (provider, id) = pi_model(provider, id)?;
            Ok(format!("{provider}/{id}"))
        }
        DEFAULT_MODEL_CLAUDE => claude_model_id(provider, id),
        DEFAULT_MODEL_AGY => agy_model_id(provider, id, false),
        _ => bail!("{key} is not a model setting"),
    }
}

/// The setting that holds a harness's default model.
fn default_key(harness: &str) -> Option<&'static str> {
    match harness {
        "pi" => Some(DEFAULT_MODEL_PI),
        CLAUDE_HARNESS => Some(DEFAULT_MODEL_CLAUDE),
        AGY_HARNESS => Some(DEFAULT_MODEL_AGY),
        _ => None,
    }
}

/// A `--model` as typed, in a spec's form. A bare one (sonnet) has no
/// provider; the harness it is checked against fills in its own.
pub fn typed_model(model: &str) -> Value {
    match model.split_once('/') {
        Some((provider, id)) => json!({"provider":provider,"id":id}),
        None => json!({"id":model}),
    }
}

/// The model of a spec, as the CLI (`{"id"}` for a bare `--model sonnet`)
/// or a bot (`{"provider","id"}`) sends it.
fn spec_model(model: &Value) -> Result<(Option<String>, String)> {
    let object = model
        .as_object()
        .context("model must be an object with provider and id")?;
    ensure!(
        object.keys().all(|key| key == "provider" || key == "id"),
        "model accepts only provider and id"
    );
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .context("model must contain provider and id")?;
    let provider = match object.get("provider") {
        None | Some(Value::Null) => None,
        Some(provider) => Some(
            provider
                .as_str()
                .context("model provider must be a string")?
                .to_owned(),
        ),
    };
    Ok((provider, id.to_owned()))
}

/// Fills a create's model from its harness's default when it names none, and
/// refuses one the harness can't run; a Claude model is stored as
/// `{provider: claude, id}`. Runs after `apply_default_harness`, so the
/// harness is final. `none` is left to `require_no_agent_options`.
pub fn admit_create_model(store: &WorkspaceStore, request: &mut Value) -> Result<()> {
    if request["kind"] != "create" {
        return Ok(());
    }
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    let harness = match spec.get("harness").and_then(Value::as_str) {
        None | Some("") | Some("pi") => "pi",
        Some(harness) => harness,
    }
    .to_owned();
    if harness == NO_AGENT_HARNESS {
        return Ok(());
    }
    let Some(default_key) = default_key(&harness) else {
        // admit_harness refuses an unknown harness.
        return Ok(());
    };
    if spec.get("model").is_none_or(Value::is_null) {
        let settings = store.installation_settings()?;
        let Some(default) = settings.value(default_key)? else {
            return Ok(());
        };
        let (provider, id) = split(&default);
        spec.insert("model".into(), json!({"provider": provider, "id": id}));
    }
    let model = fit_to_harness(&harness, &spec["model"])?;
    spec.insert("model".into(), model);
    Ok(())
}

/// Fills a Claude create's effort from `default-claude-effort` when it names
/// none, and refuses an unknown level or an effort for any other harness.
/// Runs after `apply_default_harness`, so the harness is final.
pub fn admit_create_effort(store: &WorkspaceStore, request: &mut Value) -> Result<()> {
    if request["kind"] != "create" {
        return Ok(());
    }
    let spec = request["spec"]
        .as_object_mut()
        .context("invalid lifecycle operation request: spec is not an object")?;
    let harness = match spec.get("harness").and_then(Value::as_str) {
        None | Some("") => "pi",
        Some(harness) => harness,
    }
    .to_owned();
    let given = spec.get("effort").filter(|effort| !effort.is_null());
    if harness != CLAUDE_HARNESS {
        ensure!(
            given.is_none(),
            "harness {harness} takes no effort level; --effort is for harness claude"
        );
        return Ok(());
    }
    let effort = match given {
        Some(effort) => effort
            .as_str()
            .context("effort must be a string")?
            .to_owned(),
        None => store
            .installation_settings()?
            .value(DEFAULT_CLAUDE_EFFORT)?
            .context("default-claude-effort has no value")?,
    };
    ensure!(
        CLAUDE_EFFORT_LEVELS.contains(&effort.as_str()),
        "effort {effort} isn't a Claude Code effort level; claude takes {}",
        CLAUDE_EFFORT_LEVELS.join(", ")
    );
    spec.insert("effort".into(), json!(effort));
    Ok(())
}

/// A model in the one form `harness` (`pi`, `claude` or `agy`) stores it, or
/// why that harness can't run it.
pub fn fit_to_harness(harness: &str, model: &Value) -> Result<Value> {
    let (provider, id) = spec_model(model)?;
    Ok(match harness {
        CLAUDE_HARNESS => {
            json!({"provider": CLAUDE_MODEL_PROVIDER, "id": claude_model_id(provider.as_deref(), &id)?})
        }
        AGY_HARNESS => {
            json!({"provider": AGY_MODEL_PROVIDER, "id": agy_model_id(provider.as_deref(), &id, true)?})
        }
        _ => {
            let (provider, id) = pi_model(provider.as_deref(), &id)?;
            json!({"provider": provider, "id": id})
        }
    })
}

/// Why a stored workspace's model can't run on its harness, for `adm status`
/// and `adm doctor`. Only Claude agents are checked: they are the ones that
/// could be created with a Pi model before admission checked (TASK-255), and
/// `adm-claude` still passes it to Claude as `--model`.
pub fn stored_model_problem(workspace: &Value) -> Option<String> {
    if workspace["harness"] != CLAUDE_HARNESS {
        return None;
    }
    let (provider, id) = spec_model(workspace.get("model").filter(|m| !m.is_null())?).ok()?;
    let error = claude_model_id(provider.as_deref(), &id).err()?;
    let name = workspace["name"].as_str().unwrap_or("NAME");
    Some(format!(
        "{error}; Claude gets --model {id} and warns. Recreate it: adm destroy {name}, then adm create {name} --harness claude, with --model sonnet (or any Claude model) or none for default-model-claude"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_models_are_stored_as_their_id() {
        for (given, stored) in [
            ("sonnet", "sonnet"),
            ("opus[1m]", "opus[1m]"),
            ("claude-opus-5-5", "claude-opus-5-5"),
            ("claude/haiku", "haiku"),
            ("anthropic/claude-opus-5-5", "claude-opus-5-5"),
        ] {
            assert_eq!(
                setting_value(DEFAULT_MODEL_CLAUDE, given).unwrap(),
                stored,
                "{given}"
            );
        }
        for refused in [
            "grok-4.7",
            "xai/grok-4.7",
            "anthropic/sonnet",
            "claude-",
            "gpt-6",
            "sonnet[1m",
            "a/b/c",
        ] {
            let error = setting_value(DEFAULT_MODEL_CLAUDE, refused).unwrap_err();
            assert!(
                error.to_string().contains("can't run on harness claude"),
                "{refused}: {error}"
            );
        }
    }

    #[test]
    fn the_effort_levels_are_the_pinned_claude_codes() {
        let pinned: Vec<String> =
            serde_json::from_str(include_str!("../image/claude-effort-levels.json")).unwrap();
        assert_eq!(pinned, CLAUDE_EFFORT_LEVELS);
    }

    #[test]
    fn pi_models_need_a_provider() {
        assert_eq!(
            setting_value(DEFAULT_MODEL_PI, "xai/grok-4.7").unwrap(),
            "xai/grok-4.7"
        );
        for refused in ["opus", "/x", "xai/", "a/b/c"] {
            assert!(
                setting_value(DEFAULT_MODEL_PI, refused)
                    .unwrap_err()
                    .to_string()
                    .contains("PROVIDER/MODEL_ID"),
                "{refused}"
            );
        }
    }

    #[test]
    fn only_a_claude_agent_with_a_model_claude_cannot_run_is_flagged() {
        let workspace =
            |harness: Value, model: Value| json!({"name":"w","harness":harness,"model":model});
        let grok = json!({"provider":"xai","id":"grok-4.7"});
        let problem = stored_model_problem(&workspace(json!("claude"), grok.clone())).unwrap();
        assert!(
            problem.contains("model xai/grok-4.7 can't run on harness claude")
                && problem.contains("adm destroy w"),
            "{problem}"
        );
        assert!(stored_model_problem(&workspace(Value::Null, grok)).is_none());
        assert!(
            stored_model_problem(&workspace(
                json!("claude"),
                json!({"provider":"anthropic","id":"claude-opus-5-5"})
            ))
            .is_none()
        );
        assert!(stored_model_problem(&workspace(json!("claude"), Value::Null)).is_none());
    }

    #[test]
    fn agy_models_are_gemini_or_claude_ids_stored_under_provider_agy() {
        for given in [
            "gemini-4-neon-high",
            "gemini-2.5-pro",
            "gemini-3.0-flash-lite",
            "claude-sonnet-5-5-high",
            "claude-opus-4.6",
        ] {
            assert_eq!(
                setting_value("default-model-agy", given).unwrap(),
                given,
                "{given}"
            );
            assert_eq!(
                fit_to_harness("agy", &json!({"id": given})).unwrap(),
                json!({"provider": "agy", "id": given}),
                "{given}"
            );
            assert_eq!(
                fit_to_harness("agy", &json!({"provider": "agy", "id": given})).unwrap(),
                json!({"provider": "agy", "id": given}),
                "stored {given}"
            );
        }
        for refused in [
            "gemini-",
            "claude-",
            "Gemini-4-neon-high",
            "Claude-sonnet-5-5-high",
            "claude-sonnet-5-5[1m]",
            "gemini-4_neon",
            "gemini-4[1m]",
            "gemini-4/high",
            "google/gemini-2.5-pro",
            "anthropic/claude-opus-5-5",
            "claude/claude-sonnet-5-5-high",
            "sonnet",
            "xai/grok-4.7",
        ] {
            let setting_error = setting_value("default-model-agy", refused).unwrap_err();
            let setting_msg = setting_error.to_string();
            assert!(
                setting_msg.contains("harness agy")
                    && setting_msg.contains("gemini-*")
                    && setting_msg.contains("claude-*"),
                "setting {refused}: {setting_msg}"
            );
            let fit_error = fit_to_harness("agy", &typed_model(refused)).unwrap_err();
            let fit_msg = fit_error.to_string();
            assert!(
                fit_msg.contains("harness agy")
                    && fit_msg.contains("gemini-*")
                    && fit_msg.contains("claude-*"),
                "fit {refused}: {fit_msg}"
            );
        }
        // `agy/gemini-...` as a typed setting is refused because agy takes a bare model ID.
        assert!(
            setting_value("default-model-agy", "agy/gemini-4-neon-high")
                .unwrap_err()
                .to_string()
                .contains("harness agy")
        );
    }

    #[test]
    fn claude_prefixed_models_keep_their_existing_meaning_for_claude_and_pi() {
        let id = "claude-sonnet-5-5-high";
        assert_eq!(
            fit_to_harness("claude", &typed_model(id)).unwrap(),
            json!({"provider": "claude", "id": id})
        );
        assert_eq!(
            fit_to_harness("claude", &typed_model(&format!("anthropic/{id}"))).unwrap(),
            json!({"provider": "claude", "id": id})
        );
        assert_eq!(setting_value(DEFAULT_MODEL_CLAUDE, id).unwrap(), id);

        assert!(
            fit_to_harness("pi", &typed_model(id))
                .unwrap_err()
                .to_string()
                .contains("PROVIDER/MODEL_ID")
        );
        assert_eq!(
            fit_to_harness("pi", &typed_model(&format!("anthropic/{id}"))).unwrap(),
            json!({"provider": "anthropic", "id": id})
        );
        assert_eq!(
            fit_to_harness("agy", &typed_model(id)).unwrap(),
            json!({"provider": "agy", "id": id})
        );
    }

    #[test]
    fn agy_refusal_for_wrong_provider_names_provider_agy() {
        let error = fit_to_harness(
            "agy",
            &json!({"provider": "google", "id": "gemini-4-neon-high"}),
        )
        .unwrap_err()
        .to_string();
        assert!(
            error.contains("provider agy")
                && error.contains("harness agy")
                && error.contains("gemini-*")
                && error.contains("claude-*"),
            "{error}"
        );
    }
}
