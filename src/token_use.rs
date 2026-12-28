//! The tokens every agent and bot used, also after it is gone (ADM-373):
//! `adm usage --by ticket|agent|model`.
//!
//! A runner sends each model request of its agent
//! (`packages/runner/src/token-use.ts`). `token_use` keeps one row per request
//! and only grows: a destroy leaves it alone. Name, role and ticket come from
//! the workspace's row, which stays too. Only times, IDs, model names, kinds
//! and counts: never a prompt.
//!
//! A runner sends a request again when it isn't sure the lifecycle has it, or
//! when it learned of a higher count, so the request's ID decides, and the
//! higher count wins. Nothing in ADM may act on these numbers: a workspace can
//! send wrong ones about itself.

use crate::Cli;
use crate::external_mcp::utc;
use crate::lifecycle::authorize_runtime;
use crate::lifecycle_http::{Answer, Api, Call, operator_as_sent, pod};
use crate::workspaces::WorkspaceStore;
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use clap::ValueEnum;
use rusqlite::{TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const TOKEN_USE_TABLES: &str = "CREATE TABLE IF NOT EXISTS token_use(workspace_id TEXT NOT NULL,request_id TEXT NOT NULL,at_ms INTEGER NOT NULL,model TEXT NOT NULL,kind TEXT NOT NULL,input INTEGER NOT NULL,cache_write INTEGER NOT NULL,cache_read INTEGER NOT NULL,output INTEGER NOT NULL,PRIMARY KEY(workspace_id,request_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS token_use_by_time ON token_use(at_ms);";

const DEFAULT_SINCE_MS: u64 = 7 * 86_400_000;
/// A runner sends 500 at most.
const MOST_REQUESTS: usize = 1000;
/// Far above what a model takes or gives in one request.
const MOST_TOKENS: u64 = 1_000_000_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// --- What a runner reports ---------------------------------------------------

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Main,
    Subagent,
    /// A compaction, a suggestion, a title, a cache warming.
    Helper,
}

impl Kind {
    fn stored(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Subagent => "subagent",
            Self::Helper => "helper",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelRequest {
    id: String,
    /// Unix milliseconds on the Pod's clock: history has only that.
    at: u64,
    model: String,
    kind: Kind,
    input: u64,
    cache_write: u64,
    cache_read: u64,
    output: u64,
}

impl ModelRequest {
    fn possible(&self) -> bool {
        let named = |text: &str, others: &str| {
            (1..=128).contains(&text.len())
                && text
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || others.contains(c))
        };
        named(&self.id, "_.:-")
            && named(&self.model, "_.:/@-")
            && self.at > 0
            && [self.input, self.cache_write, self.cache_read, self.output]
                .iter()
                .all(|count| *count <= MOST_TOKENS)
    }
}

/// Unknown fields are ignored: a Pod keeps its runner until it is updated.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenUseReport {
    /// The runner's Pod UID.
    holder: String,
    fencing_token: u64,
    /// Each read by itself, so one that can't be right costs no other.
    requests: Vec<Value>,
}

#[derive(Serialize)]
struct Recorded {
    recorded: usize,
    /// Left out, because they can't be right; the runner logs how many.
    refused: usize,
}

fn record_token_use(call: &Call) -> Answer<Recorded> {
    call.cli().check_lifecycle_fence()?;
    let report: TokenUseReport = call.body()?;
    ensure!(
        report.requests.len() <= MOST_REQUESTS,
        "a report has at most {MOST_REQUESTS} requests"
    );
    authorize_runtime(call.cli(), call.id(), &report.holder, call.authorization())?;
    let mut store = call.cli().store()?;
    store.check_runtime_lease(call.id(), &report.holder, report.fencing_token)?;
    let requests: Vec<ModelRequest> = report
        .requests
        .iter()
        .filter_map(|request| ModelRequest::deserialize(request).ok())
        .filter(ModelRequest::possible)
        .collect();
    let refused = report.requests.len() - requests.len();
    let now = now_ms();
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)?;
    {
        let mut keep = transaction.prepare(
            "INSERT INTO token_use VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9) ON CONFLICT(workspace_id,request_id) DO UPDATE SET input=MAX(input,excluded.input),cache_write=MAX(cache_write,excluded.cache_write),cache_read=MAX(cache_read,excluded.cache_read),output=MAX(output,excluded.output)",
        )?;
        for request in &requests {
            keep.execute(params![
                call.id(),
                request.id,
                request.at.min(now) as i64,
                request.model,
                request.kind.stored(),
                request.input as i64,
                request.cache_write as i64,
                request.cache_read as i64,
                request.output as i64,
            ])?;
        }
    }
    transaction.commit()?;
    let recorded = requests.len();
    Ok((200, Recorded { recorded, refused }))
}

