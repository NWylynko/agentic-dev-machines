//! A dead node's agents go back in Kueue's line, ahead of everyone, and carry
//! on by themselves once they have a slot (ADM-250). Only agents that hold a
//! slot (`agent_queue::takes_a_slot`); everything else on the node restarts on
//! another one at once, as before.
//!
//! Two parties, and the agent's `workspace` Deployment between them, so that
//! either can crash at any point:
//! 1. `adm-failover` scales the Deployment to 0 and marks it, in one patch,
//!    and only then deletes the dead node's Pods (`give_up_node`). It works
//!    without the lifecycle, which may have been on that node.
//! 2. The lifecycle sees the mark, now or when it is back. In one transaction
//!    the workspace becomes `queued` with a start (`requeue_lost_agent`), and
//!    from there the start is what brings it back (`back_in_line`): a new
//!    Workload first in line, then the old one, and its slot, go.
//!
//! The runner is never drained: that would mark its turn as ended, and the
//! agent would not carry on (ADM-180).

use crate::{
    Cli,
    agent_queue::{self, LOST_NODE_PRIORITY, QUEUED},
    cluster::answered,
    failover::REQUEST_TIMEOUT,
    lifecycle::OperationRequest,
    workspace_power::{self, STARTING, STOPPING},
    workspaces::{Workspace, WorkspaceStore, kubectl, lifecycle_stage},
};
use anyhow::{Context, Result, ensure};
use k8s_openapi::api::{
    apps::v1::Deployment,
    core::v1::{Namespace, Node, Pod},
};
use kube::{
    Api, Client, ResourceExt,
    api::{DynamicObject, ListParams, Patch, PatchParams},
};
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::mpsc::Sender};

pub(crate) const LOST_LABEL: &str = "adm.dev/node-lost";
/// Its value is the node's name, which can be too long for a label.
const LOST_NODE: &str = "adm.dev/lost-node";

/// The node a workspace was on when it died; kept until it is ready again.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct LostNode {
    pub node: String,
    pub since: u64,
    /// The Workload that still holds the slot it had there. `None` once that
    /// is gone and the workspace waits like any other queued one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_workload: Option<String>,
}

/// Whether the workspace still has to give up what it had on the dead node.
pub fn is_leaving(w: &Workspace) -> bool {
    w.lost_node
        .as_ref()
        .is_some_and(|lost| lost.old_workload.is_some())
}

pub fn ensure_not_leaving(cli: &Cli, workspace_id: &str) -> Result<()> {
    let w = cli.store()?.find(workspace_id)?;
    ensure!(!is_leaving(&w), "the node of {} died", w.name);
    Ok(())
}

// --- adm-failover ---------------------------------------------------------------

/// The namespaces of the agents that hold a slot.
pub async fn slot_holders(client: &Client) -> Result<HashSet<String>> {
    let workloads: Api<DynamicObject> =
        Api::all_with(client.clone(), &crate::cluster::kueue("Workload"));
    let ours = ListParams::default().labels("app.kubernetes.io/managed-by=adm");
    let workloads = answered(REQUEST_TIMEOUT, workloads.list(&ours))
        .await
        .context("list Kueue's Workloads")?;
    Ok(workloads
        .into_iter()
        .filter(|workload| agent_queue::condition(&workload.data, "Admitted") == Some(true))
        .filter_map(|workload| workload.namespace())
        .collect())
}

/// Whether the workspace is meant to have a Pod: not stopped, nor destroyed.
pub async fn should_run(client: &Client, namespace: &str) -> Result<bool> {
    // Kubernetes deletes the Pods of such a namespace first. Its Deployment
    // stays as it was until they are gone, so that doesn't tell.
    let namespaces: Api<Namespace> = Api::all(client.clone());
    let found = answered(REQUEST_TIMEOUT, namespaces.get_opt(namespace)).await?;
    if found.is_none_or(|found| found.metadata.deletion_timestamp.is_some()) {
        return Ok(false);
    }
    let deployments: Api<Deployment> = Api::namespaced(client.clone(), namespace);
    let deployment = answered(REQUEST_TIMEOUT, deployments.get_opt("workspace")).await?;
    Ok(deployment.is_some_and(|deployment| {
        deployment.metadata.deletion_timestamp.is_none()
            && deployment.spec.and_then(|spec| spec.replicas) != Some(0)
    }))
}

