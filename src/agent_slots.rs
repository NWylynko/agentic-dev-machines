//! How many coding agents may run at once: `queue-slots-per-node` for each
//! live node (ADM-250).
//!
//! The number lives in one Kueue `Cohort`, which the cluster's ClusterQueue
//! borrows its slots from (`cohortName`, with none of its own). Three parties
//! share it, each with its own part:
//! - `adm setup` and `adm update` create it. RBAC can't limit a create to one
//!   name, so nothing in the cluster may.
//! - The lifecycle writes the settings on it, as annotations.
//! - `adm-failover` writes the quota, from those annotations and the nodes. It
//!   must work while the lifecycle is down, so it reads nothing else.
//!
//! A lower number stops nobody: Kueue admits no new agent until enough have
//! ended. With no Kueue there is no Cohort, and nothing here does anything.

use crate::{
    Cli,
    agent_queue::{QUEUE_CLUSTER_QUEUE, QUEUE_SLOT_RESOURCE, QUEUE_SLOTS_PER_NODE, absent},
    cluster::answered,
    failover::REQUEST_TIMEOUT,
    workspaces::kubectl,
};
use anyhow::{Context, Result, bail};
use k8s_openapi::api::core::v1::Node;
use kube::{
    Api, Client, ResourceExt,
    api::{DynamicObject, Patch, PatchParams},
};
use serde_json::{Value, json};

/// ADM's own Cohort. The RBAC rules in control-plane.yaml name it too.
pub const COHORT: &str = "adm-coding-agents";
const COHORTS: &str = "cohorts.kueue.x-k8s.io";
/// The ResourceFlavor the ClusterQueue's slots must have as well: Kueue lends
/// quota only within one flavor.
const FLAVOR: &str = "default-flavor";
const SLOTS_PER_NODE: &str = "adm.dev/slots-per-node";
const SLOT_RESOURCE: &str = "adm.dev/slot-resource";
/// Which nodes the number was counted from, each with its last change.
const COUNTED_NODES: &str = "adm.dev/counted-nodes";
/// So that a replica cut off from the API gives up on a write.
const WRITE_TIMEOUT: &str = "--request-timeout=10s";

pub enum Cohort {
    NoKueue,
    Missing,
    Present(Value),
}

pub fn read(cli: &Cli) -> Result<Cohort> {
    match kubectl(
        cli,
        &["get", COHORTS, COHORT, "--ignore-not-found", "-o", "json"],
        None,
    ) {
        Ok(bytes) if bytes.trim_ascii().is_empty() => Ok(Cohort::Missing),
        Ok(bytes) => Ok(Cohort::Present(
            serde_json::from_slice(&bytes).context("decode the agent slots' Cohort")?,
        )),
        Err(error) if absent(&error) => Ok(Cohort::NoKueue),
        Err(error) => Err(error.context("read the agent slots' Cohort")),
    }
}

/// Checks `queue-slots-per-node`; the stored form has no leading zeros.
pub fn slots_per_node_setting(value: &str) -> Result<String> {
    match value.trim().parse::<u32>() {
        Ok(slots @ 1..=100) => Ok(slots.to_string()),
        _ => bail!("{QUEUE_SLOTS_PER_NODE} must be a whole number from 1 to 100, not {value:?}"),
    }
}

fn settings_annotations(slots_per_node: &str, slot_resource: &str) -> Value {
    json!({SLOTS_PER_NODE:slots_per_node,SLOT_RESOURCE:slot_resource})
}

fn patch(cli: &Cli, patch: &Value) -> Result<()> {
    kubectl(
        cli,
        &[
            "patch",
            COHORTS,
            COHORT,
            "--type=merge",
            WRITE_TIMEOUT,
            "-p",
            &patch.to_string(),
        ],
        None,
    )
    .map(|_| ())
}

