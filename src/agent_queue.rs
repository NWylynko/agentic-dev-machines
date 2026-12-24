//! Coding agents wait in line for a slot through Kueue (ADM-184).
//!
//! ADM never says no itself: when the cluster has Kueue and the ClusterQueue
//! named by the `queue-cluster-queue` setting, each new coding agent gets a
//! Kueue `Workload` of its own (one `queue-slot-resource` plus the agent's CPU
//! and memory) in its namespace, beside a LocalQueue named after its project,
//! and its Deployments stay at 0 replicas (phase `queued`) until Kueue admits
//! that Workload. The Workload is ADM's, not one of Kueue's Pod or Deployment
//! integrations: a Pod restart or failover never queues a running agent again,
//! and the slot is held until the workspace is destroyed (its namespace goes,
//! with the Workload). With no Kueue, or no such ClusterQueue, agents start
//! straight away as before. Bots and workspaces with no agent never queue, nor
//! does a workspace a person makes for themselves (ADM-197): only an agent
//! with a manager bot or a ticket waits, unless `--skip-queue` was given.
//!
//! Priority is set on the Workload directly: an urgent ticket beats
//! everything, otherwise the project's weight (WorkloadPriorityClass
//! `project-<key>`, the cluster's to set; 1 when missing) times the ticket's
//! priority, read from Tracker through the installation's MCP connector
//! (`queue-tracker-connector`). Tracker unreachable or no ticket: the plain
//! project weight. ADM only reads Tracker.
//!
//! The create operation stays `queued` (not completed) while it waits. One
//! watcher thread in the lifecycle (`spawn_admission_watcher`) watches ADM's
//! Workloads while any workspace is queued and wakes the create operation of
//! each one Kueue admits, which then provisions it like any other create.

use crate::Cli;
use crate::workspaces::{Workspace, kubectl};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::process::Stdio;
use std::sync::mpsc::Sender;
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const QUEUE_CLUSTER_QUEUE: &str = "queue-cluster-queue";
pub const QUEUE_SLOT_RESOURCE: &str = "queue-slot-resource";
pub const QUEUE_TRACKER_CONNECTOR: &str = "queue-tracker-connector";
/// How many slots each live node has (ADM-250, `src/agent_slots.rs`).
pub const QUEUE_SLOTS_PER_NODE: &str = "queue-slots-per-node";
/// The `adm settings` keys this module checks (`setting_value`).
pub const SETTINGS: [&str; 4] = [
    QUEUE_CLUSTER_QUEUE,
    QUEUE_SLOT_RESOURCE,
    QUEUE_TRACKER_CONNECTOR,
    QUEUE_SLOTS_PER_NODE,
];
/// The phase of a workspace waiting for Kueue, and its create operation's status.
pub const QUEUED: &str = "queued";
/// Name of the Kueue Workload in each queued workspace's namespace, until the
/// agent loses its node (`QueueTicket::workload`).
const WORKLOAD_NAME: &str = "agent";
/// The Workload's pod template image. Nothing runs it: it only describes the
/// request, and Kueue refuses changes to an admitted Workload's pod sets, so
/// it must not follow the workspace image (`adm update-workspace` re-applies
/// the manifest).
const WORKLOAD_IMAGE: &str = "registry.k8s.io/pause:3.10";
/// An urgent ticket's priority: above any weight × ticket priority.
pub const URGENT_PRIORITY: i32 = 1_000_000;
/// An agent whose node died goes ahead of urgent ones too (ADM-250).
pub const LOST_NODE_PRIORITY: i32 = 2_000_000;
/// A project's weight is this WorkloadPriorityClass's value.
pub const PROJECT_WEIGHT_CLASS_PREFIX: &str = "project-";
const KUEUE_API: &str = "kueue.x-k8s.io";
/// How long create waits for Kueue's first answer on a new Workload. Kueue
/// answers in well under a second; past this the agent is simply queued and
/// the watcher starts it when Kueue gets to it.
const FIRST_DECISION_TIMEOUT: &str = "--timeout=30s";
const TRACKER_TIMEOUT: Duration = Duration::from_secs(10);

/// What a queued agent asked Kueue for, kept on the workspace so a resumed
/// create never asks again (and its priority never changes after create).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueueTicket {
    pub cluster_queue: String,
    pub local_queue: String,
    pub slot_resource: String,
    pub priority: i32,
    /// How the priority was worked out, in words, for `adm status`.
    pub priority_from: String,
    /// The CPU and memory the Workload asks Kueue for: the size at create
    /// (ADM-172). `adm resize` changes the Pods, never these, because Kueue
    /// refuses changes to an admitted Workload's pod sets, so the queue's
    /// quota counts a resized agent at its create-time size. Absent on
    /// tickets stored before ADM-172; `set_workspace_size` fills them from
    /// the size before the first resize.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<String>,
    /// The Workload's name when it isn't `agent`: one that lost its node asks
    /// with a new Workload while the old one still exists (ADM-250).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workload: Option<String>,
}

