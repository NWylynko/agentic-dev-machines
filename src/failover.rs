//! `adm failover-serve`: the node failover sweep (TASK-82, TASK-91), run by the
//! stateless `adm-failover` Deployment in the lifecycle namespace. It is not in
//! the lifecycle because recovery must not depend on the thing being recovered:
//! two replicas on different nodes, no PVC and no lock. Something that is gone
//! already is no error, and a delete names the UID of what this replica saw
//! (ADM-168), so both replicas sweeping at once converge.
//!
//! With Kueue it also keeps the number of agent slots in step with the live
//! nodes (`src/agent_slots.rs`), and a dead node's agents that hold a slot wait
//! in line for another one instead of restarting at once (`src/lost_agents.rs`).

use crate::cluster::{answered, client, runtime};
use anyhow::{Context, Result};
use k8s_openapi::{
    api::{
        core::v1::{Namespace, Node, NodeCondition, PersistentVolume, Pod},
        storage::v1::VolumeAttachment,
    },
    jiff::Timestamp,
};
use kube::{
    Api, Client, Resource, ResourceExt,
    api::{DeleteParams, ListParams, Preconditions, PropagationPolicy},
};
use serde::de::DeserializeOwned;
use std::{
    collections::{HashMap, HashSet},
    fmt::Debug,
    time::Duration,
};

/// A node that has not been Ready for this long has its ADM Pods moved: Nick's
/// TASK-82 decision accepts losing an in-flight turn for that.
const NODE_DOWN_MOVE_SECONDS: i64 = 180;
/// How often each replica looks for ADM Pods stranded on down nodes.
const FAILOVER_SWEEP_INTERVAL: Duration = Duration::from_secs(10);
/// So that a replica cut off from the API gives up on a write, and a sweep ends.
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

pub fn serve_failover(cli: &crate::Cli, once: bool) -> Result<()> {
    let runtime = runtime()?;
    if once {
        return runtime.block_on(sweep(cli));
    }
    eprintln!(
        "adm failover: sweeping every {}s for nodes NotReady for {NODE_DOWN_MOVE_SECONDS}s",
        FAILOVER_SWEEP_INTERVAL.as_secs()
    );
    runtime.block_on(async {
        loop {
            if let Err(error) = sweep(cli).await {
                eprintln!("adm failover: sweep failed: {error:#}");
            }
            tokio::time::sleep(FAILOVER_SWEEP_INTERVAL).await;
        }
    })
}

/// Every one in the cluster.
async fn all<K>(client: &Client, options: &ListParams) -> Result<Vec<K>>
where
    K: Resource<DynamicType = ()> + Clone + Debug + DeserializeOwned,
{
    let api = Api::<K>::all(client.clone());
    let list = answered(REQUEST_TIMEOUT, api.list(options))
        .await
        .with_context(|| format!("list {}", K::plural(&())))?;
    Ok(list.items)
}

/// Deletes the very object this replica saw. One that is gone, or that another
/// one has replaced under the same name, is left alone.
async fn delete<K>(api: Api<K>, seen: &K, options: DeleteParams) -> Result<()>
where
    K: Resource<DynamicType = ()> + Clone + Debug + DeserializeOwned,
{
    let options = DeleteParams {
        preconditions: Some(Preconditions {
            uid: Some(seen.uid().context("it has no UID")?),
            resource_version: None,
        }),
        ..options
    };
    match answered(REQUEST_TIMEOUT, api.delete_opt(&seen.name_any(), &options)).await {
        Err(error) if matches!(error.downcast_ref(), Some(kube::Error::Api(status)) if status.is_conflict()) => {
            Ok(())
        }
        other => other.map(|_| ()),
    }
}

pub(crate) fn ready_condition(node: &Node) -> Option<&NodeCondition> {
    node.status
        .as_ref()?
        .conditions
        .as_ref()?
        .iter()
        .find(|condition| condition.type_ == "Ready")
}

/// How long the node has been down, once that is long enough to act on.
fn down_seconds(node: &Node) -> Option<i64> {
    let ready = ready_condition(node)?;
    let since = ready.last_transition_time.as_ref()?.0;
    let down = Timestamp::now().as_second() - since.as_second();
    (ready.status != "True" && down >= NODE_DOWN_MOVE_SECONDS).then_some(down)
}

fn label<'a>(object: &'a impl ResourceExt, name: &str) -> Option<&'a str> {
    object.labels().get(name).map(String::as_str)
}

/// What of ADM's own this Pod is; `None` for any other.
fn owner(pod: &Pod, lifecycle_namespace: &str) -> Option<String> {
    if label(pod, "app.kubernetes.io/managed-by") == Some("adm") {
        label(pod, "adm.dev/workspace-id")
            .map(|id| format!("workspace {id}"))
            .or_else(|| {
                label(pod, "adm.dev/docker-engine-of")
                    .map(|id| format!("docker engine of workspace {id}"))
            })
    } else {
        (pod.namespace().as_deref() == Some(lifecycle_namespace)
            && label(pod, "app.kubernetes.io/name") == Some("adm-lifecycle"))
        .then(|| "adm-lifecycle".to_owned())
    }
}

