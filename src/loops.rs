//! `adm loops` (ADM-131, ADM-202): what a workspace's agent has scheduled, its
//! goals, loops and pending wakeup, and setting, running, stopping and deleting them.
//!
//! They live in the runner's `adm.schedule` document on the workspace's
//! volume, so only a running workspace can list or change them. Stopping one uses the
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
    /// List what a workspace has scheduled; without a name, what every bot has.
    List {
        /// Workspace name or immutable ID.
        name: Option<String>,
        /// Also show completed and stopped ones.
        #[arg(long)]
        all: bool,
        /// Print JSON, with whole prompts.
        #[arg(long)]
        json: bool,
    },
    /// Give an agent a prompt it gets again and again, or change one it has.
    Set {
        /// Workspace name or immutable ID.
        name: String,
        /// What to do each time; needed for a new loop.
        #[arg(required_unless_present = "id")]
        prompt: Option<String>,
        /// Every day at this time (HH:MM) on the workspace's clock.
        #[arg(long, value_name = "HH:MM", conflicts_with = "every", required_unless_present_any = ["every", "id"])]
        daily: Option<String>,
        /// Every so often: a number with s, m, h or d, such as 6h.
        #[arg(long, value_name = "TIME", value_parser = parse_interval)]
        every: Option<u64>,
        /// Bots only: start each run in an empty chat (`--new-chat=false` ends that).
        #[arg(long, num_args = 0..=1, require_equals = true, default_missing_value = "true")]
        new_chat: Option<bool>,
        /// Change this loop (an ID from adm loops list) instead of making one.
        #[arg(long)]
        id: Option<String>,
    },
    /// Run a loop now; its next run stays as planned.
    Run {
        /// Workspace name or immutable ID.
        name: String,
        /// ID from adm loops list.
        id: String,
    },
    /// Resume a stopped loop, from its next time on.
    Resume {
        /// Workspace name or immutable ID.
        name: String,
        /// ID from adm loops list --all.
        id: String,
    },
    /// Delete a loop for good; stop keeps it, so that it can be resumed.
    Delete {
        /// Workspace name or immutable ID.
        name: String,
        /// ID from adm loops list --all.
        #[arg(long)]
        id: String,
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

    fn when(&self) -> String {
        match self.kind {
            "loop" => when(&self.record),
            WAKEUP => "wakeup".to_owned(),
            _ => "-".to_owned(),
        }
    }

    fn last(&self) -> String {
        self.record["lastAt"]
            .as_i64()
            .map_or_else(|| "-".to_owned(), local_time)
    }

    /// A stopped loop keeps its old time; it won't fire.
    fn next(&self) -> String {
        self.next
            .filter(|_| self.is_active())
            .map_or_else(|| "-".to_owned(), local_time)
    }

    fn json(&self) -> Value {
        let mut row = self.record.clone();
        row["kind"] = json!(self.kind);
        row["id"] = json!(self.id);
        row
    }
}

pub fn run(cli: &Cli, action: &LoopsAction) -> Result<()> {
    match action {
        LoopsAction::List {
            name: Some(name),
            all,
            json,
        } => list(cli, name, *all, *json),
        LoopsAction::List {
            name: None,
            all,
            json,
        } => list_bots(cli, *all, *json),
        LoopsAction::Set {
            name,
            prompt,
            daily,
            every,
            new_chat,
            id,
        } => {
            let mut body = json!({});
            for (key, value) in [
                ("id", json!(id)),
                ("prompt", json!(prompt)),
                ("daily", json!(daily)),
                ("intervalMs", json!(every)),
                ("newChat", json!(new_chat)),
            ] {
                if !value.is_null() {
                    body[key] = value;
                }
            }
            change(
                cli,
                name,
                &body,
                if id.is_some() { "Changed" } else { "Set" },
            )
        }
        LoopsAction::Run { name, id } => change(cli, name, &json!({"id":id,"run":true}), "Running"),
        LoopsAction::Resume { name, id } => {
            change(cli, name, &json!({"id":id,"status":"active"}), "Resumed")
        }
        LoopsAction::Delete { name, id } => delete(cli, name, id),
        LoopsAction::Stop { name, id, .. } => stop(cli, name, id.as_deref()),
    }
}