impl QueueTicket {
    pub fn workload_name(&self) -> &str {
        self.workload.as_deref().unwrap_or(WORKLOAD_NAME)
    }

    /// The same place to wait, with a Workload of its own at `priority`.
    pub fn first_in_line(self, w: &Workspace, priority: i32, priority_from: String) -> Self {
        let unique = uuid::Uuid::new_v4().simple().to_string();
        Self {
            priority,
            priority_from,
            cpu: Some(w.cpu.clone()),
            memory: Some(w.memory.clone()),
            workload: Some(format!("{WORKLOAD_NAME}-{}", &unique[..8])),
            ..self
        }
    }
}

/// A coding agent's Tracker ticket key, e.g. `ADM-184`.
pub fn validate_ticket(ticket: &str) -> Result<()> {
    let (project, number) = ticket.split_once('-').unwrap_or(("", ""));
    ensure!(
        (2..=10).contains(&project.len())
            && project.starts_with(|c: char| c.is_ascii_alphabetic())
            && project.chars().all(|c| c.is_ascii_alphanumeric())
            && (1..=9).contains(&number.len())
            && number.chars().all(|c| c.is_ascii_digit()),
        "ticket must be a Tracker key like ADM-184, not {ticket:?}"
    );
    Ok(())
}

/// The lowercase project key of a ticket (`ADM-184` → `adm`).
fn project_of(ticket: &str) -> String {
    ticket
        .split_once('-')
        .map_or(ticket, |(project, _)| project)
        .to_ascii_lowercase()
}

/// Checks a queue setting's value; the stored form is the trimmed value.
pub fn setting_value(key: &str, value: &str) -> Result<String> {
    let value = value.trim();
    let dns_label = |text: &str| {
        !text.is_empty()
            && text.len() <= 63
            && text.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && text.ends_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
            && text
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.')
    };
    match key {
        QUEUE_CLUSTER_QUEUE => ensure!(
            dns_label(value),
            "{key} must be a Kueue ClusterQueue name (lowercase letters, digits, - and .), not {value:?}"
        ),
        QUEUE_SLOT_RESOURCE => {
            let name =
                value.rsplit_once('/').map_or(
                    value,
                    |(prefix, name)| {
                        if dns_label(prefix) { name } else { "" }
                    },
                );
            ensure!(
                !name.is_empty()
                    && name.len() <= 63
                    && name.starts_with(|c: char| c.is_ascii_alphanumeric())
                    && name.ends_with(|c: char| c.is_ascii_alphanumeric())
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b)),
                "{key} must be a Kubernetes resource name such as claude-slots or example.com/claude-slots, not {value:?}"
            )
        }
        QUEUE_SLOTS_PER_NODE => return crate::agent_slots::slots_per_node_setting(value),
        QUEUE_TRACKER_CONNECTOR => crate::connectors::validate_connector_name(value)?,
        _ => bail!("{key} is not a queue setting"),
    }
    Ok(value.to_owned())
}

/// The queue paces agents working tickets (ADM-197): a coding agent with a
/// manager bot (the lifecycle sets it on every create a bot sends) or a
/// ticket. Bots, workspaces with no agent, a person's own workspace and one
/// made with `--skip-queue` take no slot, also when they start after a stop.
pub fn takes_a_slot(w: &Workspace) -> bool {
    w.role == "coding"
        && w.agent_enabled
        && !w.skip_queue
        && (w.manager.is_some() || w.ticket.is_some())
}

/// Why a coding agent is outside the queue, for `adm status`.
fn outside_queue(workspace: &Value) -> Option<&'static str> {
    if workspace["role"] != "coding" || workspace["agent_enabled"] != true {
        None
    } else if workspace["skip_queue"] == true {
        Some("created with --skip-queue")
    } else if workspace["manager"].is_null() && workspace["ticket"].is_null() {
        Some("created with no ticket and no manager bot")
    } else {
        None
    }
}

/// A kubectl error that means the object, or Kueue's API itself, isn't there.
pub(crate) fn absent(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    text.contains("(NotFound)") || text.contains("the server doesn't have a resource type")
}

