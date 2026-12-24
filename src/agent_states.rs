//! When each coding agent was queued, starting, working, idle and stopped
//! (ADM-248): `adm timeline`.
//!
//! `agent_states` only grows. Two triggers on `workspaces` write each phase
//! the lifecycle gives a workspace, in the transaction that changes it, so no
//! place that sets a phase can forget it. The agent's runner reports when its
//! agent starts to work, goes idle or waits for an answer
//! (`packages/runner/src/activity.ts`). Rows hold what happened; what an agent
//! was doing is worked out from them when someone asks (`timeline`).
//!
//! Only times, states and IDs: never a prompt, a question or an error text.

use crate::Cli;
use crate::external_mcp::utc;
use crate::lifecycle::authorize_runtime;
use crate::lifecycle_http::{Answer, Api, Call, operator_as_sent, pod};
use crate::workspace_power::describe_duration;
use crate::workspaces::WorkspaceStore;
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

/// `state` is `created`, a workspace phase, or what a runner reported.
/// `report_id` is the runner's own ID for a report, so one sent twice is kept
/// once. A changed trigger needs a DROP TRIGGER first: existing installations
/// keep theirs.
pub const AGENT_STATE_TABLES: &str = "CREATE TABLE IF NOT EXISTS agent_states(seq INTEGER PRIMARY KEY AUTOINCREMENT,workspace_id TEXT NOT NULL,at_ms INTEGER NOT NULL,state TEXT NOT NULL,report_id TEXT UNIQUE);
CREATE INDEX IF NOT EXISTS agent_states_by_workspace ON agent_states(workspace_id,at_ms);
CREATE INDEX IF NOT EXISTS agent_states_by_time ON agent_states(at_ms);
CREATE TRIGGER IF NOT EXISTS agent_state_of_new_workspace AFTER INSERT ON workspaces BEGIN INSERT INTO agent_states(workspace_id,at_ms,state) VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),'created'); END;
CREATE TRIGGER IF NOT EXISTS agent_state_of_changed_phase AFTER UPDATE OF phase ON workspaces WHEN NEW.phase IS NOT OLD.phase BEGIN INSERT INTO agent_states(workspace_id,at_ms,state) VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),NEW.phase); END;";

const DEFAULT_SINCE_MS: u64 = 7 * 86_400_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// --- What a runner reports --------------------------------------------------------------

/// What a runner may say its agent does; anything else is refused.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Activity {
    Working,
    Idle,
    Waiting,
}

impl Activity {
    fn stored(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Idle => "idle",
            Self::Waiting => "waiting",
        }
    }
}

/// Unknown fields are ignored: a Pod keeps its runner until it is updated.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivityReport {
    /// The runner's Pod UID.
    holder: String,
    fencing_token: u64,
    report_id: uuid::Uuid,
    state: Activity,
    /// How long ago it changed: the Pod's clock may differ from this one.
    ago_ms: u64,
}

#[derive(Serialize)]
struct Recorded {
    recorded: bool,
}

fn record_activity(call: &Call) -> Answer<Recorded> {
    call.cli().check_lifecycle_fence()?;
    let report: ActivityReport = call.body()?;
    authorize_runtime(call.cli(), call.id(), &report.holder, call.authorization())?;
    let mut store = call.cli().store()?;
    store.check_runtime_lease(call.id(), &report.holder, report.fencing_token)?;
    store.connection.execute(
        "INSERT INTO agent_states(workspace_id,at_ms,state,report_id) VALUES(?1,?2,?3,?4) ON CONFLICT(report_id) DO NOTHING",
        params![
            call.id(),
            now_ms().saturating_sub(report.ago_ms) as i64,
            report.state.stored(),
            report.report_id.to_string()
        ],
    )?;
    Ok((200, Recorded { recorded: true }))
}