/// `30m`, `6h`, `1d` in milliseconds; the runner knows the bounds.
pub(crate) fn parse_interval(value: &str) -> std::result::Result<u64, String> {
    value
        .char_indices()
        .last()
        .and_then(|(end, unit)| {
            let seconds = match unit {
                's' => 1,
                'm' => 60,
                'h' => 3600,
                'd' => 86_400,
                _ => return None,
            };
            value[..end]
                .parse::<u64>()
                .ok()?
                .checked_mul(seconds * 1000)
        })
        .ok_or_else(|| format!("{value} is not a number with s, m, h or d, such as 30m or 6h"))
}

fn change(cli: &Cli, name: &str, body: &Value, done: &str) -> Result<()> {
    let workspace = running_workspace(cli, name)?;
    let record = cli.request(
        "POST",
        &format!("/v1/workspaces/{}/loops", workspace.id),
        Some(body),
    )?;
    let next = match record["nextAt"].as_i64() {
        Some(at) if record["status"] == "active" => format!("next run {}", local_time(at)),
        _ => "stopped".to_owned(),
    };
    println!(
        "{done} loop {} ({}), {next}",
        text(&record["id"]),
        when(&record)
    );
    Ok(())
}

fn delete(cli: &Cli, name: &str, id: &str) -> Result<()> {
    let workspace = running_workspace(cli, name)?;
    cli.request(
        "POST",
        &format!("/v1/workspaces/{}/loops/delete", workspace.id),
        Some(&json!({"id":id})),
    )?;
    println!("Deleted loop {id}");
    Ok(())
}

/// `daily 07:00, new chat`, `every 6h`.
fn when(record: &Value) -> String {
    let mut when = match (&record["daily"], record["intervalMs"].as_u64()) {
        (Value::String(time), _) => format!("daily {time}"),
        (_, Some(ms)) => [("d", 86_400_000), ("h", 3_600_000), ("m", 60_000)]
            .into_iter()
            .find(|(_, unit)| ms.is_multiple_of(*unit))
            .map_or_else(
                || format!("every {}s", ms as f64 / 1000.0),
                |(name, unit)| format!("every {}{name}", ms / unit),
            ),
        // The bot asked for a new chat (ADM-211).
        _ if record["once"] == true => "once".to_owned(),
        _ => return "-".to_owned(),
    };
    if record["newChat"] == true {
        when.push_str(", new chat");
    }
    when
}

/// What an item waits for, or why its last run failed, below its row.
fn print_trouble(item: &Item) {
    for (key, label) in [("waitingFor", "waits for"), ("error", "error")] {
        if let Some(text) = item.record[key].as_str() {
            println!("        {label}: {}", one_line(text, usize::MAX));
        }
    }
}