/// The queue this agent waits in, or `None` when the cluster has no Kueue or
/// no such ClusterQueue (the agent starts straight away). Any other kubectl
/// failure fails the create: guessing "no queue" would start agents past the
/// limit whenever the API server hiccups.
///
/// With it comes the ticket's own address, as Tracker gave it (ADM-265).
pub fn plan(cli: &Cli, w: &Workspace) -> Result<(Option<QueueTicket>, Option<String>)> {
    let settings = cli.store()?.installation_settings()?;
    let setting = |key: &str| -> Result<String> {
        settings
            .value(key)?
            .with_context(|| format!("setting {key} has no value"))
    };
    let cluster_queue = setting(QUEUE_CLUSTER_QUEUE)?;
    match kubectl(
        cli,
        &[
            "get",
            &format!("clusterqueues.{KUEUE_API}"),
            &cluster_queue,
            "-o",
            "name",
        ],
        None,
    ) {
        Ok(_) => {}
        Err(error) if absent(&error) => {
            eprintln!(
                "adm lifecycle: {} starts straight away: no Kueue ClusterQueue {cluster_queue} in the cluster",
                w.name
            );
            return Ok((None, None));
        }
        Err(error) => {
            return Err(error.context("check for the Kueue ClusterQueue coding agents wait in"));
        }
    }
    let project = w.ticket.as_deref().map(project_of);
    let weight_class = project
        .as_ref()
        .map(|project| format!("{PROJECT_WEIGHT_CLASS_PREFIX}{project}"));
    let (weight, weight_from) = match &weight_class {
        None => (1, "no ticket, so no project: weight 1".to_owned()),
        Some(class) => match kubectl(
            cli,
            &[
                "get",
                &format!("workloadpriorityclasses.{KUEUE_API}"),
                class,
                "-o",
                "json",
            ],
            None,
        ) {
            Ok(bytes) => {
                let value: Value = serde_json::from_slice(&bytes)?;
                let weight = value["value"]
                    .as_i64()
                    .and_then(|weight| i32::try_from(weight).ok())
                    .with_context(|| format!("WorkloadPriorityClass {class} has no value"))?;
                (weight, format!("project weight {weight} ({class})"))
            }
            Err(error) if absent(&error) => (
                1,
                format!("project weight 1 (no WorkloadPriorityClass {class})"),
            ),
            Err(error) => return Err(error.context(format!("read project weight {class}"))),
        },
    };
    let item = w
        .ticket
        .as_deref()
        .map(|ticket| {
            Ok::<_, anyhow::Error>(tracker_ticket(&setting(QUEUE_TRACKER_CONNECTOR)?, ticket))
        })
        .transpose()?;
    let ticket_url = item
        .as_ref()
        .and_then(|item| ticket_address(item.as_ref().ok()?));
    let (priority, priority_from) = match w.ticket.as_ref().zip(item) {
        None => (weight, weight_from),
        Some((ticket, item)) => match item.and_then(|item| ticket_priority(ticket, &item)) {
            Ok(level) if level == "urgent" => (URGENT_PRIORITY, format!("{ticket} is urgent")),
            Ok(level) => {
                let rank = match level.as_str() {
                    "high" => 4,
                    "medium" => 3,
                    "low" => 2,
                    _ => 1,
                };
                (
                    weight.saturating_mul(rank),
                    format!("{ticket} priority {level} (×{rank}) × {weight_from}"),
                )
            }
            Err(error) => {
                eprintln!(
                    "adm lifecycle: {} queues on its project weight: Tracker: {error:#}",
                    w.name
                );
                (
                    weight,
                    format!("{weight_from}; Tracker unavailable: {error:#}"),
                )
            }
        },
    };
    let queue = QueueTicket {
        cluster_queue,
        local_queue: project.unwrap_or_else(|| "agents".to_owned()),
        slot_resource: setting(QUEUE_SLOT_RESOURCE)?,
        priority,
        priority_from,
        cpu: Some(w.cpu.clone()),
        memory: Some(w.memory.clone()),
        workload: None,
    };
    Ok((Some(queue), ticket_url))
}

/// The LocalQueue and Workload a queued agent adds to its manifest.
pub fn manifest_items(w: &Workspace, queue: &QueueTicket) -> Vec<Value> {
    let labels = crate::workspaces::labels(w);
    vec![
        json!({"apiVersion":format!("{KUEUE_API}/v1beta2"),"kind":"LocalQueue",
            "metadata":{"name":queue.local_queue,"namespace":w.namespace,"labels":labels},
            "spec":{"clusterQueue":queue.cluster_queue}}),
        json!({"apiVersion":format!("{KUEUE_API}/v1beta2"),"kind":"Workload",
            "metadata":{"name":queue.workload_name(),"namespace":w.namespace,"labels":labels},
            "spec":{"queueName":queue.local_queue,"priority":queue.priority,"podSets":[{"name":"main","count":1,"template":{"spec":{
                "containers":[{"name":"workspace","image":WORKLOAD_IMAGE,"resources":{"requests":{
                    "cpu":queue.cpu.as_deref().unwrap_or(&w.cpu),"memory":queue.memory.as_deref().unwrap_or(&w.memory),(queue.slot_resource.as_str()):"1"}}}]}}}]}}),
    ]
}