// --- What an agent was doing ------------------------------------------------------------

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Queued,
    /// It has its slot, or needs none.
    Starting,
    /// It is up, and its runner has not said what the agent does.
    Ready,
    Working,
    Idle,
    /// For the answer to a question.
    Waiting,
    Stopped,
    Failed,
    Destroyed,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    state: State,
    at_ms: u64,
}

/// What the agent was doing, from its rows in the order they happened.
fn timeline<'a>(rows: impl IntoIterator<Item = (u64, &'a str)>) -> Vec<Change> {
    let mut changes: Vec<Change> = Vec::new();
    // The lifecycle's phase and the runner's report change apart from each
    // other: Claude works on its task before the workspace is ready.
    let mut phase = State::Ready;
    let mut activity = None;
    for (at_ms, stored) in rows {
        let next = match stored {
            "working" => {
                activity = Some(State::Working);
                phase
            }
            "idle" => {
                activity = Some(State::Idle);
                phase
            }
            "waiting" => {
                activity = Some(State::Waiting);
                phase
            }
            "queued" => State::Queued,
            "created" | "provisioning" | "starting" => State::Starting,
            "ready" => State::Ready,
            "stopped" => State::Stopped,
            "failed" => State::Failed,
            "deleting" | "deleted" => State::Destroyed,
            // A stop waits for the agent, which goes on with its work.
            _ => phase,
        };
        if next != phase && next != State::Ready {
            // Whatever starts next is another Pod.
            activity = None;
        }
        phase = next;
        let state = match phase {
            State::Ready => activity.unwrap_or(State::Ready),
            phase => phase,
        };
        // A create or start that finds no slot was only asking for one.
        if state == State::Queued
            && let Some(last) = changes.last_mut()
            && last.state == State::Starting
        {
            last.state = State::Queued;
        }
        if changes.last().is_none_or(|last| last.state != state) {
            changes.push(Change { state, at_ms });
        }
    }
    // Turning a start into waiting can leave two in a row.
    changes.dedup_by_key(|change| change.state);
    changes
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Agent {
    id: String,
    name: String,
    /// The Tracker project of its ticket.
    project: Option<String>,
    ticket: Option<String>,
    harness: String,
    /// Recorded from its create on; not so for one from an older release.
    from_create: bool,
    /// Its runner has said what the agent does; one from an older release
    /// never does.
    reports_activity: bool,
    states: Vec<Change>,
}

#[derive(Deserialize, Serialize)]
struct Agents {
    agents: Vec<Agent>,
}

impl WorkspaceStore {
    /// Every coding agent with a change since then, each with its whole
    /// history. Reads fields of the workspace by name, never the record, which
    /// holds the agent's prompt.
    fn agent_states(&self, since_ms: u64) -> Result<Vec<Agent>> {
        let mut statement = self.connection.prepare(
            "SELECT w.id,w.name,json_extract(w.spec,'$.ticket'),COALESCE(json_extract(w.spec,'$.harness'),'pi'),s.at_ms,s.state FROM workspaces w JOIN agent_states s ON s.workspace_id=w.id WHERE json_extract(w.spec,'$.role')='coding' AND json_extract(w.spec,'$.agent_enabled')=1 AND w.id IN (SELECT workspace_id FROM agent_states WHERE at_ms>=?1) ORDER BY w.rowid,s.at_ms,s.seq",
        )?;
        let mut rows = statement.query([since_ms.min(i64::MAX as u64) as i64])?;
        let mut agents: Vec<(Agent, Vec<(u64, String)>)> = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if agents.last().is_none_or(|(agent, _)| agent.id != id) {
                let ticket: Option<String> = row.get(2)?;
                let agent = Agent {
                    id,
                    name: row.get(1)?,
                    project: ticket
                        .as_deref()
                        .and_then(|ticket| ticket.split_once('-'))
                        .map(|(project, _)| project.to_ascii_uppercase()),
                    ticket,
                    harness: row.get(3)?,
                    from_create: false,
                    reports_activity: false,
                    states: Vec::new(),
                };
                agents.push((agent, Vec::new()));
            }
            if let Some((_, changes)) = agents.last_mut() {
                changes.push((row.get::<_, i64>(4)?.max(0) as u64, row.get(5)?));
            }
        }
        Ok(agents
            .into_iter()
            .map(|(agent, rows)| Agent {
                from_create: rows.iter().any(|(_, state)| state == "created"),
                reports_activity: rows
                    .iter()
                    .any(|(_, state)| matches!(state.as_str(), "working" | "idle" | "waiting")),
                states: timeline(rows.iter().map(|(at, state)| (*at, state.as_str()))),
                ..agent
            })
            .collect())
    }
}