// --- What was used -----------------------------------------------------------

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    requests: u64,
    input: u64,
    cache_write: u64,
    cache_read: u64,
    output: u64,
}

impl Tokens {
    fn add(&mut self, other: Self) {
        self.requests += other.requests;
        self.input += other.input;
        self.cache_write += other.cache_write;
        self.cache_read += other.cache_read;
        self.output += other.output;
    }
}

/// What one workspace used of one model for one kind of request.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Used {
    workspace_id: String,
    name: Option<String>,
    role: Option<String>,
    ticket: Option<String>,
    destroyed: bool,
    model: String,
    kind: String,
    #[serde(flatten)]
    tokens: Tokens,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TokenUse {
    /// The oldest request on record, whatever `since` asks for.
    recorded_from_ms: Option<u64>,
    used: Vec<Used>,
}

impl WorkspaceStore {
    /// Reads fields of the workspace by name, never the record, which holds
    /// the agent's prompt.
    fn token_use(&self, since_ms: u64) -> Result<TokenUse> {
        let recorded_from_ms = self
            .connection
            .query_row("SELECT MIN(at_ms) FROM token_use", [], |row| {
                row.get::<_, Option<i64>>(0)
            })?
            .map(|at| at as u64);
        let mut statement = self.connection.prepare(
            "SELECT t.workspace_id,w.name,json_extract(w.spec,'$.role'),json_extract(w.spec,'$.ticket'),w.phase IS NULL OR w.phase IN('deleting','deleted'),t.model,t.kind,COUNT(*),SUM(t.input),SUM(t.cache_write),SUM(t.cache_read),SUM(t.output) FROM token_use t LEFT JOIN workspaces w ON w.id=t.workspace_id WHERE t.at_ms>=?1 GROUP BY t.workspace_id,t.model,t.kind",
        )?;
        let used = statement
            .query_map([since_ms.min(i64::MAX as u64) as i64], |row| {
                let count = |column| row.get::<_, i64>(column).map(|count| count as u64);
                Ok(Used {
                    workspace_id: row.get(0)?,
                    name: row.get(1)?,
                    role: row.get(2)?,
                    ticket: row.get(3)?,
                    destroyed: row.get(4)?,
                    model: row.get(5)?,
                    kind: row.get(6)?,
                    tokens: Tokens {
                        requests: count(7)?,
                        input: count(8)?,
                        cache_write: count(9)?,
                        cache_read: count(10)?,
                        output: count(11)?,
                    },
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(TokenUse {
            recorded_from_ms,
            used,
        })
    }
}

/// `?since=UNIX_MS`; without it, everything.
fn list_token_use(call: &Call) -> Answer<TokenUse> {
    let since = call
        .path_as_sent()
        .split_once("?since=")
        .map(|(_, since)| since.parse::<u64>())
        .transpose()
        .context("since must be a time in milliseconds")?
        .unwrap_or(0);
    Ok((200, call.cli().store()?.token_use(since)?))
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route(
            "/v1/token-use",
            operator_as_sent(&Method::GET, list_token_use),
        )
        .route(
            "/v1/workspaces/{id}/runtime/token-use",
            pod(&Method::POST, record_token_use),
        )
}

// --- adm usage --by ----------------------------------------------------------

#[derive(Clone, Copy, Serialize, ValueEnum)]
#[serde(rename_all = "camelCase")]
pub enum By {
    /// Tracker tickets; agents and bots without one are counted together.
    Ticket,
    /// Each agent and bot, destroyed ones too.
    Agent,
    /// The models that answered.
    Model,
}

/// One line of the answer: the tokens, and whose they are.
#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ticket: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    destroyed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(flatten)]
    tokens: Tokens,
}

impl Row {
    fn of(used: &Used, by: By) -> ((String, String), Self) {
        let ticket = used.ticket.as_deref().map(str::to_ascii_uppercase);
        let role = used.role.clone().unwrap_or_default();
        match by {
            By::Ticket => (
                match &ticket {
                    Some(ticket) => (ticket.clone(), String::new()),
                    None => (String::new(), role),
                },
                Self {
                    role: ticket.is_none().then(|| used.role.clone()).flatten(),
                    ticket,
                    ..Self::default()
                },
            ),
            By::Agent => (
                (used.workspace_id.clone(), String::new()),
                Self {
                    id: Some(used.workspace_id.clone()),
                    name: used.name.clone(),
                    role: used.role.clone(),
                    ticket,
                    destroyed: Some(used.destroyed),
                    ..Self::default()
                },
            ),
            By::Model => (
                (used.model.clone(), String::new()),
                Self {
                    model: Some(used.model.clone()),
                    ..Self::default()
                },
            ),
        }
    }

    fn label(&self, by: By) -> String {
        match by {
            By::Ticket => self.ticket.clone().unwrap_or_else(|| {
                match self.role.as_deref() {
                    Some("bot") => "no ticket (bots)",
                    _ => "no ticket (agents)",
                }
                .into()
            }),
            By::Agent => {
                let name = self.name.as_ref().or(self.id.as_ref()).cloned();
                name.unwrap_or_default()
            }
            By::Model => self.model.clone().unwrap_or_default(),
        }
    }
}

/// 1234567 as 1,234,567.
fn grouped(count: u64) -> String {
    let digits = count.to_string();
    let mut text = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    text
}

fn cells(tokens: &Tokens) -> [String; 5] {
    [
        tokens.requests,
        tokens.input,
        tokens.cache_write,
        tokens.cache_read,
        tokens.output,
    ]
    .map(grouped)
}

fn print_rows(rows: &[Row], total: &Tokens, by: By) {
    let first: &[&str] = match by {
        By::Ticket => &["TICKET"],
        By::Agent => &["AGENT", "TICKET", "NOW"],
        By::Model => &["MODEL"],
    };
    let counts = ["REQUESTS", "INPUT", "CACHE WRITE", "CACHE READ", "OUTPUT"];
    let mut lines: Vec<Vec<String>> =
        vec![first.iter().chain(&counts).map(|h| (*h).into()).collect()];
    for row in rows {
        let mut line = vec![row.label(by)];
        if matches!(by, By::Agent) {
            line.push(match (&row.ticket, row.role.as_deref()) {
                (Some(ticket), _) => ticket.clone(),
                (None, Some("bot")) => "bot".into(),
                (None, _) => "—".into(),
            });
            let destroyed = row.destroyed == Some(true);
            line.push(if destroyed { "destroyed" } else { "" }.into());
        }
        line.extend(cells(&row.tokens));
        lines.push(line);
    }
    let mut last = vec![String::new(); first.len()];
    last[0] = "TOTAL".into();
    last.extend(cells(total));
    lines.push(last);
    let widths: Vec<usize> = (0..lines[0].len())
        .map(|column| {
            let widths = lines.iter().map(|line| line[column].chars().count());
            widths.max().unwrap_or(0)
        })
        .collect();
    for line in lines {
        let line: Vec<String> = line
            .iter()
            .zip(&widths)
            .enumerate()
            .map(|(column, (cell, width))| {
                if column < first.len() {
                    format!("{cell:<width$}")
                } else {
                    format!("{cell:>width$}")
                }
            })
            .collect();
        println!("{}", line.join("  ").trim_end());
    }
}

pub fn run(cli: &Cli, by: By, since_ms: Option<u64>, as_json: bool) -> Result<()> {
    let since = now_ms().saturating_sub(since_ms.unwrap_or(DEFAULT_SINCE_MS));
    let path = format!("/v1/token-use?since={since}");
    let TokenUse {
        recorded_from_ms,
        used,
    } = serde_json::from_value(cli.request_lifecycle("GET", &path, None)?)
        .context("decode the token use")?;
    let mut total = Tokens::default();
    let mut rows: BTreeMap<(String, String), Row> = BTreeMap::new();
    for used in &used {
        let (key, row) = Row::of(used, by);
        rows.entry(key).or_insert(row).tokens.add(used.tokens);
        total.add(used.tokens);
    }
    let mut rows: Vec<Row> = rows.into_values().collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.tokens.output));
    ensure!(
        rows.iter().map(|row| row.tokens.requests).sum::<u64>() == total.requests,
        "the rows don't add up to the total"
    );
    if as_json {
        return crate::print_json(&json!({
            "by": by,
            "sinceMs": since,
            "recordedFromMs": recorded_from_ms,
            "rows": rows,
            "total": total,
        }));
    }
    if rows.is_empty() {
        println!(
            "No tokens recorded in that time. An agent or bot from an older release records none until adm update-workspace NAME."
        );
        return Ok(());
    }
    print_rows(&rows, &total, by);
    println!();
    println!(
        "Tokens since {}{}. Agents on an older release aren't counted, and use from before an agent's update is without Claude's compactions and suggestions.",
        utc(since / 1000),
        match recorded_from_ms {
            Some(first) if first > since =>
                format!("; the first ones on record are from {}", utc(first / 1000)),
            _ => String::new(),
        }
    );
    Ok(())
}