pub(crate) fn condition(workload: &Value, kind: &str) -> Option<bool> {
    workload["status"]["conditions"]
        .as_array()?
        .iter()
        .find(|condition| condition["type"] == kind)
        .map(|condition| condition["status"] == "True")
}

fn workload_name(w: &Workspace) -> &str {
    w.queue
        .as_ref()
        .map_or(WORKLOAD_NAME, QueueTicket::workload_name)
}

fn workload(cli: &Cli, w: &Workspace) -> Result<Option<Value>> {
    match kubectl(
        cli,
        &[
            "get",
            &format!("workloads.{KUEUE_API}"),
            workload_name(w),
            "-n",
            &w.namespace,
            "-o",
            "json",
        ],
        None,
    ) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(error) if absent(&error) => Ok(None),
        Err(error) => Err(error.context("read the agent's Kueue Workload")),
    }
}

/// Whether Kueue has admitted this workspace's Workload.
pub fn admitted(cli: &Cli, w: &Workspace) -> Result<bool> {
    Ok(workload(cli, w)?.is_some_and(|workload| condition(&workload, "Admitted") == Some(true)))
}

/// After the Workload is applied: waits for Kueue's first answer (a slot, or
/// "waiting for quota"), then says whether the agent may start now. No answer
/// in time leaves it queued; the watcher starts it once Kueue admits it.
pub fn first_decision(cli: &Cli, w: &Workspace) -> Result<bool> {
    let waited = kubectl(
        cli,
        &[
            "wait",
            &format!("workloads.{KUEUE_API}/{}", workload_name(w)),
            "-n",
            &w.namespace,
            "--for=jsonpath={.status.conditions[?(@.type==\"QuotaReserved\")].type}=QuotaReserved",
            FIRST_DECISION_TIMEOUT,
        ],
        None,
    );
    if let Err(error) = waited {
        eprintln!(
            "adm lifecycle: {} is queued; Kueue has not answered yet: {error:#}",
            w.name
        );
        return Ok(false);
    }
    admitted(cli, w)
}

/// A queued agent's estimated place in its ClusterQueue's line.
struct PlaceInLine<'a> {
    namespace: &'a str,
    /// 1 is next.
    place: usize,
    /// How many wait in that ClusterQueue.
    waiting: usize,
}

/// Every Kueue Workload and LocalQueue in the cluster, not only ADM's: other
/// Workloads can wait in the same ClusterQueue.
fn workloads_and_local_queues(cli: &Cli) -> Result<Vec<Value>> {
    let bytes = crate::workspaces::kubectl_for_list(
        cli,
        &[
            "get",
            &format!("workloads.{KUEUE_API},localqueues.{KUEUE_API}"),
            "--all-namespaces",
            "-o",
            "json",
        ],
        None,
    )?;
    let mut list: Value = serde_json::from_slice(&bytes).context("decode Kueue's Workloads")?;
    match list["items"].take() {
        Value::Array(items) => Ok(items),
        _ => bail!("Kueue's Workload list has no items"),
    }
}