/// `?since=UNIX_MS`; without it, everything.
fn list_agents(call: &Call) -> Answer<Agents> {
    let since = call
        .path_as_sent()
        .split_once("?since=")
        .map(|(_, since)| since.parse::<u64>())
        .transpose()
        .context("since must be a time in milliseconds")?
        .unwrap_or(0);
    let agents = call.cli().store()?.agent_states(since)?;
    Ok((200, Agents { agents }))
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route(
            "/v1/agent-states",
            operator_as_sent(&Method::GET, list_agents),
        )
        .route(
            "/v1/workspaces/{id}/runtime/activity",
            pod(&Method::POST, record_activity),
        )
}

// --- Where the time went ------------------------------------------------------------------

/// The parts of an agent's life; they add up to all of it.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
enum Part {
    Queued,
    Starting,
    Working,
    /// Idle, or waiting for an answer.
    Idle,
    Stopped,
    /// Up without a word from its runner, or failed.
    Other,
}

const PARTS: [Part; 6] = [
    Part::Queued,
    Part::Starting,
    Part::Working,
    Part::Idle,
    Part::Stopped,
    Part::Other,
];

impl State {
    fn part(self) -> Option<Part> {
        Some(match self {
            Self::Queued => Part::Queued,
            Self::Starting => Part::Starting,
            Self::Working => Part::Working,
            Self::Idle | Self::Waiting => Part::Idle,
            Self::Stopped => Part::Stopped,
            Self::Ready | Self::Failed => Part::Other,
            Self::Destroyed => return None,
        })
    }
}

/// Milliseconds an agent spent in each part so far.
fn spent(states: &[Change], now_ms: u64) -> BTreeMap<Part, u64> {
    let mut spent: BTreeMap<Part, u64> = PARTS.map(|part| (part, 0)).into();
    for (index, change) in states.iter().enumerate() {
        let end = states.get(index + 1).map_or(now_ms, |next| next.at_ms);
        if let Some(part) = change.state.part() {
            *spent.entry(part).or_default() += end.saturating_sub(change.at_ms);
        }
    }
    spent
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Typical {
    average_seconds: u64,
    median_seconds: u64,
}

fn typical(mut times: Vec<u64>) -> Typical {
    times.sort_unstable();
    let middle = times.len() / 2;
    let median = match times.len() {
        0 => 0,
        count if count.is_multiple_of(2) => (times[middle - 1] + times[middle]) / 2,
        _ => times[middle],
    };
    let average = times.iter().sum::<u64>() / (times.len() as u64).max(1);
    Typical {
        average_seconds: (average + 500) / 1000,
        median_seconds: (median + 500) / 1000,
    }
}

/// Time per agent in each part, over a project's destroyed agents. The
/// averages add up to the average of `total`.
#[derive(Serialize)]
struct Project {
    /// None for agents without a ticket.
    project: Option<String>,
    agents: usize,
    parts: BTreeMap<Part, Typical>,
    total: Typical,
}

/// Agents the averages leave out, each counted once.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct LeftOut {
    not_destroyed: usize,
    created_before_recording: usize,
    activity_not_reported: usize,
}

