//! How much of the Claude limits is used, and when they reset (ADM-320):
//! `adm usage`.
//!
//! Claude Code gives its status line both windows after each answer.
//! `image/adm-claude-status-line` keeps them in the workspace, and the runner
//! reports them in `runtime-status`. Nothing is stored here: the installation
//! has one Claude login, so the newest reading of all running agents counts.
//! A workspace can report wrong numbers, so nothing in ADM may act on them.

use crate::Cli;
use crate::external_mcp::utc;
use crate::workspace_power::describe_duration;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const FIVE_HOURS: u64 = 5 * 3600;
const SEVEN_DAYS: u64 = 7 * 86_400;
/// How far a reset may lie outside its window: clocks differ.
const LEEWAY: u64 = 3600;
/// From here on, a person is told that newer use isn't in the numbers.
const OLD: u64 = 600;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    used_percentage: f64,
    /// Unix seconds.
    resets_at: u64,
}

/// What a runner sends, and what the lifecycle passes on of it.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Reading {
    /// Since Claude's last answer, which brought the numbers.
    age_seconds: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    five_hour: Option<Window>,
    #[serde(skip_serializing_if = "Option::is_none")]
    seven_day: Option<Window>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// A runner's numbers, or none if they can't be true. Fields it doesn't know
/// are left out.
pub(crate) fn checked(report: &Value) -> Option<Value> {
    let reading = Reading::deserialize(report).ok()?;
    let read_at = now().checked_sub(reading.age_seconds)?;
    let possible = |window: &Option<Window>, length: u64| {
        window.as_ref().is_none_or(|window| {
            (0.0..=100.0).contains(&window.used_percentage)
                && (read_at.saturating_sub(LEEWAY)..=read_at + length + LEEWAY)
                    .contains(&window.resets_at)
        })
    };
    let given = reading.five_hour.is_some() || reading.seven_day.is_some();
    (given && possible(&reading.five_hour, FIVE_HOURS) && possible(&reading.seven_day, SEVEN_DAYS))
        .then(|| json!(reading))
}

/// One limit as shown: its numbers, or why they aren't known.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Limit {
    used_percentage: Option<f64>,
    resets_at: Option<u64>,
    resets_in_seconds: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unknown: Option<&'static str>,
}

fn limit(reading: Option<&Reading>, window: Option<&Window>, now: u64) -> Limit {
    let unknown = match (reading, window) {
        (_, Some(window)) if window.resets_at > now => {
            return Limit {
                used_percentage: Some(window.used_percentage),
                resets_at: Some(window.resets_at),
                resets_in_seconds: Some(window.resets_at - now),
                unknown: None,
            };
        }
        (_, Some(_)) => "it has reset since",
        (Some(_), None) => "Claude Code didn't give it",
        (None, None) => "no numbers yet",
    };
    Limit {
        used_percentage: None,
        resets_at: None,
        resets_in_seconds: None,
        unknown: Some(unknown),
    }
}

fn describe(limit: &Limit) -> String {
    match (limit.used_percentage, limit.resets_at) {
        (Some(used), Some(at)) => format!(
            "{} % used, resets in {} ({})",
            (used * 10.0).round() / 10.0,
            describe_duration(limit.resets_in_seconds.unwrap_or_default()),
            utc(at)
        ),
        _ => format!("unknown, {}", limit.unknown.unwrap_or_default()),
    }
}

pub fn run(cli: &Cli, as_json: bool) -> Result<()> {
    let newest = cli
        .workspaces(false)?
        .into_iter()
        .filter_map(|workspace| {
            let usage = workspace.runtime_status?.get("claudeUsage")?.clone();
            Some((workspace.name, Reading::deserialize(usage).ok()?))
        })
        .min_by_key(|(_, reading)| reading.age_seconds);
    let now = now();
    let reading = newest.as_ref().map(|(_, reading)| reading);
    let five_hour = limit(reading, reading.and_then(|r| r.five_hour.as_ref()), now);
    let seven_day = limit(reading, reading.and_then(|r| r.seven_day.as_ref()), now);
    if as_json {
        return crate::print_json(&json!({
            "ageSeconds": reading.map(|reading| reading.age_seconds),
            "workspace": newest.as_ref().map(|(name, _)| name),
            "fiveHour": five_hour,
            "sevenDay": seven_day,
        }));
    }
    let Some((name, reading)) = &newest else {
        println!(
            "No numbers yet: no running Claude Code agent or bot has reported any. They come with Claude's first answer; an agent from an older release reports none until adm update-workspace NAME."
        );
        return Ok(());
    };
    println!("5-hour limit: {}", describe(&five_hour));
    println!("7-day limit:  {}", describe(&seven_day));
    let old = if reading.age_seconds >= OLD {
        " What was used since then isn't in them."
    } else {
        ""
    };
    println!(
        "Read {} ago, by Claude in {name}.{old}",
        describe_duration(reading.age_seconds)
    );
    Ok(())
}