fn node_of(pod: &Pod) -> Option<&str> {
    pod.spec.as_ref()?.node_name.as_deref()
}

/// Kubernetes leaves a Pod on an unreachable node Terminating until the node
/// returns, so its Recreate Deployment never starts a replacement, and the
/// Pod's RWO volume stays attached to the dead node. Force deleting the Pod
/// lets the Deployment schedule it on a healthy node; deleting the dead node's
/// VolumeAttachment lets the CSI driver attach the volume there. The runtime
/// lease (revoked by the lifecycle once the old Pod is gone) keeps a returning
/// old runtime from owning the workspace again.
async fn sweep(cli: &crate::Cli) -> Result<()> {
    // A connection for each sweep, so none outlives the node it led to.
    let client = &client(cli).await?;
    // Before the nodes: see `follow_nodes`.
    let cohort = crate::agent_slots::current(client).await;
    let everything = ListParams::default();
    let nodes: Vec<Node> = all(client, &everything).await?;
    let down: HashMap<String, i64> = nodes
        .iter()
        .filter_map(|node| Some((node.name_any(), down_seconds(node)?)))
        .collect();
    let volumes: Result<Vec<PersistentVolume>> = if down.is_empty() {
        Ok(Vec::new())
    } else {
        all(client, &everything).await
    };
    let waiting = match &volumes {
        Ok(volumes) => waiting_for_down_nodes(volumes, &nodes, &down),
        // As if every volume can move, which all of Longhorn's can.
        Err(error) => {
            eprintln!("adm failover: can't tell which files are tied to a node: {error:#}");
            HashSet::new()
        }
    };
    // Whether a dead node's agents wait in line again. Not known, or the slots
    // not lowered yet: they stay where they are until a sweep that knows, or
    // the slots they free would go to agents beyond the live nodes' number.
    let requeue = match cohort {
        Ok(Some(cohort)) => {
            let waiting = waiting_slot_holders(client, &waiting).await;
            crate::agent_slots::follow_nodes(client, &cohort, &nodes, waiting)
                .await
                .map(|()| true)
        }
        Ok(None) => Ok(false),
        Err(error) => Err(error),
    };
    if let Err(error) = &requeue {
        eprintln!("adm failover: agent slots not updated, trying again: {error:#}");
    }
    if down.is_empty() {
        return Ok(());
    }
    for (node, seconds) in &down {
        eprintln!(
            "adm failover: node {node} NotReady for {seconds}s; moving its ADM Pods and volumes"
        );
    }
    let lifecycle_namespace = cli.lifecycle_namespace.as_str();
    let pods: Vec<Pod> = all(client, &everything).await?;
    let mut held = hold_agents(client, &pods, &down, requeue, &waiting).await;
    held.extend(leave_alone(client, &pods, &down, &waiting).await);
    let force = DeleteParams {
        grace_period_seconds: Some(0),
        propagation_policy: Some(PropagationPolicy::Background),
        ..DeleteParams::default()
    };
    for pod in &pods {
        let (Some(node), Some(namespace)) = (node_of(pod), pod.namespace()) else {
            continue;
        };
        let (Some(seconds), Some(owner)) = (down.get(node), owner(pod, lifecycle_namespace)) else {
            continue;
        };
        if held.contains(&namespace) {
            continue;
        }
        let action = format!(
            "adm failover: node {node} NotReady for {seconds}s: force deleting Pod {namespace}/{} of {owner}",
            pod.name_any()
        );
        eprintln!("{action}");
        let api = Api::namespaced(client.clone(), &namespace);
        if let Err(error) = delete(api, pod, force.clone()).await {
            eprintln!("{action} failed: {error:#}");
        }
    }
    let mut stranded: Vec<VolumeAttachment> = all(client, &everything).await?;
    stranded.retain(|attachment| down.contains_key(&attachment.spec.node_name));
    if stranded.is_empty() {
        return Ok(());
    }
    // ADM volumes are those claimed from the lifecycle namespace or from a
    // workspace namespace (labelled managed-by=adm, naming its workspace ID).
    let ours = ListParams::default().labels("app.kubernetes.io/managed-by=adm");
    let namespaces: Vec<Namespace> = all(client, &ours).await?;
    let mut owners: HashMap<String, String> = namespaces
        .iter()
        .filter_map(|namespace| {
            let id = label(namespace, "adm.dev/workspace-id")?;
            Some((namespace.name_any(), format!("workspace {id}")))
        })
        .collect();
    owners.retain(|namespace, _| !held.contains(namespace));
    owners.insert(lifecycle_namespace.to_owned(), "adm-lifecycle".to_owned());
    let volumes = volumes?;
    let volume_owners: HashMap<String, &String> = volumes
        .iter()
        .filter_map(|volume| {
            let claim = volume.spec.as_ref()?.claim_ref.as_ref()?;
            Some((volume.name_any(), owners.get(claim.namespace.as_ref()?)?))
        })
        .collect();
    for attachment in &stranded {
        let Some(volume) = &attachment.spec.source.persistent_volume_name else {
            continue;
        };
        let Some(owner) = volume_owners.get(volume) else {
            continue;
        };
        let node = &attachment.spec.node_name;
        let action = format!(
            "adm failover: node {node} NotReady for {}s: deleting VolumeAttachment {} of PV {volume} ({owner})",
            down[node],
            attachment.name_any()
        );
        eprintln!("{action}");
        let api = Api::all(client.clone());
        if let Err(error) = delete(api, attachment, DeleteParams::background()).await {
            eprintln!("{action} failed: {error:#}");
        }
    }
    Ok(())
}