fn by_project(agents: &[Agent], now_ms: u64) -> (Vec<Project>, LeftOut) {
    let mut left_out = LeftOut::default();
    let mut projects: BTreeMap<Option<&str>, Vec<BTreeMap<Part, u64>>> = BTreeMap::new();
    for agent in agents {
        let was = |state| agent.states.iter().any(|change| change.state == state);
        if !was(State::Destroyed) {
            left_out.not_destroyed += 1;
        } else if !agent.from_create {
            left_out.created_before_recording += 1;
        } else if was(State::Ready) && !agent.reports_activity {
            left_out.activity_not_reported += 1;
        } else {
            projects
                .entry(agent.project.as_deref())
                .or_default()
                .push(spent(&agent.states, now_ms));
        }
    }
    let projects = projects
        .into_iter()
        .map(|(project, agents)| Project {
            project: project.map(str::to_owned),
            agents: agents.len(),
            parts: PARTS
                .map(|part| {
                    let times = agents.iter().map(|spent| spent[&part]).collect();
                    (part, typical(times))
                })
                .into(),
            total: typical(agents.iter().map(|spent| spent.values().sum()).collect()),
        })
        .collect();
    (projects, left_out)
}

// --- adm timeline ---------------------------------------------------------------------------

pub fn run(cli: &Cli, names: &[String], since_ms: Option<u64>, as_json: bool) -> Result<()> {
    let now = now_ms();
    // A named agent is wanted however long ago it was.
    let since = match since_ms {
        Some(since) => now.saturating_sub(since),
        None if names.is_empty() => now.saturating_sub(DEFAULT_SINCE_MS),
        None => 0,
    };
    let path = format!("/v1/agent-states?since={since}");
    let Agents { mut agents } = serde_json::from_value(cli.request_lifecycle("GET", &path, None)?)
        .context("decode the agents' states")?;
    for name in names {
        ensure!(
            agents
                .iter()
                .any(|agent| agent.name == *name || agent.id == *name),
            "no recorded coding agent {name}{}",
            if since_ms.is_some() {
                " with a change in that time"
            } else {
                ""
            }
        );
    }
    if !names.is_empty() {
        agents.retain(|agent| names.contains(&agent.name) || names.contains(&agent.id));
    }
    let (projects, left_out) = by_project(&agents, now);
    if as_json {
        let agents = agents
            .iter()
            .map(|agent| {
                let mut value = serde_json::to_value(agent)?;
                let seconds: BTreeMap<Part, u64> = spent(&agent.states, now)
                    .into_iter()
                    .map(|(part, ms)| (part, (ms + 500) / 1000))
                    .collect();
                value["seconds"] = serde_json::to_value(seconds)?;
                Ok(value)
            })
            .collect::<Result<Vec<_>>>()?;
        return crate::print_json(&json!({"agents":agents,"projects":projects,"leftOut":left_out}));
    }
    if agents.is_empty() {
        println!("No coding agent changed in that time. Recording began with this ADM release.");
        return Ok(());
    }
    if names.is_empty() {
        print_agents(&agents, now);
        println!();
    } else {
        for agent in &agents {
            print_states(agent, now);
            println!();
        }
    }
    print_projects(&projects, &left_out);
    Ok(())
}

fn shown(ms: u64) -> String {
    match (ms + 500) / 1000 {
        0 => "—".into(),
        seconds => describe_duration(seconds),
    }
}

fn label(state: State) -> &'static str {
    match state {
        State::Queued => "queued",
        State::Starting => "starting",
        State::Ready => "ready (activity not reported)",
        State::Working => "working",
        State::Idle => "idle",
        State::Waiting => "waiting for an answer",
        State::Stopped => "stopped",
        State::Failed => "failed",
        State::Destroyed => "destroyed",
    }
}

const PART_HEADERS: [&str; 6] = ["QUEUED", "STARTING", "WORKING", "IDLE", "STOPPED", "OTHER"];

