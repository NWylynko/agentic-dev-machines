//! What `adm list` prints (ADM-265): coding agents, bots and workspaces with
//! no agent in tables of their own. The full record is in `adm status` and
//! `adm list --json`.
use crate::{agent_queue, claude_agents, longhorn_storage, workspace_power, workspaces};
use serde_json::Value;
use std::io::IsTerminal;

const NOTHING: &str = "—";

#[derive(Clone, Copy, PartialEq)]
enum Table {
    CodingAgents,
    Bots,
    Workspaces,
}

struct Cell {
    text: String,
    /// Opened by a click on the text, in a terminal that knows links.
    link: Option<String>,
}

impl From<String> for Cell {
    fn from(text: String) -> Self {
        Self { text, link: None }
    }
}

impl Cell {
    /// Padded to `width` columns; the link's address takes none.
    fn padded(&self, width: usize, links: bool) -> String {
        let padding = " ".repeat(width.saturating_sub(self.text.chars().count()));
        match &self.link {
            Some(link) if links => {
                format!("\x1b]8;;{link}\x1b\\{}\x1b]8;;\x1b\\{padding}", self.text)
            }
            _ => format!("{}{padding}", self.text),
        }
    }
}

impl Table {
    fn of(workspace: &Value) -> Self {
        if workspace["role"] == "bot" {
            Self::Bots
        } else if workspace["harness"] == claude_agents::NO_AGENT_HARNESS {
            Self::Workspaces
        } else {
            Self::CodingAgents
        }
    }

    fn headers(self) -> Vec<&'static str> {
        match self {
            Self::CodingAgents => vec![
                "CODING AGENTS",
                "TICKET",
                "ACTIVITY",
                "AGE",
                "CPU",
                "RAM",
                "DISK",
                "VERSION",
                "NODE",
                "MANAGER",
            ],
            Self::Bots => vec!["BOTS", "ACTIVITY", "CPU", "RAM", "DISK", "VERSION", "NODE"],
            Self::Workspaces => vec![
                "WORKSPACES",
                "ACTIVITY",
                "CPU",
                "RAM",
                "DISK",
                "VERSION",
                "NODE",
            ],
        }
    }

    fn row(self, workspace: &Value, now: u64) -> Vec<Cell> {
        let runtime = &workspace["runtime_status"];
        let text = |value: &Value| value.as_str().unwrap_or(NOTHING).to_owned();
        let measured = |value: Option<String>| value.unwrap_or_else(|| NOTHING.to_owned());
        let mut row: Vec<Cell> = vec![text(&workspace["name"]).into()];
        if self == Self::CodingAgents {
            row.push(Cell {
                text: text(&workspace["ticket"]),
                link: workspace["ticket_url"].as_str().map(str::to_owned),
            });
        }
        row.push(activity(workspace).into());
        if self == Self::CodingAgents {
            let age = workspace["created_at"]
                .as_u64()
                .map(|created| workspace_power::describe_roughly(now.saturating_sub(created)));
            row.push(measured(age).into());
        }
        row.extend(
            [
                measured(runtime["cpuCores"].as_f64().map(|cpu| format!("{cpu:.1}"))),
                measured(runtime["memoryBytes"].as_u64().map(longhorn_storage::gib)),
                measured(runtime["diskBytes"].as_u64().map(longhorn_storage::gib)),
                version(workspace),
                runtime["nodeName"]
                    .as_str()
                    .filter(|node| !node.is_empty())
                    .unwrap_or(NOTHING)
                    .to_owned(),
            ]
            .map(Cell::from),
        );
        if self == Self::CodingAgents {
            row.push(crate::manager_text(workspace).into());
        }
        row
    }
}

/// What the agent does, or first what is wrong with its workspace; the lines
/// under the tables say why.
fn activity(workspace: &Value) -> String {
    let phase = workspace["phase"].as_str().unwrap_or("unknown");
    let runtime = &workspace["runtime_status"];
    let activity = &workspace["activity"];
    if phase == agent_queue::QUEUED {
        return agent_queue::describe_place(activity);
    }
    if let Some(idle) =
        workspace_power::describe_idle_as(workspace, activity, workspace_power::describe_roughly)
            .filter(|_| {
                phase == "ready" && runtime["ready"] == true || phase == workspace_power::STOPPED
            })
    {
        return idle;
    }
    if phase != "ready" {
        return phase.to_owned();
    }
    if runtime["ready"] != true {
        // No Pod was read at all, as when the cluster's API doesn't answer.
        let unread = runtime["podPhase"].as_str().is_none();
        return if unread { "unavailable" } else { "not ready" }.to_owned();
    }
    match activity["status"].as_str() {
        Some("none") => "ready".to_owned(),
        Some(status) => status.to_owned(),
        None => "unavailable".to_owned(),
    }
}