/// Scales the agent of `pod` to 0 and marks it lost, before its Pods go.
///
/// The Deployment is read first, then the Pod and its node once more, and the
/// patch names the version of the Deployment that was read. So a replica that
/// was cut off for a while can't stop an agent that already runs elsewhere:
/// starting it changed its Deployment.
pub async fn give_up_node(
    client: &Client,
    pod: &Pod,
    is_down: impl Fn(&Node) -> bool,
) -> Result<()> {
    let namespace = pod.namespace().context("Pod has no namespace")?;
    let name = pod.name_any();
    let node = pod
        .spec
        .as_ref()
        .and_then(|spec| spec.node_name.as_deref())
        .context("Pod has no node")?;
    let deployments: Api<Deployment> = Api::namespaced(client.clone(), &namespace);
    let pods: Api<Pod> = Api::namespaced(client.clone(), &namespace);
    let nodes: Api<Node> = Api::all(client.clone());
    let Some(deployment) = answered(REQUEST_TIMEOUT, deployments.get_opt("workspace")).await?
    else {
        return Ok(()); // Its workspace is being destroyed.
    };
    let Some(current) = answered(REQUEST_TIMEOUT, pods.get_opt(&name)).await? else {
        return Ok(()); // The other replica was faster.
    };
    ensure!(
        current.uid() == pod.uid()
            && answered(REQUEST_TIMEOUT, nodes.get_opt(node))
                .await?
                .is_none_or(|node| is_down(&node)),
        "node {node} is back, or Pod {namespace}/{name} was replaced"
    );
    if deployment.spec.as_ref().and_then(|spec| spec.replicas) == Some(0) {
        return Ok(()); // Given up already, or stopped.
    }
    let patch = Patch::Merge(json!({
        "metadata":{
            "resourceVersion":deployment.resource_version(),
            "labels":{LOST_LABEL:"true"},
            "annotations":{LOST_NODE:node},
        },
        "spec":{"replicas":0},
    }));
    answered(
        REQUEST_TIMEOUT,
        deployments.patch("workspace", &PatchParams::default(), &patch),
    )
    .await?;
    eprintln!(
        "adm failover: {namespace} lost its node {node}: scaled to 0, to wait for a slot at the front of the line"
    );
    Ok(())
}

// --- The lifecycle: seeing the mark ------------------------------------------------

/// Watches for marked Deployments while any agent holds a slot. The watch
/// lists what is there first, so a mark set while the lifecycle was down is
/// seen too.
pub fn spawn_lost_agent_watcher(cli: Cli, wake: Sender<String>) {
    agent_queue::keep_watching("agents of dead nodes", move || {
        agent_queue::wait_for_workspace(&cli, |w| w.queue.is_some())?;
        agent_queue::watch(
            &cli,
            &["deployments.apps", "-l", &format!("{LOST_LABEL}=true")],
            |event| {
                let deployment = &event["object"];
                // Marked and at 0: one that runs has been started again since.
                if event["type"] != "DELETED"
                    && deployment["spec"]["replicas"] == 0
                    && let Some(id) =
                        deployment["metadata"]["labels"]["adm.dev/workspace-id"].as_str()
                {
                    let node = deployment["metadata"]["annotations"][LOST_NODE]
                        .as_str()
                        .unwrap_or("unknown");
                    lost(&cli, &wake, id, node)?;
                }
                Ok(true)
            },
        )
    });
}

fn lost(cli: &Cli, wake: &Sender<String>, workspace_id: &str, node: &str) -> Result<()> {
    let mut store = cli.store()?;
    let Some((w, operation)) = store.requeue_lost_agent(workspace_id, node)? else {
        return Ok(());
    };
    match operation {
        Some(operation) => {
            eprintln!(
                "adm lifecycle: {} ({}) lost its node {node}: putting it at the front of the line (operation {operation})",
                w.name, w.id
            );
            let _ = wake.send(operation);
        }
        None => eprintln!(
            "adm lifecycle: {} ({}) lost its node {node} while it was being stopped: finishing the stop",
            w.name, w.id
        ),
    }
    workspace_power::end_drain(workspace_id);
    Ok(())
}