/// The agents waiting in a ClusterQueue, in the order Kueue tries them:
/// highest priority first, then oldest. An estimate: `BestEffortFIFO` starts
/// a smaller Workload ahead of one that does not fit yet. Worked out here
/// because Kueue's visibility API is an aggregated API, which breaks API
/// discovery while Kueue is down, so a cluster may leave it out (ADM-203).
/// Workspaces Kueue already gave a slot are absent (starting).
fn places_in_line<'a>(objects: &'a [Value], cluster_queue: &str) -> Vec<PlaceInLine<'a>> {
    let local_queues: std::collections::HashSet<_> = objects
        .iter()
        .filter(|object| {
            object["kind"] == "LocalQueue" && object["spec"]["clusterQueue"] == cluster_queue
        })
        .map(|queue| {
            (
                queue["metadata"]["namespace"].as_str(),
                queue["metadata"]["name"].as_str(),
            )
        })
        .collect();
    let mut line: Vec<_> = objects
        .iter()
        .filter(|object| {
            object["kind"] == "Workload"
                && local_queues.contains(&(
                    object["metadata"]["namespace"].as_str(),
                    object["spec"]["queueName"].as_str(),
                ))
                && object["spec"]["active"] != false
                && object["metadata"]["deletionTimestamp"].is_null()
                && condition(object, "QuotaReserved") != Some(true)
                && condition(object, "Finished") != Some(true)
        })
        .collect();
    // RFC 3339 times in UTC sort as text.
    line.sort_by_key(|workload| {
        (
            std::cmp::Reverse(workload["spec"]["priority"].as_i64().unwrap_or(0)),
            workload["metadata"]["creationTimestamp"].as_str(),
        )
    });
    let waiting = line.len();
    line.iter()
        .enumerate()
        .filter(|(_, workload)| {
            workload["metadata"]["labels"]["app.kubernetes.io/managed-by"] == "adm"
        })
        .filter_map(|(index, workload)| {
            Some(PlaceInLine {
                namespace: workload["metadata"]["namespace"].as_str()?,
                place: index + 1,
                waiting,
            })
        })
        .collect()
}

/// Sets the activity of every queued workspace in a listing to `queued`,
/// with its estimated place in line (or why it is unknown). One kubectl call,
/// and none while nothing is queued.
pub fn show_places_in_line(cli: &Cli, workspaces: &mut [Workspace]) {
    if !workspaces
        .iter()
        .any(|w| w.phase == QUEUED && w.queue.is_some())
    {
        return;
    }
    let objects = workloads_and_local_queues(cli);
    for workspace in workspaces.iter_mut().filter(|w| w.phase == QUEUED) {
        let Some(queue) = &workspace.queue else {
            continue;
        };
        let mut activity =
            json!({"status":QUEUED,"clusterQueue":queue.cluster_queue,"priority":queue.priority});
        match &objects {
            Ok(objects) => match places_in_line(objects, &queue.cluster_queue)
                .iter()
                .find(|entry| entry.namespace == workspace.namespace)
            {
                Some(entry) => {
                    activity["place"] = json!(entry.place);
                    activity["waiting"] = json!(entry.waiting);
                }
                None => activity["admitted"] = json!(true),
            },
            Err(error) => activity["error"] = json!(format!("place in line unknown: {error:#}")),
        }
        workspace.runtime_status = Some(json!({
            "podName":null,"nodeName":null,"podPhase":"Queued","ready":false,
            "activity":activity,"selectedModel":null,
        }));
    }
}

/// "queued ~2 of 5" (an estimate), or plain "queued" when the place is unknown.
pub fn describe_place(activity: &Value) -> String {
    match (activity["place"].as_u64(), activity["waiting"].as_u64()) {
        (Some(place), Some(waiting)) => format!("{QUEUED} ~{place} of {waiting}"),
        _ if activity["admitted"] == true => format!("{QUEUED} (admitted, starting)"),
        _ => QUEUED.to_owned(),
    }
}

/// `adm status` lines about the queue: the ticket, place in line, priority.
pub fn status_lines(workspace: &Value, activity: &Value) -> Vec<String> {
    let queue = &workspace["queue"];
    if queue.is_null() {
        let ticket = workspace["ticket"]
            .as_str()
            .map(|ticket| format!("Ticket: {ticket}"));
        let outside = outside_queue(workspace).map(|why| {
            format!("Agent queue: outside it, holds no slot and never waits for one ({why})")
        });
        return ticket.into_iter().chain(outside).collect();
    }
    let ticket = workspace["ticket"].as_str().unwrap_or("none");
    let mut lines = Vec::new();
    if workspace["phase"] == QUEUED {
        let place = match (activity["place"].as_u64(), activity["waiting"].as_u64()) {
            (Some(place), Some(waiting)) => format!("estimated place {place} of {waiting} waiting"),
            _ if activity["admitted"] == true => "admitted, starting".to_owned(),
            _ => activity["error"]
                .as_str()
                .unwrap_or("place in line unknown")
                .to_owned(),
        };
        lines.push(format!(
            "Queued: waiting for a slot in Kueue ClusterQueue {} ({place}); it starts by itself when admitted",
            queue["clusterQueue"].as_str().unwrap_or("?")
        ));
    }
    lines.extend(crate::lost_agents::status_line(workspace));
    lines.push(format!(
        "Queue: ticket {ticket}, LocalQueue {}, priority {} ({})",
        queue["localQueue"].as_str().unwrap_or("?"),
        queue["priority"],
        queue["priorityFrom"].as_str().unwrap_or("?")
    ));
    lines
}

