//! A prompt that started an agent and was then refused by it (ADM-322).
//!
//! It is kept on the workspace, apart from `last_error`, until the agent takes
//! a later prompt. The start itself still fails, for whoever sent the prompt.
//!
//! Prompts to a running agent go straight to its runner. `runtime/authorize`,
//! asked before each, names the refusal on record, if any, and only then does
//! the runner report the prompt once it is taken
//! (`packages/runner/src/main.ts`). The report names that refusal, so one that
//! arrives late never clears a newer one.

use crate::lifecycle::authorize_runtime;
use crate::lifecycle_http::{Answer, Api, Call, pod};
use crate::workspaces::{WorkspaceStore, ensure_store_fence};
use anyhow::Result;
use axum::{Router, http::Method};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RefusedPrompt {
    /// Its `seq` in `waiting_prompts`, which is never used again.
    pub id: i64,
    pub reason: String,
}

/// A start whose agent is up, but refused the prompt it brought.
#[derive(Debug)]
pub struct StartedButRefused(pub String);

impl std::fmt::Display for StartedButRefused {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for StartedButRefused {}

/// Unknown fields are ignored: a Pod keeps its runner until it is updated.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptTaken {
    /// The runner's Pod UID.
    holder: String,
    fencing_token: u64,
    /// The refusal `runtime/authorize` named before this prompt.
    refused_prompt: i64,
}

#[derive(Serialize)]
struct Cleared {
    /// False when that refusal is not on record any more.
    cleared: bool,
}

fn prompt_taken(call: &Call) -> Answer<Cleared> {
    call.cli().check_lifecycle_fence()?;
    let report: PromptTaken = call.body()?;
    authorize_runtime(call.cli(), call.id(), &report.holder, call.authorization())?;
    let mut store = call.cli().store()?;
    store.check_runtime_lease(call.id(), &report.holder, report.fencing_token)?;
    let cleared = store.clear_refused_prompt(call.id(), report.refused_prompt)?;
    Ok((200, Cleared { cleared }))
}

impl WorkspaceStore {
    fn clear_refused_prompt(&self, workspace_id: &str, refusal: i64) -> Result<bool> {
        ensure_store_fence(&self.connection, self.fencing_token)?;
        let changed = self.connection.execute(
            "UPDATE workspaces SET spec=json_remove(spec,'$.refused_prompt'),fencing_token=?3 WHERE id=?1 AND json_extract(spec,'$.refused_prompt.id')=?2 AND fencing_token<=?3",
            params![workspace_id, refusal, self.fencing_token as i64],
        )?;
        Ok(changed == 1)
    }
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route(
        "/v1/workspaces/{id}/runtime/prompt-taken",
        pod(&Method::POST, prompt_taken),
    )
}

/// The line under `adm list` and `adm status`.
pub fn summary_line(workspace: &Value) -> Option<String> {
    let reason = workspace["refused_prompt"]["reason"].as_str()?;
    Some(format!(
        "The last prompt to {} was not taken: {}; send it again",
        workspace["name"].as_str().unwrap_or("unknown"),
        reason.trim_end_matches('.')
    ))
}