/// Every bot's loops and wakeup, with each one's last and next run.
fn list_bots(cli: &Cli, all: bool, as_json: bool) -> Result<()> {
    let bots: Vec<Workspace> = cli
        .workspaces(false)?
        .into_iter()
        .filter(|workspace| workspace.role == "bot")
        .collect();
    let mut rows = Vec::new();
    let mut json_rows = Vec::new();
    let mut stopped = 0;
    for bot in &bots {
        // One bot that can't be asked doesn't hide the others.
        let items = match running_workspace(cli, &bot.id).and_then(|bot| read_schedule(cli, &bot)) {
            Ok(items) => items,
            Err(error) => {
                let running = matches!(bot.phase.as_str(), "ready" | "stopping");
                let status = if running {
                    format!("unavailable: {}", one_line(&format!("{error:#}"), 120))
                } else {
                    bot.phase.clone()
                };
                json_rows.push(json!({"bot":bot.name,"id":bot.id,"status":status}));
                rows.push((bot.name.as_str(), None, status));
                continue;
            }
        };
        let loops: Vec<Item> = items
            .into_iter()
            .filter(|item| item.kind != "goal")
            .filter(|item| {
                let shown = all || item.is_active();
                stopped += usize::from(!shown);
                shown
            })
            .collect();
        json_rows.push(json!({
            "bot":bot.name,
            "id":bot.id,
            "status":bot.phase,
            "loops":loops.iter().map(Item::json).collect::<Vec<_>>(),
        }));
        if loops.is_empty() {
            rows.push((bot.name.as_str(), None, "nothing scheduled".to_owned()));
        }
        for item in loops {
            let status = item.status.clone();
            rows.push((bot.name.as_str(), Some(item), status));
        }
    }
    if as_json {
        println!("{}", serde_json::to_string_pretty(&json_rows)?);
        return Ok(());
    }
    if rows.is_empty() {
        println!("There are no bots");
        return Ok(());
    }
    let bot_width = bots.iter().map(|bot| bot.name.len()).max().unwrap_or(3);
    let head = |bot: &str, when: &str, last: &str, next: &str, status: &str| {
        format!("{bot:<bot_width$}  {when:<21}  {last:<20}  {next:<20}  {status:<9}  ")
    };
    let heading = head("BOT", "WHEN", "LAST", "NEXT", "STATUS");
    let room = table_width()
        .saturating_sub(heading.len())
        .max(SHORTEST_PROMPT);
    println!("{heading}PROMPT");
    for (bot, item, status) in &rows {
        let Some(item) = item else {
            println!("{}", head(bot, "-", "-", "-", status).trim_end());
            continue;
        };
        println!(
            "{}{}",
            head(bot, &item.when(), &item.last(), &item.next(), status),
            one_line(&item.prompt, room)
        );
        print_trouble(item);
    }
    print_stopped(stopped);
    Ok(())
}

fn print_stopped(count: usize) {
    if count > 0 {
        println!("{count} stopped; --all shows them, and adm loops resume starts a loop again");
    }
}

fn running_workspace(cli: &Cli, name: &str) -> Result<Workspace> {
    let workspace = cli.active_workspace(name)?;
    crate::require_agent(&workspace)?;
    ensure!(
        !crate::is_agy(&workspace),
        "{} runs agy, which has no goals, loops or wakeups",
        workspace.name
    );
    // A stopping workspace still has its Pod.
    ensure!(
        matches!(workspace.phase.as_str(), "ready" | "stopping"),
        "{} is {}. Its goals, loops and wakeup are kept on its volume, so they can only be listed or changed while it is running",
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
        // A Claude Code coding agent has neither, a Claude bot no goals.
        for record in records.as_array().into_iter().flatten() {
            items.push(Item {
                kind,
                id: text(&record["id"]),
                status: match (kind, record["status"].as_str()) {
                    ("loop", Some("cancelled")) => "stopped".to_owned(),
                    _ => text(&record["status"]),
                },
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
    let mut items = read_schedule(cli, &workspace)?;
    let stopped = items.iter().filter(|item| item.status == "stopped").count();
    items.retain(|item| all || item.is_active());
    if as_json {
        let rows: Vec<Value> = items.iter().map(Item::json).collect();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    if items.is_empty() {
        println!(
            "{} has no {}goals, loops or wakeup",
            workspace.name,
            if all { "" } else { "active " }
        );
        print_stopped(if all { 0 } else { stopped });
        return Ok(());
    }
    let id_width = items.iter().map(|item| item.id.len()).max().unwrap_or(2);
    let head = |kind: &str, id: &str, status: &str, when: &str, next: &str| {
        format!("{kind:<6}  {id:<id_width$}  {status:<9}  {when:<21}  {next:<20}  ")
    };
    let heading = head("KIND", "ID", "STATUS", "WHEN", "NEXT");
    let room = table_width()
        .saturating_sub(heading.len())
        .max(SHORTEST_PROMPT);
    println!("{heading}PROMPT");
    for item in &items {
        println!(
            "{}{}",
            head(
                item.kind,
                &item.id,
                &item.status,
                &item.when(),
                &item.next()
            ),
            one_line(&item.prompt, room)
        );
        if item.kind == WAKEUP {
            println!(
                "        reason: {}",
                one_line(&text(&item.record["reason"]), room)
            );
            println!("        target: {}", text(&item.record["target"]));
        }
        print_trouble(item);
    }
    print_stopped(if all { 0 } else { stopped });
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