/// `adm setup` and `adm update`, once the lifecycle answers: creates the
/// Cohort if the cluster has Kueue, or brings its settings up to date. It
/// starts with 0 slots; `adm-failover` counts the nodes within seconds.
pub fn install(connected: &Cli) -> Result<()> {
    let cohort = read(connected)?;
    if matches!(cohort, Cohort::NoKueue) {
        return Ok(());
    }
    let setting = |key: &str| -> Result<String> {
        crate::settings::client_value(connected, key)?
            .with_context(|| format!("setting {key} has no value"))
    };
    let resource = setting(QUEUE_SLOT_RESOURCE)?;
    let annotations = settings_annotations(&setting(QUEUE_SLOTS_PER_NODE)?, &resource);
    if let Cohort::Present(_) = cohort {
        return patch(connected, &json!({"metadata":{"annotations":annotations}}))
            .context("update the agent slots' Cohort");
    }
    eprintln!("adm: creating Kueue Cohort {COHORT}, which holds the coding agents' slots");
    let cohort = json!({
        "apiVersion":"kueue.x-k8s.io/v1beta2","kind":"Cohort",
        "metadata":{"name":COHORT,"labels":{"app.kubernetes.io/managed-by":"adm"},"annotations":annotations},
        "spec":{"resourceGroups":quota(&resource, 0)},
    });
    kubectl(
        connected,
        &["create", "-f", "-"],
        Some(&serde_json::to_vec(&cohort)?),
    )
    .context("create the agent slots' Cohort; without it no coding agent gets a slot from it. Run this again once Kueue answers")?;
    Ok(())
}

/// The lifecycle, after one of the settings changed.
pub fn settings_changed(cli: &Cli) -> Result<()> {
    let settings = cli.store()?.installation_settings()?;
    let setting = |key: &str| -> Result<String> {
        settings
            .value(key)?
            .with_context(|| format!("setting {key} has no value"))
    };
    if let Cohort::Present(_) = read(cli)? {
        patch(
            cli,
            &json!({"metadata":{"annotations":settings_annotations(
                &setting(QUEUE_SLOTS_PER_NODE)?,
                &setting(QUEUE_SLOT_RESOURCE)?,
            )}}),
        )
        .context("the setting is stored, but Kueue's Cohort doesn't have it yet; set it again")?;
    }
    Ok(())
}

fn quota(resource: &str, slots: usize) -> Value {
    json!([{"coveredResources":[resource],"flavors":[{"name":FLAVOR,"resources":[{"name":resource,"nominalQuota":slots.to_string()}]}]}])
}

/// The slots in the Cohort now; `None` when it isn't as ADM writes it.
fn slots(cohort: &Value, resource: &str) -> Option<usize> {
    let flavor = &cohort["spec"]["resourceGroups"][0]["flavors"][0];
    let quota = &flavor["resources"][0];
    if flavor["name"] != FLAVOR || quota["name"] != resource {
        return None;
    }
    quota["nominalQuota"].as_str()?.parse().ok()
}

fn annotation<'a>(cohort: &'a Value, name: &str) -> Option<&'a str> {
    cohort["metadata"]["annotations"][name].as_str()
}

/// `live`, `cordoned` or `down`, and since when its Ready condition says so.
fn node_state(node: &Node) -> (&'static str, String) {
    let ready = crate::failover::ready_condition(node);
    let state = if ready.is_none_or(|ready| ready.status != "True") {
        "down"
    } else if node.spec.as_ref().and_then(|spec| spec.unschedulable) == Some(true) {
        "cordoned"
    } else {
        "live"
    };
    let since = ready.and_then(|ready| ready.last_transition_time.as_ref());
    (state, since.map_or("?".into(), |since| since.0.to_string()))
}

fn cohorts(client: &Client) -> Api<DynamicObject> {
    Api::all_with(client.clone(), &crate::cluster::kueue("Cohort"))
}

/// `adm-failover`'s read. `None` without Kueue too: it has nothing to do then.
pub async fn current(client: &Client) -> Result<Option<Value>> {
    let cohort = answered(REQUEST_TIMEOUT, cohorts(client).get_opt(COHORT))
        .await
        .context("read the agent slots' Cohort")?;
    Ok(cohort.map(serde_json::to_value).transpose()?)
}

