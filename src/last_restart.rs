//! When the agent's container last restarted, and why (ADM-314). All of it
//! comes from the Pod that a list reads anyway: no log, no further request.

use serde_json::{Value, json};

/// 128 + SIGABRT. Node ends like this when it reaches its own heap limit, and
/// Tini passes it on. Any other abort looks the same in a Pod.
const ABORTED: i64 = 134;
/// 128 + SIGKILL.
const KILLED: i64 = 137;

/// The last restart of the agent's container in this Pod. None when it never
/// ended here; a replaced Pod starts without a past.
pub fn of_pod(pod: &Value) -> Option<Value> {
    let container = pod["status"]["containerStatuses"]
        .as_array()?
        .iter()
        .find(|container| container["name"] == "dev" || container["name"] == "bot")?;
    let ended = &container["lastState"]["terminated"];
    if ended.is_null() {
        return None;
    }
    Some(json!({
        "endedAt": ended["finishedAt"],
        // Null while the container isn't running again.
        "startedAt": container["state"]["running"]["startedAt"],
        "reason": reason(ended["reason"].as_str(), ended["exitCode"].as_i64()),
        "exitCode": ended["exitCode"],
        "restarts": container["restartCount"],
    }))
}

/// Never the container's own message, which can hold what it printed.
fn reason(reason: Option<&str>, exit_code: Option<i64>) -> String {
    let code = exit_code.map_or("exit code unknown".to_owned(), |code| {
        format!("exit code {code}")
    });
    match (reason, exit_code) {
        (Some("OOMKilled"), Some(KILLED)) => "out of memory".to_owned(),
        // Kubernetes also says it when only a process inside was killed, and
        // the container then ended another way.
        (Some("OOMKilled"), _) => format!("probably out of memory: {code}"),
        (Some("Error"), Some(ABORTED)) => {
            format!("probably out of memory: {code}, as when Node reaches its own memory limit")
        }
        (Some("Error"), Some(KILLED)) => format!("killed: {code}"),
        (Some("Error" | "Completed") | None, _) => code,
        (Some(other), _) => format!("{code} ({other})"),
    }
}

/// The line in `adm status`.
pub fn status_line(workspace: &Value) -> Option<String> {
    let restart = &workspace["runtime_status"]["lastRestart"];
    let reason = restart["reason"].as_str()?;
    let time = |key: &str| {
        let at = crate::pod_wait::unix_seconds(restart[key].as_str()?)?;
        Some(crate::created_text(at, crate::now_millis() / 1000))
    };
    let unknown = || "at an unknown time".to_owned();
    let when = if restart["startedAt"].is_string() {
        format!("Restarted: {}", time("startedAt").unwrap_or_else(unknown))
    } else {
        format!(
            "Not running: ended {}",
            time("endedAt").unwrap_or_else(unknown)
        )
    };
    let count = match restart["restarts"].as_u64() {
        Some(restarts) if restarts > 1 => format!(" ({restarts} restarts of this Pod)"),
        _ => String::new(),
    };
    Some(format!("{when}: {reason}{count}"))
}
