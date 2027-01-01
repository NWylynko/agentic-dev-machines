//! A bot created with `adm create --no-control` (ADM-378), for one that reads
//! what strangers write. It is taken to be misled entirely: it has a shell and
//! its Pod's own identity, so what counts is what the lifecycle refuses, not
//! which tools it shows.
//!
//! The right is `no_control` on the workspace's own record, which only an
//! operator's create sets and nothing changes. Every request from a Pod learns
//! its caller from `authorize_runtime_caller` or `authorize_runtime`, and both
//! call `refuse` here. A route is closed to such a bot unless it is declared
//! `pod_without_control`, so a new one is closed until someone opens it.

use crate::{
    lifecycle_http::{Call, Refusal},
    workspaces::Workspace,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

/// Only a bot has control to go without.
pub(crate) fn require_bot(role: &str, no_control: bool) -> Result<()> {
    ensure!(
        role == "bot" || !no_control,
        "--no-control is only for bots: pass --role bot"
    );
    Ok(())
}

fn refusal(caller: &Workspace) -> anyhow::Error {
    Refusal::new(403, "BOT_WITHOUT_CONTROL")
        .because(format!(
            "bot {} was created without control over coding agents and other bots (adm create --no-control)",
            caller.name
        ))
        .into()
}

/// Whether `caller`'s Pod may use the route it called.
pub(crate) fn refuse(call: &Call, caller: &Workspace) -> Result<()> {
    if caller.no_control && !call.open_without_control() {
        return Err(refusal(caller));
    }
    Ok(())
}

/// `runtime/authorize` is open, for its own runner's requests only.
pub(crate) fn refuse_other(caller: &Workspace, target: &Workspace) -> Result<()> {
    if caller.no_control && caller.id != target.id {
        return Err(refusal(caller));
    }
    Ok(())
}

/// Of the installation's model logins, it gets those of the harness it runs.
pub(crate) fn refuse_other_login(caller: &Workspace, provider: &str) -> Result<()> {
    if !caller.no_control {
        return Ok(());
    }
    let allowed = match caller.harness.as_deref() {
        Some(crate::claude_agents::CLAUDE_HARNESS) => {
            provider == crate::claude_agents::CLAUDE_HARNESS
        }
        Some(crate::claude_agents::AGY_HARNESS) => provider == crate::claude_agents::AGY_HARNESS,
        _ => !matches!(
            provider,
            crate::claude_agents::CLAUDE_HARNESS | crate::claude_agents::AGY_HARNESS
        ),
    };
    if !allowed {
        return Err(Refusal::new(403, "BOT_WITHOUT_CONTROL")
            .because(format!(
                "bot {} was created without control, so it gets only the logins of its own harness",
                caller.name
            ))
            .into());
    }
    Ok(())
}

/// What the sender of a message learns. The receiver's runner answers from its
/// own Pod, so none of its words may reach a bot that has control.
pub(crate) fn answer_for_the_sender(
    receiver: &Workspace,
    status: u16,
    reply: &Value,
) -> Result<(u16, Value)> {
    if !(200..300).contains(&status) {
        return Err(Refusal::new(409, "BOT_MESSAGE_REFUSED")
            .because(format!(
                "bot {} did not take the message now; it may be waiting for its user. Try again later",
                receiver.name
            ))
            .into());
    }
    let waiting = reply["status"] == "waiting";
    let mut answer = json!({
        "status": if waiting { "waiting" } else { "delivered" },
        "canAnswer": false,
    });
    if reply["queued"] == true {
        answer["queued"] = true.into();
    }
    Ok((202, answer))
}