fn headers(first: &[&str], last: &str) -> Vec<String> {
    first
        .iter()
        .chain(&PART_HEADERS)
        .chain([&last])
        .map(|header| (*header).to_owned())
        .collect()
}

fn print_rows(rows: &[Vec<String>]) {
    let widths: Vec<usize> = (0..rows[0].len())
        .map(|column| {
            rows.iter()
                .map(|row| row[column].chars().count())
                .max()
                .unwrap_or(0)
        })
        .collect();
    for row in rows {
        let line: Vec<String> = row
            .iter()
            .zip(&widths)
            .map(|(cell, width)| format!("{cell:<width$}"))
            .collect();
        println!("{}", line.join("  ").trim_end());
    }
}

fn print_agents(agents: &[Agent], now: u64) {
    let mut rows = vec![headers(&["AGENT", "TICKET"], "NOW")];
    for agent in agents {
        let mut row = vec![
            agent.name.clone(),
            agent.ticket.clone().unwrap_or_else(|| "—".into()),
        ];
        row.extend(spent(&agent.states, now).into_values().map(shown));
        row.push(
            agent
                .states
                .last()
                .map_or("—", |last| match last.state {
                    State::Ready => "ready",
                    State::Waiting => "waiting",
                    state => label(state),
                })
                .into(),
        );
        rows.push(row);
    }
    print_rows(&rows);
}

fn print_states(agent: &Agent, now: u64) {
    println!(
        "{} ({}){}",
        agent.name,
        agent.id,
        agent
            .ticket
            .as_ref()
            .map(|ticket| format!(", {ticket}"))
            .unwrap_or_default()
    );
    let rows: Vec<Vec<String>> = agent
        .states
        .iter()
        .enumerate()
        .map(|(index, change)| {
            let next = agent.states.get(index + 1);
            vec![
                format!("  {}", utc(change.at_ms / 1000)),
                label(change.state).to_owned(),
                match (change.state, next) {
                    (State::Destroyed, _) => String::new(),
                    (_, Some(next)) => {
                        describe_duration(next.at_ms.saturating_sub(change.at_ms) / 1000)
                    }
                    (_, None) => format!(
                        "{} so far",
                        describe_duration(now.saturating_sub(change.at_ms) / 1000)
                    ),
                },
            ]
        })
        .collect();
    print_rows(&rows);
}