/// `adm-failover`: sets the slots to the number per node for each node that is
/// Ready and not cordoned. `nodes` must have been read after `cohort`.
///
/// No lock between the two replicas. A write names the version of the Cohort
/// it read, and the Cohort also says which nodes were counted, each with its
/// last change. So any change of a node is a write, even one that leaves the
/// number alone, and a replica that was cut off can't put back a number it
/// worked out before that change: Kubernetes refuses it as a conflict.
///
/// `waiting` agents keep their slot while they wait for the dead node that
/// holds their files (ADM-295). Each adds one, or it would take the slot of an
/// agent on a live node.
pub async fn follow_nodes(
    client: &Client,
    cohort: &Value,
    nodes: &[Node],
    waiting: usize,
) -> Result<()> {
    let setting = |name: &str| {
        annotation(cohort, name).with_context(|| {
            format!("Cohort {COHORT} has no annotation {name}; run adm update to put it back")
        })
    };
    let per_node: usize = setting(SLOTS_PER_NODE)?
        .parse()
        .with_context(|| format!("annotation {SLOTS_PER_NODE} of Cohort {COHORT}"))?;
    let resource = setting(SLOT_RESOURCE)?;
    let mut counted: Vec<(String, &str, String)> = nodes
        .iter()
        .map(|node| {
            let (state, since) = node_state(node);
            (node.name_any(), state, since)
        })
        .collect();
    counted.sort_unstable();
    let live = counted
        .iter()
        .filter(|(_, state, _)| *state == "live")
        .count();
    let wanted = per_node * live + waiting;
    let mut counted = counted
        .iter()
        .map(|(name, state, since)| format!("{name} {state} since {since}"))
        .collect::<Vec<_>>()
        .join(", ");
    if waiting > 0 {
        counted += &format!(", and {waiting} agents that wait for a down node");
    }
    let before = slots(cohort, resource);
    if before == Some(wanted) && annotation(cohort, COUNTED_NODES) == Some(&counted) {
        return Ok(());
    }
    let patch = Patch::Merge(json!({
        "metadata":{
            "resourceVersion":cohort["metadata"]["resourceVersion"],
            "annotations":{COUNTED_NODES:counted},
        },
        "spec":{"resourceGroups":quota(resource, wanted)},
    }));
    answered(
        REQUEST_TIMEOUT,
        cohorts(client).patch(COHORT, &PatchParams::default(), &patch),
    )
    .await?;
    if before != Some(wanted) {
        eprintln!(
            "adm failover: {wanted} agent slots, {per_node} for each of {live} live nodes ({counted})"
        );
    }
    Ok(())
}

/// `adm doctor`: the slots, and what keeps agents from getting them. Null when
/// the cluster has no Kueue, or no queue for coding agents.
pub fn report(cli: &Cli) -> Value {
    let inspect = || -> Result<Value> {
        let cohort = read(cli)?;
        if matches!(cohort, Cohort::NoKueue) {
            return Ok(Value::Null);
        }
        let queue_name = crate::settings::client_value(cli, QUEUE_CLUSTER_QUEUE)?
            .with_context(|| format!("setting {QUEUE_CLUSTER_QUEUE} has no value"))?;
        let queue: Value = match kubectl(
            cli,
            &[
                "get",
                "clusterqueues.kueue.x-k8s.io",
                &queue_name,
                "--ignore-not-found",
                "-o",
                "json",
            ],
            None,
        )? {
            bytes if bytes.trim_ascii().is_empty() => return Ok(Value::Null),
            bytes => serde_json::from_slice(&bytes).context("decode the agents' ClusterQueue")?,
        };
        let joined = queue["spec"]["cohortName"] == COHORT;
        let Cohort::Present(cohort) = cohort else {
            return Ok(json!({"status":"warning","problem":format!(
                "Kueue Cohort {COHORT} is missing, so the slots don't follow the live nodes{}. Run adm update to create it",
                if joined { " and no new agent gets one" } else { "" }
            )}));
        };
        let slots =
            annotation(&cohort, SLOT_RESOURCE).and_then(|resource| slots(&cohort, resource));
        let problem = (!joined).then(|| {
            format!("ClusterQueue {queue_name} doesn't use them: it is not in Cohort {COHORT} (see docs/operations.md, Slots per live node)")
        });
        Ok(json!({
            "status":if joined { "ok" } else { "warning" },
            "slots":slots,
            "perNode":annotation(&cohort, SLOTS_PER_NODE),
            "nodes":annotation(&cohort, COUNTED_NODES),
            "problem":problem,
        }))
    };
    inspect().unwrap_or_else(|error| json!({"status":"unavailable","error":format!("{error:#}")}))
}

pub fn print_report(report: &Value) {
    if report.is_null() {
        return;
    }
    println!("Agent slots:");
    if let Some(error) = report["error"].as_str() {
        println!("  couldn't check: {error}");
        return;
    }
    if let Some(slots) = report["slots"].as_u64() {
        println!(
            "  {slots}, {} for each live node ({})",
            report["perNode"].as_str().unwrap_or("?"),
            report["nodes"].as_str().unwrap_or("nodes not counted yet")
        );
    }
    if let Some(problem) = report["problem"].as_str() {
        println!("  Warning: {problem}");
    }
}