// --- Tracker (read only) ---------------------------------------------------

/// The ticket, from Tracker's `get_item`, through the installation MCP
/// connector `connector`.
fn tracker_ticket(connector: &str, ticket: &str) -> Result<Value> {
    let (status, catalog) = crate::provider_auth_routes::proxy_provider_auth(
        &reqwest::Method::POST,
        "/v1/runtime/connectors/catalog",
        b"{}",
    )?;
    ensure!(status == 200, "MCP connector catalog answered {status}");
    let url = catalog
        .as_array()
        .into_iter()
        .flatten()
        .find(|entry| entry["name"] == connector)
        .and_then(|entry| entry["url"].as_str())
        .with_context(|| format!("no MCP connector {connector} (adm mcp add {connector} URL)"))?
        .to_owned();
    let (status, token) = crate::provider_auth_routes::proxy_provider_auth(
        &reqwest::Method::POST,
        "/v1/runtime/connectors/token",
        &serde_json::to_vec(&json!({"name":connector}))?,
    )?;
    ensure!(
        status == 200,
        "MCP connector {connector} token: {status} {token}"
    );
    let token = token["accessToken"]
        .as_str()
        .context("MCP connector token response has no accessToken")?;
    mcp_tool_call(&url, token, "get_item", json!({"key":ticket}))
}

/// `urgent`, `high`, `medium`, `low` or `none`.
fn ticket_priority(ticket: &str, item: &Value) -> Result<String> {
    let priority = item["priority"].as_str().with_context(|| {
        format!(
            "get_item's answer for {ticket} has no priority: {}",
            quoted_start(&item.to_string())
        )
    })?;
    Ok(priority.to_owned())
}

/// The ticket's page, for `adm list` to link to. It ends up in a terminal's
/// escape sequence, so only an https address, as the URL parser writes it:
/// with no control characters or spaces.
fn ticket_address(item: &Value) -> Option<String> {
    let url = reqwest::Url::parse(item["url"].as_str()?).ok()?;
    (url.scheme() == "https" && url.as_str().len() <= 2000).then(|| url.into())
}

/// One MCP tool call over streamable HTTP: initialize, then `tools/call`;
/// returns the tool's data (`tool_data`).
fn mcp_tool_call(url: &str, token: &str, tool: &str, arguments: Value) -> Result<Value> {
    let client = reqwest::blocking::Client::builder()
        .timeout(TRACKER_TIMEOUT)
        .build()?;
    let post = |session: Option<&str>, body: Value| -> Result<(Option<String>, Option<Value>)> {
        let mut request = client
            .post(url)
            .bearer_auth(token)
            .header("accept", "application/json, text/event-stream")
            .json(&body);
        if let Some(session) = session {
            request = request
                .header("mcp-session-id", session)
                .header("mcp-protocol-version", "2025-06-18");
        }
        let response = request.send()?;
        let status = response.status();
        let session = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let event_stream = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.starts_with("text/event-stream"));
        let text = response.text()?;
        ensure!(
            status.is_success(),
            "{url} answered {status}: {}",
            text.chars().take(300).collect::<String>()
        );
        if body.get("id").is_none() {
            return Ok((session, None));
        }
        let message = if event_stream {
            text.lines()
                .filter_map(|line| line.strip_prefix("data:"))
                .filter_map(|data| serde_json::from_str::<Value>(data.trim()).ok())
                .find(|message| message["id"] == body["id"])
                .context("no answer in the MCP event stream")?
        } else {
            serde_json::from_str(&text).context("decode MCP answer")?
        };
        if let Some(error) = message.get("error") {
            bail!("MCP error: {error}");
        }
        Ok((session, Some(message["result"].clone())))
    };
    let (session, _) = post(
        None,
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-06-18","capabilities":{},
            "clientInfo":{"name":"adm-lifecycle","version":env!("CARGO_PKG_VERSION")}}}),
    )?;
    post(
        session.as_deref(),
        json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
    )?;
    let (_, result) = post(
        session.as_deref(),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":tool,"arguments":arguments}}),
    )?;
    tool_data(tool, &result.context("MCP tools/call had no result")?)
}

/// The data in a tool's result: `structuredContent` when it has it (Tracker,
/// whose text is for reading), otherwise its text parsed as JSON.
fn tool_data(tool: &str, result: &Value) -> Result<Value> {
    let text = result["content"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|content| content["text"].as_str())
        .unwrap_or_default();
    ensure!(result["isError"] != true, "{tool}: {text}");
    if result["structuredContent"].is_object() {
        return Ok(result["structuredContent"].clone());
    }
    serde_json::from_str(text).map_err(|_| {
        anyhow::anyhow!(
            "{tool} answered neither structuredContent nor JSON text: {}",
            quoted_start(text)
        )
    })
}

