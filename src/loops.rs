//! `adm loops` (ADM-131): what a workspace's agent has scheduled for itself,
//! its goals, loops and pending wakeup, and stopping them.
//!
//! They live in the runner's `adm.schedule` document on the workspace's
//! volume, so only a running workspace can list them. Stopping one uses the
//! routes a bot already uses: a goal or loop becomes `cancelled`, the wakeup
//! is cleared.

use crate::{Cli, workspaces::Workspace};
use anyhow::{Result, bail, ensure};
use clap::Subcommand;
use serde_json::{Value, json};
use std::io::IsTerminal;

/// The wakeup's ID in `adm loops`: a workspace has at most one.
const WAKEUP: &str = "wakeup";
/// Table width when stdout is not a terminal.
const PIPED_WIDTH: usize = 160;
/// Room PROMPT always gets, however narrow the terminal.
const SHORTEST_PROMPT: usize = 20;

#[derive(Subcommand, Debug)]
pub enum LoopsAction {
    /// List a workspace's goals, loops and pending wakeup.
    List {
        /// Workspace name or immutable ID.
        name: String,
        /// Also show completed and cancelled ones.
        #[arg(long)]
        all: bool,
        /// Print JSON, with whole prompts.
        #[arg(long)]
        json: bool,
    },
    /// Stop one goal, loop or the pending wakeup, or all of them.
    Stop {
        /// Workspace name or immutable ID.
        name: String,
        /// ID from adm loops list; `wakeup` for the pending wakeup.
        #[arg(required_unless_present = "all", conflicts_with = "all")]
        id: Option<String>,
        /// Stop every active goal and loop, and the wakeup.
        #[arg(long)]
        all: bool,
    },
}

struct Item {
    kind: &'static str,
    id: String,
    status: String,
    /// When it next fires, in Unix milliseconds; goals never do.
    next: Option<i64>,
    prompt: String,
    record: Value,
}

impl Item {
    fn is_active(&self) -> bool {
        self.kind == WAKEUP || self.status == "active"
    }
}

pub fn run(cli: &Cli, action: &LoopsAction) -> Result<()> {
    match action {
        LoopsAction::List { name, all, json } => list(cli, name, *all, *json),
        LoopsAction::Stop { name, id, .. } => stop(cli, name, id.as_deref()),
    }
}

fn running_workspace(cli: &Cli, name: &str) -> Result<Workspace> {
    let workspace = cli.active_workspace(name)?;
    crate::require_agent(&workspace)?;
    // A stopping workspace still has its Pod.
    ensure!(
        matches!(workspace.phase.as_str(), "ready" | "stopping"),
        "{} is {}. Its goals, loops and wakeup are kept on its volume, so they can only be listed or stopped while it is running",
        workspace.name,
        workspace.phase
    );
    Ok(workspace)
}