/// `latest`, `2 behind`, `100+ behind` or `beta`; the release itself when it
/// can't be compared with the published ones, or `installed` when that is what
/// this ADM installation runs.
fn version(workspace: &Value) -> String {
    let version = &workspace["runtime_status"]["version"];
    if version["beta"] == true {
        return "beta".to_owned();
    }
    match version["behind"].as_u64() {
        Some(0) => "latest".to_owned(),
        Some(behind) if version["orMore"] == true => format!("{behind}+ behind"),
        Some(behind) => format!("{behind} behind"),
        None if version["installed"] == true => "installed".to_owned(),
        None => workspace["workspace_image"]
            .as_str()
            .and_then(crate::workspace_release)
            .unwrap_or(NOTHING)
            .to_owned(),
    }
}

/// Agents at work first, then the queue in its order, then what is stopped
/// and what is gone. Otherwise as they were created.
fn order(workspace: &Value) -> (u8, u64) {
    match workspace["phase"].as_str() {
        Some(agent_queue::QUEUED) => {
            let activity = &workspace["activity"];
            // Admitted ones are starting: they have left the line.
            let place = if activity["admitted"] == true {
                0
            } else {
                activity["place"].as_u64().unwrap_or(u64::MAX)
            };
            (1, place)
        }
        Some(workspace_power::STOPPED) => (2, 0),
        Some("deleted") => (3, 0),
        _ => (0, 0),
    }
}

fn render(items: &[Value], now: u64, links: bool) -> String {
    let mut sorted: Vec<&Value> = items.iter().collect();
    sorted.sort_by_key(|workspace| order(workspace));
    let mut tables = Vec::new();
    for table in [Table::CodingAgents, Table::Bots, Table::Workspaces] {
        let rows: Vec<Vec<Cell>> = sorted
            .iter()
            .filter(|workspace| Table::of(workspace) == table)
            .map(|workspace| table.row(workspace, now))
            .collect();
        if rows.is_empty() {
            continue;
        }
        let headers = table.headers().into_iter();
        let header = headers.map(|name| Cell::from(name.to_owned())).collect();
        let rows: Vec<Vec<Cell>> = std::iter::once(header).chain(rows).collect();
        let widths: Vec<usize> = (0..rows[0].len())
            .map(|column| {
                let cells = rows.iter().map(|row| row[column].text.chars().count());
                cells.max().unwrap_or(0)
            })
            .collect();
        let lines = rows.iter().map(|row| {
            let cells: Vec<String> = row
                .iter()
                .zip(&widths)
                .map(|(cell, width)| cell.padded(*width, links))
                .collect();
            format!("{}\n", cells.join("  ").trim_end())
        });
        tables.push(lines.collect::<String>());
    }
    tables.join("\n")
}

/// What the dashes and releases in the tables come from, once for all rows.
fn notes(items: &[Value]) -> Vec<String> {
    let first = |find: fn(&Value) -> &Value| {
        items
            .iter()
            .find_map(|workspace| find(&workspace["runtime_status"]).as_str())
    };
    let mut notes = Vec::new();
    if let Some(error) = first(|runtime| &runtime["usageError"]) {
        notes.push(format!("CPU and RAM are unavailable: {error}"));
    }
    if let Some(error) = first(|runtime| &runtime["version"]["error"]) {
        notes.push(format!(
            "VERSION can't say how far behind the newest release a workspace is; `installed` is the release this ADM installation runs: {error}"
        ));
    }
    notes
}