/// The start of an answer that could not be used, quoted on one line.
fn quoted_start(text: &str) -> String {
    format!("{:?}", text.chars().take(200).collect::<String>())
}

// --- Admission watcher -------------------------------------------------------

/// Frees a destroyed agent's slot before its namespace goes. Kueue offers a
/// freed slot to the agents waiting only if the deleted Workload's LocalQueue
/// still exists (`QueueAssociatedInadmissibleWorkloadsAfter` in Kueue
/// v0.21.1), and a namespace deletion removes the LocalQueue and the Workload
/// in no fixed order: when the LocalQueue went first, the line never moved.
/// Bounded and event-based (`kubectl delete --wait --timeout`); a failure is
/// logged and the destroy goes on. A Workload still pending holds no quota,
/// so deleting it frees nothing.
pub fn release_slot(cli: &Cli, w: &Workspace) {
    match free_slot(cli, w) {
        Ok(()) => {}
        // The destroy goes on: a half-destroyed workspace would be worse
        // than a line that waits for Kueue's next change.
        Err(error) => eprintln!(
            "adm lifecycle: {}: could not free its Kueue slot before deleting its namespace; deleting the namespace anyway, and Kueue may not give the slot to the next agent until its queue changes again: {error:#}",
            w.name
        ),
    }
}

/// Deletes the agent's Workload, which frees its slot. A stop fails when this
/// does: a stopped agent must hold none (ADM-68).
pub fn free_slot(cli: &Cli, w: &Workspace) -> Result<()> {
    let mut names = vec![workload_name(w).to_owned()];
    // One that lost its node may still have the Workload it had there.
    names.extend(
        w.lost_node
            .as_ref()
            .and_then(|lost| lost.old_workload.clone()),
    );
    retried(cli, || delete_workloads(cli, w, &names))
}

pub fn delete_workloads(cli: &Cli, w: &Workspace, names: &[String]) -> Result<()> {
    let kind = format!("workloads.{KUEUE_API}");
    let mut arguments = vec!["delete", &kind];
    arguments.extend(names.iter().map(String::as_str));
    arguments.extend([
        "-n",
        &w.namespace,
        "--ignore-not-found=true",
        "--wait=true",
        "--timeout=120s",
    ]);
    match kubectl(cli, &arguments, None) {
        Ok(_) => Ok(()),
        // Kueue itself was removed: there is no line to move.
        Err(error) if absent(&error) => {
            eprintln!(
                "adm lifecycle: {} held a Kueue slot, but Kueue is gone from the cluster: nothing to free",
                w.name
            );
            Ok(())
        }
        Err(error) => Err(error.context("delete the agent's Kueue Workload")),
    }
}

static QUEUE_SIGNAL: (Mutex<u64>, Condvar) = (Mutex::new(0), Condvar::new());

/// A workspace was just queued: make sure the watcher is watching.
pub fn notify_queued() {
    let mut generation = QUEUE_SIGNAL.0.lock().unwrap_or_else(|p| p.into_inner());
    *generation = generation.wrapping_add(1);
    QUEUE_SIGNAL.1.notify_all();
}

/// How long a write is tried again while Kueue or the Kubernetes API is away.
const LONGEST_RETRY: Duration = Duration::from_secs(5 * 60);

/// Runs a write to Kueue until it goes through. Kueue checks every write to a
/// Workload in a webhook, and for about a minute after a node dies, some of
/// those calls still go to the replica that was on it and fail (ADM-250).
/// Every other error is final.
pub(crate) fn retried(cli: &Cli, write: impl Fn() -> Result<()>) -> Result<()> {
    let started = Instant::now();
    loop {
        let error = match write() {
            Err(error)
                if (format!("{error:#}").contains("failed calling webhook")
                    || crate::pod_wait::unreachable(&error))
                    && started.elapsed() < LONGEST_RETRY =>
            {
                error
            }
            outcome => return outcome,
        };
        eprintln!("adm lifecycle: Kueue took no write, trying again: {error:#}");
        crate::lifecycle::ensure_operation_current(cli)?;
        if let Some(operation) = &cli.lifecycle_operation_id {
            cli.store()?
                .show_lifecycle_stage(operation, "waiting for Kueue to answer")?;
        }
        thread::sleep(Duration::from_secs(2));
    }
}

fn queued_workspaces(cli: &Cli) -> Result<Vec<Workspace>> {
    Ok(cli
        .store()?
        .list(false)?
        .into_iter()
        .filter(|w| w.phase == QUEUED)
        .collect())
}