/// Goals and loops in the order they were made, then the wakeup.
fn read_schedule(cli: &Cli, workspace: &Workspace) -> Result<Vec<Item>> {
    let status = cli.request("GET", &format!("/v1/workspaces/{}", workspace.id), None)?;
    let mut items = Vec::new();
    for (kind, records, prompt) in [
        ("goal", &status["goals"], "description"),
        ("loop", &status["loops"], "prompt"),
    ] {
        // A Claude Code agent has neither.
        for record in records.as_array().into_iter().flatten() {
            items.push(Item {
                kind,
                id: text(&record["id"]),
                status: text(&record["status"]),
                next: record["nextAt"].as_i64(),
                prompt: text(&record[prompt]),
                record: record.clone(),
            });
        }
    }
    let wakeup = &status["wakeup"];
    if wakeup.is_object() {
        let pending = wakeup["status"] == "pending";
        items.push(Item {
            kind: WAKEUP,
            id: WAKEUP.to_owned(),
            status: text(&wakeup["status"]),
            next: wakeup["at"].as_i64().filter(|_| pending),
            prompt: text(&wakeup["prompt"]),
            record: wakeup.clone(),
        });
    }
    Ok(items)
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn list(cli: &Cli, name: &str, all: bool, as_json: bool) -> Result<()> {
    let workspace = running_workspace(cli, name)?;
    let items: Vec<Item> = read_schedule(cli, &workspace)?
        .into_iter()
        .filter(|item| all || item.is_active())
        .collect();
    if as_json {
        let rows: Vec<Value> = items
            .into_iter()
            .map(|item| {
                let mut row = item.record;
                row["kind"] = json!(item.kind);
                row["id"] = json!(item.id);
                row
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    if items.is_empty() {
        println!(
            "{} has no {}goals, loops or wakeup",
            workspace.name,
            if all { "" } else { "active " }
        );
        return Ok(());
    }
    let id_width = items.iter().map(|item| item.id.len()).max().unwrap_or(2);
    let head = |kind: &str, id: &str, status: &str, next: &str| {
        format!("{kind:<6}  {id:<id_width$}  {status:<9}  {next:<20}  ")
    };
    let heading = head("KIND", "ID", "STATUS", "NEXT");
    let room = table_width()
        .saturating_sub(heading.len())
        .max(SHORTEST_PROMPT);
    println!("{heading}PROMPT");
    for item in &items {
        // A loop that was cancelled keeps its old time; it won't fire.
        let next = item
            .next
            .filter(|_| item.is_active())
            .map_or_else(|| "-".to_owned(), local_time);
        println!(
            "{}{}",
            head(item.kind, &item.id, &item.status, &next),
            one_line(&item.prompt, room)
        );
        if item.kind == WAKEUP {
            println!(
                "        reason: {}",
                one_line(&text(&item.record["reason"]), room)
            );
            println!("        target: {}", text(&item.record["target"]));
        }
        if let Some(waiting) = item.record["waitingFor"].as_str() {
            println!("        waits for: {waiting}");
        }
        if let Some(error) = item.record["error"].as_str() {
            println!("        error: {}", one_line(error, usize::MAX));
        }
    }
    Ok(())
}

fn stop(cli: &Cli, name: &str, id: Option<&str>) -> Result<()> {
    let workspace = running_workspace(cli, name)?;
    let mut active: Vec<Item> = read_schedule(cli, &workspace)?
        .into_iter()
        .filter(Item::is_active)
        .collect();
    if let Some(id) = id {
        if !active.iter().any(|item| item.id == id) {
            let known: Vec<String> = active
                .iter()
                .map(|item| match item.kind {
                    WAKEUP => WAKEUP.to_owned(),
                    kind => format!("{kind} {}", item.id),
                })
                .collect();
            bail!(
                "{} has no active goal, loop or wakeup {id}; {}",
                workspace.name,
                if known.is_empty() {
                    "it has none at all".to_owned()
                } else {
                    format!("it has: {}", known.join(", "))
                }
            );
        }
        active.retain(|item| item.id == id);
    }
    if active.is_empty() {
        println!("{} has nothing to stop", workspace.name);
    }
    for item in active {
        let (route, body) = match item.kind {
            WAKEUP => (WAKEUP, json!({"stop":true})),
            "goal" => ("goals", json!({"id":item.id,"status":"cancelled"})),
            _ => ("loops", json!({"id":item.id,"status":"cancelled"})),
        };
        cli.request(
            "POST",
            &format!("/v1/workspaces/{}/{route}", workspace.id),
            Some(&body),
        )?;
        match item.kind {
            WAKEUP => println!("Stopped the wakeup"),
            kind => println!("Stopped {kind} {}", item.id),
        }
    }
    Ok(())
}

/// Text on one line without control characters, cut to `width` characters.
fn one_line(prompt: &str, width: usize) -> String {
    let words: Vec<&str> = prompt
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|word| !word.is_empty())
        .collect();
    let line = words.join(" ");
    if line.chars().count() <= width {
        return line;
    }
    let cut: String = line.chars().take(width - 1).collect();
    format!("{}…", cut.trim_end())
}

fn table_width() -> usize {
    if !std::io::stdout().is_terminal() {
        return PIPED_WIDTH;
    }
    let mut size: libc::winsize = unsafe { std::mem::zeroed() };
    let read = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut size) };
    if read == 0 && size.ws_col > 0 {
        size.ws_col.into()
    } else {
        PIPED_WIDTH
    }
}

/// `2026-12-22 14:05 EST`, in this machine's timezone.
fn local_time(unix_ms: i64) -> String {
    let seconds: libc::time_t = unix_ms.div_euclid(1000) as libc::time_t;
    let mut buffer = [0u8; 64];
    let written = unsafe {
        let mut parts: libc::tm = std::mem::zeroed();
        // localtime_r need not read TZ by itself.
        tzset();
        libc::localtime_r(&seconds, &mut parts);
        libc::strftime(
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            c"%Y-%m-%d %H:%M %Z".as_ptr(),
            &parts,
        )
    };
    String::from_utf8_lossy(&buffer[..written]).into_owned()
}

unsafe extern "C" {
    fn tzset();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_is_shown_on_one_line_cut_to_the_room_it_has() {
        assert_eq!(one_line("check\n  the CI", 20), "check the CI");
        assert_eq!(one_line("check the agent's CI", 11), "check the…");
        assert_eq!(one_line("héllo", 5), "héllo");
    }
}