impl WorkspaceStore {
    /// Takes over an agent `adm-failover` scaled down, in one transaction: once
    /// this returns, an operation brings it back whatever crashes. `None` when
    /// there is nothing to do (seen before, or being destroyed); no operation
    /// when a stop was under way, which now goes through.
    fn requeue_lost_agent(
        &mut self,
        workspace_id: &str,
        node: &str,
    ) -> Result<Option<(Workspace, Option<String>)>> {
        let fence = self.fencing_token as i64;
        let transaction = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        crate::workspaces::ensure_store_fence(&transaction, self.fencing_token)?;
        let mut w = workspace_power::load(&transaction, workspace_id)?;
        if is_leaving(&w) {
            return Ok(None);
        }
        let Some(ticket) = w.queue.clone() else {
            return Ok(None);
        };
        let creating = matches!(w.phase.as_str(), "provisioning" | "failed");
        let operation = match w.phase.as_str() {
            STOPPING if !w.stop_scaling => {
                w.stop_scaling = true;
                workspace_power::put(&transaction, fence, &w)?;
                transaction.commit()?;
                return Ok(Some((w, None)));
            }
            // Its create starts over; one still running fails, and then does.
            "provisioning" | "failed" => {
                let create: String = transaction
                    .query_row(
                        "SELECT operation_id FROM lifecycle_operations WHERE workspace_id=?1 AND kind='create' ORDER BY rowid DESC LIMIT 1",
                        [workspace_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .with_context(|| format!("workspace {} has no create operation", w.name))?;
                crate::workspaces::reaccept_operation(&transaction, fence, &create, workspace_id)?;
                create
            }
            "ready" | STARTING => {
                let start = OperationRequest::Start {
                    operation_id: uuid::Uuid::new_v4().to_string(),
                    workspace_id: workspace_id.to_owned(),
                    prompt: None,
                };
                // An update under way has recorded its images: the start runs them.
                workspace_power::supersede_operations(
                    &transaction,
                    fence,
                    workspace_id,
                    &["update", "start"],
                    start.operation_id(),
                    "start",
                )?;
                crate::workspaces::insert_operation(&transaction, fence, &start, workspace_id)?;
                start.operation_id().to_owned()
            }
            _ => return Ok(None),
        };
        w.phase = QUEUED.into();
        if !creating {
            w.stopped_at.get_or_insert_with(crate::workspaces::now);
        }
        w.idle_stop = false;
        w.last_error = None;
        w.lost_node = Some(LostNode {
            node: node.to_owned(),
            since: crate::workspaces::now(),
            old_workload: Some(ticket.workload_name().to_owned()),
        });
        w.queue =
            Some(ticket.first_in_line(&w, LOST_NODE_PRIORITY, format!("its node {node} died")));
        workspace_power::put(&transaction, fence, &w)?;
        transaction.commit()?;
        Ok(Some((w, Some(operation))))
    }
}

/// Whether an operation failed only because its workspace's node died under
/// it. It is run again then, not reported as failed.
pub fn interrupted(cli: &Cli, operation_id: &str) -> Result<bool> {
    let store = cli.store()?;
    let receipt = store.lifecycle_operation(operation_id)?;
    Ok(receipt.kind == "create"
        && receipt.status != "superseded"
        && store
            .find(&receipt.workspace_id)
            .is_ok_and(|w| w.phase == QUEUED && is_leaving(&w)))
}

// --- The lifecycle: back in line -----------------------------------------------------

/// The first thing a start (or the create it cut short) does for an agent that
/// lost its node; nothing for any other. Every step can run again.
///
/// The new Workload is there before the old one goes. Kueue gives a freed slot
/// to the first in line, and between a delete and a create that would be an
/// agent that hasn't started yet.
pub fn back_in_line(cli: &Cli, w: &mut Workspace, operation: &str) -> Result<()> {
    if !is_leaving(w) {
        return Ok(());
    }
    let mut waiting = w.clone();
    waiting.phase = QUEUED.into();
    let operation_id = workspace_power::power_operation_id(cli)?;
    let name = w.name.clone();
    lifecycle_stage(cli, operation, &name, "getting back in line", || {
        // Applies both Deployments at 0 as well.
        agent_queue::retried(cli, || workspace_power::apply(cli, &waiting))?;
        kubectl(
            cli,
            &[
                "label",
                "deployment",
                "workspace",
                "-n",
                &waiting.namespace,
                &format!("{LOST_LABEL}-"),
            ],
            None,
        )
        .map(|_| ())
    })?;
    // The dead node keeps no claim on the volume or the agent.
    workspace_power::wait_for_pods_to_go(cli, w, operation)?;
    crate::lifecycle::ensure_operation_current(cli)?;
    cli.store()?
        .revoke_runtime_lease_for_update(&w.id, &operation_id)?;
    if crate::is_agy(w) {
        crate::agy_gateway::recheck(cli, "agy workspace lost node");
    }
    let old = w
        .lost_node
        .as_ref()
        .and_then(|lost| lost.old_workload.clone());
    lifecycle_stage(cli, operation, &name, "freeing its old agent slot", || {
        agent_queue::retried(cli, || {
            agent_queue::delete_workloads(cli, w, old.as_slice())
        })
    })?;
    let phase = w.phase.clone();
    (*w, ()) = cli.store()?.step(&w.id, &operation_id, |connection, w| {
        workspace_power::forget_maintenance(connection, &w.id)?;
        if let Some(lost) = &mut w.lost_node {
            lost.old_workload = None;
        }
        Ok(())
    })?;
    ensure!(w.phase == phase, "workspace {} is now {}", w.name, w.phase);
    crate::lifecycle::notify_runtime_maintenance_changed();
    Ok(())
}

/// `adm status`, for an agent that isn't back yet.
pub fn status_line(workspace: &Value) -> Option<String> {
    let lost = &workspace["lost_node"];
    Some(format!(
        "Node lost: its node {} died ({}). It goes ahead of agents that haven't started, and carries on by itself once it has a slot",
        lost["node"].as_str()?,
        lost["since"]
            .as_u64()
            .map_or("time unknown".to_owned(), crate::external_mcp::utc)
    ))
}