/// Runs `watch` on a thread for as long as the lifecycle lives.
pub(crate) fn keep_watching(what: &'static str, watch: impl Fn() -> Result<()> + Send + 'static) {
    thread::spawn(move || {
        let mut backoff = Duration::from_secs(1);
        loop {
            let started = Instant::now();
            if let Err(error) = watch() {
                eprintln!("adm lifecycle: watching {what} failed: {error:#}");
                // A watch that fails at once (Kueue removed under queued
                // agents, RBAC) is retried with backoff, not in a hot loop.
                backoff = if started.elapsed() > Duration::from_secs(60) {
                    Duration::from_secs(1)
                } else {
                    (backoff * 2).min(Duration::from_secs(60))
                };
                let guard = QUEUE_SIGNAL.0.lock().unwrap_or_else(|p| p.into_inner());
                let _ = QUEUE_SIGNAL.1.wait_timeout(guard, backoff);
            }
        }
    });
}

/// Waits, with no kubectl running, until there is a workspace like this.
/// `notify_queued` has it look again.
pub(crate) fn wait_for_workspace(cli: &Cli, wanted: impl Fn(&Workspace) -> bool) -> Result<()> {
    loop {
        let generation = *QUEUE_SIGNAL.0.lock().unwrap_or_else(|p| p.into_inner());
        if cli.store()?.list(false)?.iter().any(&wanted) {
            return Ok(());
        }
        let guard = QUEUE_SIGNAL.0.lock().unwrap_or_else(|p| p.into_inner());
        if *guard == generation {
            drop(
                QUEUE_SIGNAL
                    .1
                    .wait(guard)
                    .unwrap_or_else(|p| p.into_inner()),
            );
        }
    }
}

/// Calls `on_event` with each watch event of `resource` in every namespace,
/// until it says to stop (`false`) or the API server ends the watch. What is
/// there already comes first, so nothing from before the watch is missed.
pub(crate) fn watch(
    cli: &Cli,
    resource: &[&str],
    on_event: impl Fn(&Value) -> Result<bool>,
) -> Result<()> {
    cli.check_lifecycle_fence()?;
    let mut child = cli
        .kubectl_command()?
        .arg("get")
        .args(resource)
        .args([
            "--all-namespaces",
            "--watch",
            "--output-watch-events",
            "-o",
            "json",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        // Its errors go to the lifecycle log.
        .stderr(Stdio::inherit())
        .spawn()
        .with_context(|| format!("start kubectl to watch {}", resource[0]))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let outcome = (|| -> Result<bool> {
        for event in serde_json::Deserializer::from_reader(stdout).into_iter::<Value>() {
            if !on_event(&event.context("decode a watch event")?)? {
                return Ok(false);
            }
        }
        Ok(true)
    })();
    let _ = child.kill();
    let status = child.wait()?;
    if outcome? && !status.success() {
        bail!("kubectl watch of {} ended with {status}", resource[0]);
    }
    Ok(())
}

/// Starts the lifecycle's one admission watcher: while any workspace is queued
/// it watches ADM's Kueue Workloads and sends the create operation of each one
/// Kueue admits to the workers. Idle (no kubectl) while nothing is queued.
pub fn spawn_admission_watcher(cli: Cli, wake: Sender<String>) {
    keep_watching("Kueue admissions", move || {
        wait_for_workspace(&cli, |w| w.phase == QUEUED)?;
        watch(
            &cli,
            &[
                &format!("workloads.{KUEUE_API}"),
                "-l",
                "app.kubernetes.io/managed-by=adm",
            ],
            |event| {
                let object = &event["object"];
                if event["type"] != "DELETED" && condition(object, "Admitted") == Some(true) {
                    let id = object["metadata"]["labels"]["adm.dev/workspace-id"]
                        .as_str()
                        .unwrap_or("");
                    // Not the Workload an agent still has from its dead node:
                    // its start is under way already (ADM-250).
                    if let Some(w) = queued_workspaces(&cli)?
                        .into_iter()
                        .find(|w| w.id == id && !crate::lost_agents::is_leaving(w))
                    {
                        // Its create, or the starts since it was stopped (ADM-68).
                        for operation in cli.store()?.queued_operations(&w.id)? {
                            eprintln!(
                                "adm lifecycle: Kueue admitted {} ({}); starting it (operation {operation})",
                                w.name, w.id
                            );
                            let _ = wake.send(operation);
                        }
                    }
                }
                Ok(!queued_workspaces(&cli)?.is_empty())
            },
        )
    });
}