/// The namespaces of the workspaces whose files only down nodes can reach.
fn waiting_for_down_nodes(
    volumes: &[PersistentVolume],
    nodes: &[Node],
    down: &HashMap<String, i64>,
) -> HashSet<String> {
    let is_up = |node: &Node| !down.contains_key(&node.name_any());
    crate::node_files::waiting_for_nodes(volumes, nodes, is_up)
        .into_iter()
        .filter(|(_, nodes)| nodes.iter().any(|node| down.contains_key(node)))
        .map(|(namespace, _)| namespace)
        .collect()
}

/// How many of the `waiting` hold an agent slot. Not known counts as none:
/// that only lets fewer agents start.
async fn waiting_slot_holders(client: &Client, waiting: &HashSet<String>) -> usize {
    if waiting.is_empty() {
        return 0;
    }
    match crate::lost_agents::slot_holders(client).await {
        Ok(holders) => holders.intersection(waiting).count(),
        Err(error) => {
            eprintln!("adm failover: can't tell which waiting agents hold a slot: {error:#}");
            0
        }
    }
}

/// The `waiting` workspaces whose Pods on a down node stay: no other node could
/// run them, and one that comes back carries on (ADM-295). Not one that was
/// stopped or destroyed, which waits for its Pods to go.
async fn leave_alone(
    client: &Client,
    pods: &[Pod],
    down: &HashMap<String, i64>,
    waiting: &HashSet<String>,
) -> HashSet<String> {
    let there: HashSet<String> = pods
        .iter()
        .filter(|pod| node_of(pod).is_some_and(|node| down.contains_key(node)))
        .filter_map(|pod| pod.namespace())
        .filter(|namespace| waiting.contains(namespace))
        .collect();
    let mut left = HashSet::new();
    for namespace in there {
        match crate::lost_agents::should_run(client, &namespace).await {
            Ok(false) => continue,
            Ok(true) => {
                eprintln!("adm failover: {namespace} waits for its node, which holds its files")
            }
            Err(error) => eprintln!(
                "adm failover: {namespace} stays on its node for now, trying again: {error:#}"
            ),
        }
        left.insert(namespace);
    }
    left
}

/// Gives up the dead node for each agent there that holds a slot. Returns the
/// namespaces whose Pods and volumes must stay for now, since deleting them
/// first would restart the agent without a slot; the next sweep tries again.
async fn hold_agents(
    client: &Client,
    pods: &[Pod],
    down: &HashMap<String, i64>,
    requeue: Result<bool>,
    waiting: &HashSet<String>,
) -> HashSet<String> {
    let mut held = HashSet::new();
    if matches!(requeue, Ok(false)) {
        return held;
    }
    let holders = crate::lost_agents::slot_holders(client).await;
    if let Err(error) = &holders {
        eprintln!("adm failover: can't tell which agents hold a slot, trying again: {error:#}");
    }
    for pod in pods {
        let (Some(namespace), Some(node)) = (pod.namespace(), node_of(pod)) else {
            continue;
        };
        let workspace = label(pod, "adm.dev/workspace-id");
        if !down.contains_key(node)
            || waiting.contains(&namespace)
            || label(pod, "app.kubernetes.io/managed-by") != Some("adm")
            || workspace
                .or(label(pod, "adm.dev/docker-engine-of"))
                .is_none()
            || label(pod, "adm.dev/role") == Some("bot")
        {
            continue;
        }
        match &holders {
            // Bots never hold one. Which coding agents do isn't known.
            Err(_) => {
                held.insert(namespace);
            }
            Ok(holders) if holders.contains(&namespace) => {
                if requeue.is_err() {
                    held.insert(namespace);
                } else if workspace.is_some()
                    && let Err(error) = crate::lost_agents::give_up_node(client, pod, |node| {
                        down_seconds(node).is_some()
                    })
                    .await
                {
                    eprintln!(
                        "adm failover: {namespace} stays on node {node} for now, trying again: {error:#}"
                    );
                    held.insert(namespace);
                }
            }
            Ok(_) => {}
        }
    }
    held
}