pub fn print(items: &[Value]) {
    if items.is_empty() {
        println!("No workspaces");
        return;
    }
    let links = std::io::stdout().is_terminal()
        && std::env::var("TERM").is_ok_and(|terminal| terminal != "dumb");
    print!("{}", render(items, workspaces::now(), links));
    let notes = notes(items);
    if !notes.is_empty() {
        println!();
    }
    for note in notes {
        println!("{}", note.trim_end());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: u64 = 1_000_000;

    /// A ready workspace, with `changes` merged over it.
    fn workspace(name: &str, changes: Value) -> Value {
        fn merge(into: &mut Value, from: Value) {
            match (into.as_object_mut(), from) {
                (Some(into), Value::Object(from)) => {
                    for (key, value) in from {
                        merge(into.entry(key).or_insert(Value::Null), value);
                    }
                }
                (_, from) => *into = from,
            }
        }
        let mut workspace = json!({
            "name":name,"role":"coding","phase":"ready","harness":"claude",
            "created_at":NOW - 7200,
            "workspace_image":"ghcr.io/example/adm-workspace:sha-0a",
            "activity":{"status":"running"},
            "runtime_status":{
                "podPhase":"Running","ready":true,"nodeName":"jerry-1",
                "cpuCores":0.84,"memoryBytes":2254857830u64,"diskBytes":1u64 << 30,
                "version":{"behind":0},
            },
        });
        merge(&mut workspace, changes);
        workspace
    }

    #[test]
    fn agents_bots_and_workspaces_get_tables_of_their_own() {
        let queued = |name: &str, place: u64| {
            workspace(
                name,
                json!({
                    "phase":"queued","created_at":NOW - 3600,
                    "activity":{"status":"queued","place":place,"waiting":2},
                    "runtime_status":{
                        "podPhase":"Queued","ready":false,"nodeName":null,
                        "cpuCores":null,"memoryBytes":null,"diskBytes":null,"version":{"behind":2},
                    },
                }),
            )
        };
        let items = [
            workspace(
                "lab",
                json!({"harness":"none","activity":{"status":"none"},"runtime_status":{"version":{"behind":null,"beta":true}}}),
            ),
            queued("second", 2),
            queued("first", 1),
            workspace(
                "worker",
                json!({"ticket":"ADM-1","ticket_url":"https://tracker.example/ADM-1","manager":"b1","managerName":"boss"}),
            ),
            workspace(
                "boss",
                json!({"role":"bot","activity":{"status":"idle"},"runtime_status":{"idleSeconds":250,"version":{"behind":100,"orMore":true}}}),
            ),
        ];
        let expected = "\
CODING AGENTS  TICKET  ACTIVITY        AGE  CPU  RAM    DISK   VERSION   NODE     MANAGER
worker         ADM-1   running         2h   0.8  2.1Gi  1.0Gi  latest    jerry-1  boss
first          —       queued ~1 of 2  1h   —    —      —      2 behind  —        —
second         —       queued ~2 of 2  1h   —    —      —      2 behind  —        —

BOTS  ACTIVITY  CPU  RAM    DISK   VERSION      NODE
boss  idle 4m   0.8  2.1Gi  1.0Gi  100+ behind  jerry-1

WORKSPACES  ACTIVITY  CPU  RAM    DISK   VERSION  NODE
lab         ready     0.8  2.1Gi  1.0Gi  beta     jerry-1
";
        assert_eq!(render(&items, NOW, false), expected);
        // In a terminal the key is a link, and nothing moves.
        assert_eq!(
            render(&items, NOW, true),
            expected.replace(
                "ADM-1 ",
                "\x1b]8;;https://tracker.example/ADM-1\x1b\\ADM-1\x1b]8;;\x1b\\ "
            )
        );
        // An empty table is left out.
        assert!(render(&items[4..], NOW, false).starts_with("BOTS "));
    }

    #[test]
    fn activity_shows_one_rounded_idle_time_and_what_is_wrong_first() {
        let shown = |changes: Value| activity(&workspace("a", changes));
        for (seconds, expected) in [
            (3, "idle 3s"),
            (59, "idle 59s"),
            (480, "idle 8m"),
            (3590, "idle 1h"),
            (7300, "idle 2h"),
            (86_000, "idle 1d"),
            (432_000, "idle 5d"),
        ] {
            let idle =
                json!({"activity":{"status":"idle"},"runtime_status":{"idleSeconds":seconds}});
            assert_eq!(shown(idle), expected);
        }
        // A runner from before: how long it counted as idle, unless that
        // starts again all the time.
        let older = |idle: Value| {
            shown(json!({"activity":{"status":"idle"},"runtime_status":{"idle":idle}}))
        };
        assert_eq!(older(json!({"forSeconds":3900})), "idle 1h");
        assert_eq!(
            older(json!({"forSeconds":3,"blockedBy":["a server"]})),
            "idle"
        );
        for (changes, expected) in [
            // A runner from before ADM-307 says neither how long nor for what.
            (json!({"activity":{"status":"waiting"}}), "waiting"),
            (json!({"activity":{"status":"running"}}), "running"),
            (
                json!({"activity":{"status":"waiting"},"runtime_status":{"waitsFor":{"kind":"answer","seconds":300}}}),
                "waiting 5m (answer)",
            ),
            (
                json!({"runtime_status":{"waitsFor":{"kind":"command","seconds":2040}}}),
                "waiting 34m (command)",
            ),
            (
                json!({"runtime_status":{"ready":false,"waitsFor":{"kind":"command","seconds":2040}}}),
                "not ready",
            ),
            (
                json!({"activity":{"status":"error"},"runtime_status":{"idleSeconds":60}}),
                "error, idle 1m",
            ),
            (
                json!({"phase":"stopped","idle_stop":true,"activity":{"status":"stopped"}}),
                "stopped (idle)",
            ),
            (
                json!({"phase":"stopping","activity":{"status":"idle"},"runtime_status":{"idleSeconds":60}}),
                "stopping",
            ),
            (
                json!({"phase":"starting","activity":{"status":"unavailable"},"runtime_status":{"ready":false,"podPhase":"Pending"}}),
                "starting",
            ),
            (
                json!({"runtime_status":{"ready":false,"podPhase":"Missing"}}),
                "not ready",
            ),
            (
                json!({"runtime_status":{"ready":null,"podPhase":null}}),
                "unavailable",
            ),
        ] {
            assert_eq!(shown(changes), expected);
        }
    }
}