fn print_projects(projects: &[Project], left_out: &LeftOut) {
    if projects.is_empty() {
        println!("No averages yet: they count destroyed agents recorded from their create on.");
    } else {
        println!("Time per agent, over destroyed agents: average (median)");
        let mut rows = vec![headers(&["PROJECT", "AGENTS"], "TOTAL")];
        let cell = |times: &Typical| {
            format!(
                "{} ({})",
                shown(times.average_seconds * 1000),
                shown(times.median_seconds * 1000)
            )
        };
        for project in projects {
            let mut row = vec![
                project
                    .project
                    .clone()
                    .unwrap_or_else(|| "no ticket".into()),
                project.agents.to_string(),
            ];
            row.extend(project.parts.values().map(cell));
            row.push(cell(&project.total));
            rows.push(row);
        }
        print_rows(&rows);
    }
    let reasons: Vec<String> = [
        (left_out.not_destroyed, "not destroyed yet"),
        (
            left_out.created_before_recording,
            "created before ADM recorded this",
        ),
        (
            left_out.activity_not_reported,
            "on an image whose runner doesn't report activity",
        ),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, reason)| format!("{count} {reason}"))
    .collect();
    if !reasons.is_empty() {
        println!("Left out of the averages: {}", reasons.join(", "));
    }
    println!(
        "IDLE includes waiting for an answer; ADM can't tell why an agent is idle (CI, a review). OTHER is time up without a report, or failed."
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use State::*;

    fn states(rows: &[(u64, &'static str)]) -> Vec<(State, u64)> {
        timeline(rows.iter().copied())
            .into_iter()
            .map(|change| (change.state, change.at_ms))
            .collect()
    }

    fn agent(project: &str, rows: &[(u64, &'static str)]) -> Agent {
        Agent {
            id: "1".into(),
            name: "a".into(),
            project: Some(project.into()),
            ticket: None,
            harness: "claude".into(),
            from_create: rows.iter().any(|(_, state)| *state == "created"),
            reports_activity: rows.iter().any(|(_, state)| *state == "working"),
            states: timeline(rows.iter().copied()),
        }
    }

    #[test]
    fn asking_for_a_slot_is_queue_time_and_work_before_ready_is_starting() {
        assert_eq!(
            states(&[
                (0, "created"),
                (5, "queued"),
                // Asked again, after a lifecycle restart, and still no slot.
                (20, "provisioning"),
                (21, "queued"),
                (60, "provisioning"),
                (80, "working"),
                (90, "ready"),
                (120, "waiting"),
                (130, "working"),
                (140, "idle"),
                (150, "deleting"),
                (160, "deleted"),
            ]),
            [
                (Queued, 0),
                (Starting, 60),
                (Working, 90),
                (Waiting, 120),
                (Working, 130),
                (Idle, 140),
                (Destroyed, 150),
            ]
        );
    }

    #[test]
    fn a_stop_waits_for_the_agent_and_the_next_pod_starts_unreported() {
        assert_eq!(
            states(&[
                (0, "created"),
                (10, "ready"),
                (11, "working"),
                (20, "stopping"),
                (30, "idle"),
                (32, "stopped"),
                (50, "starting"),
                (60, "ready"),
                (61, "idle"),
                // An idle stop that a prompt cancelled.
                (70, "stopping"),
                (71, "ready"),
                // Its node died.
                (80, "queued"),
                (90, "starting"),
                (95, "failed"),
            ]),
            [
                (Starting, 0),
                (Ready, 10),
                (Working, 11),
                (Idle, 30),
                (Stopped, 32),
                (Starting, 50),
                (Ready, 60),
                (Idle, 61),
                (Queued, 80),
                (Starting, 90),
                (Failed, 95),
            ]
        );
    }

    #[test]
    fn averages_and_medians_are_per_destroyed_agent_and_add_up() {
        let finished = |work: u64| {
            agent(
                "ADM",
                &[
                    (0, "created"),
                    (10_000, "ready"),
                    (10_000, "working"),
                    (10_000 + work, "idle"),
                    (40_000 + work, "working"),
                    (45_000 + work, "deleting"),
                ],
            )
        };
        let agents = [
            finished(100_000),
            finished(200_000),
            finished(600_000),
            agent("CLUB", &[(0, "created"), (4_000, "deleting")]),
            agent(
                "ADM",
                &[(0, "created"), (5_000, "ready"), (6_000, "working")],
            ),
            agent("ADM", &[(5_000, "ready"), (6_000, "deleting")]),
            agent(
                "ADM",
                &[(0, "created"), (5_000, "ready"), (6_000, "deleting")],
            ),
        ];
        let (projects, left_out) = by_project(&agents, 1_000_000);
        assert_eq!(
            left_out,
            LeftOut {
                not_destroyed: 1,
                created_before_recording: 1,
                activity_not_reported: 1
            }
        );
        let [adm, club] = &projects[..] else {
            panic!("{} projects", projects.len());
        };
        let time = |average_seconds, median_seconds| Typical {
            average_seconds,
            median_seconds,
        };
        assert_eq!(adm.agents, 3);
        assert_eq!(adm.parts[&Part::Starting], time(10, 10));
        assert_eq!(adm.parts[&Part::Working], time(305, 205));
        assert_eq!(adm.parts[&Part::Idle], time(30, 30));
        assert_eq!(adm.total, time(345, 245));
        assert_eq!(club.parts[&Part::Starting], time(4, 4));
        assert_eq!(typical(vec![1_000, 4_000]), time(3, 3));
    }
}
