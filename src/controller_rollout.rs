//! Replacing the running controller by a new release's (ADM-308). The nodes
//! pull its image before anything stops: the agents' leases last 300 s without
//! a controller, and a pull can take longer than that or never work.

use crate::Cli;
use crate::pod_wait::{Pod, pod_state, unreachable};
use crate::workspaces::kubectl;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::thread;
use std::time::{Duration, Instant};

/// The temporary DaemonSet that has each node pull the image.
const PULLER: &str = "adm-control-image";
const LONGEST_PULL: Duration = Duration::from_secs(10 * 60);
/// Between two looks at the Pods.
const LOOK: Duration = Duration::from_secs(1);
/// How often a wait that doesn't change says that it still waits.
const REPEAT: Duration = Duration::from_secs(5);

/// Has every node that the controller can run on pull `image`, and fails with
/// the kubelet's reason when one can't. Does nothing on a first setup, which
/// has no controller to stop, and when the controller runs `image` already.
pub fn pull_first(cli: &Cli, image: &str) -> Result<()> {
    let namespace = cli.lifecycle_namespace.as_str();
    let installed = kubectl(
        cli,
        &[
            "get",
            "deployment",
            "adm-lifecycle",
            "-n",
            namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the installed controller")?;
    if installed.trim_ascii().is_empty() {
        return Ok(());
    }
    let installed: Value =
        serde_json::from_slice(&installed).context("decode the adm-lifecycle Deployment")?;
    // One from a command that was cut off.
    remove(cli)?;
    let pod = &installed["spec"]["template"]["spec"];
    if ["initContainers", "containers"]
        .iter()
        .filter_map(|kind| pod[*kind].as_array())
        .flatten()
        .all(|container| container["image"] == image)
    {
        return Ok(());
    }
    let pulled = pull(cli, image);
    let removed = remove(cli);
    let result = match (pulled, removed) {
        (Ok(()), removed) => removed,
        (Err(error), Ok(())) => Err(error),
        (Err(error), Err(left)) => Err(error.context(format!("{left:#}"))),
    };
    result.map_err(|error| {
        anyhow::anyhow!(
            "the new controller image {image} is not on the nodes: {error:#}\nNothing was stopped or changed in the cluster: the controller and the agents keep running."
        )
    })
}

fn remove(cli: &Cli) -> Result<()> {
    let namespace = cli.lifecycle_namespace.as_str();
    kubectl(
        cli,
        &[
            "delete",
            "daemonset",
            PULLER,
            "-n",
            namespace,
            "--ignore-not-found",
        ],
        None,
    )
    .with_context(|| {
        format!("could not remove the temporary DaemonSet {PULLER}; remove it with kubectl delete daemonset {PULLER} -n {namespace}")
    })?;
    Ok(())
}

fn pull(cli: &Cli, image: &str) -> Result<()> {
    let list: Value = serde_json::from_slice(
        &kubectl(cli, &["get", "nodes", "-o", "json"], None).context("read the cluster's nodes")?,
    )?;
    let nodes: Vec<String> = list["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|node| keeps_controller_away(node).is_none())
        .filter_map(|node| Some(node["metadata"]["name"].as_str()?.to_owned()))
        .collect();
    ensure!(
        !nodes.is_empty(),
        "no node can take the controller: each one is not ready, cordoned or tainted"
    );
    let made: Value = serde_json::from_slice(&kubectl(
        cli,
        &["create", "-o", "json", "-f", "-"],
        Some(&serde_json::to_vec(&puller(
            &cli.lifecycle_namespace,
            image,
            &nodes,
        ))?),
    )?)
    .context("decode the DaemonSet that pulls the image")?;
    let uid = made["metadata"]["uid"]
        .as_str()
        .context("the DaemonSet that pulls the image has no UID")?;

    let started = Instant::now();
    let mut shown = (String::new(), started);
    loop {
        let doing = match look(cli, uid, &nodes) {
            Ok(found) => {
                let list = |wanted: fn(&Pull) -> Option<&str>| -> Vec<String> {
                    let named = |(node, pull): &(&str, Pull)| {
                        let text = wanted(pull)?;
                        Some(if text.is_empty() {
                            (*node).to_owned()
                        } else {
                            format!("{node}: {text}")
                        })
                    };
                    found.iter().filter_map(named).collect()
                };
                let failed = list(|pull| match pull {
                    Pull::Failed(why) => Some(why),
                    _ => None,
                });
                ensure!(failed.is_empty(), "node {}", failed.join("; node "));
                let waiting = list(|pull| match pull {
                    Pull::Waiting(doing) => Some(doing),
                    _ => None,
                });
                if waiting.is_empty() {
                    let has = list(|pull| matches!(pull, Pull::Done).then_some(""));
                    let without = list(|pull| match pull {
                        Pull::NotNeeded(why) => Some(why),
                        _ => None,
                    });
                    ensure!(
                        !has.is_empty(),
                        "no node can take the controller: {}",
                        without.join("; ")
                    );
                    for node in without {
                        eprintln!("adm: the controller can't run on node {node}");
                    }
                    eprintln!(
                        "adm: every node that can take it has the new controller image: {}",
                        has.join(", ")
                    );
                    return Ok(());
                }
                waiting.join("; ")
            }
            Err(error) if unreachable(&error) => {
                "waiting for the Kubernetes API to answer".to_owned()
            }
            Err(error) => return Err(error),
        };
        if started.elapsed() >= LONGEST_PULL {
            bail!(
                "not pulled after {} minutes; still waiting for {doing}",
                LONGEST_PULL.as_secs() / 60
            );
        }
        if doing != shown.0 || shown.1.elapsed() >= REPEAT {
            eprintln!(
                "adm: the nodes pull the new controller image before the running one stops ({} s): {doing}",
                started.elapsed().as_secs()
            );
            shown = (doing, Instant::now());
        }
        thread::sleep(LOOK);
    }
}

/// How far a node is with the image.
enum Pull {
    Done,
    Waiting(String),
    Failed(String),
    /// The controller can't run there.
    NotNeeded(String),
}

fn look<'a>(cli: &Cli, uid: &str, nodes: &'a [String]) -> Result<Vec<(&'a str, Pull)>> {
    let list: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "nodes,daemonsets,pods,events",
            "-n",
            &cli.lifecycle_namespace,
            "-o",
            "json",
            "--request-timeout=10s",
        ],
        None,
    )?)
    .context("decode the nodes and the Pods that pull the image")?;
    let objects = list["items"]
        .as_array()
        .context("kubectl listed no objects")?;
    ensure!(
        objects
            .iter()
            .any(|object| object["kind"] == "DaemonSet" && object["metadata"]["uid"] == uid),
        "the temporary DaemonSet {PULLER} is gone; is another adm setup or adm update running?"
    );
    Ok(nodes
        .iter()
        .map(|node| (node.as_str(), pull_on(objects, uid, node)))
        .collect())
}

fn pull_on(objects: &[Value], uid: &str, name: &str) -> Pull {
    let node = objects
        .iter()
        .find(|object| object["kind"] == "Node" && object["metadata"]["name"] == name);
    // It may have been cordoned or gone down since.
    if let Some(why) = node.map_or(Some("it is gone".to_owned()), keeps_controller_away) {
        return Pull::NotNeeded(why);
    }
    let pod = objects.iter().find(|object| {
        object["kind"] == "Pod"
            && object["metadata"]["ownerReferences"][0]["uid"] == uid
            && object["metadata"]["deletionTimestamp"].is_null()
            && target_node(object) == Some(name)
    });
    let Some(pod) = pod else {
        let refused = objects.iter().rfind(|object| {
            object["kind"] == "Event"
                && object["involvedObject"]["uid"] == uid
                && object["reason"] == "FailedCreate"
        });
        return Pull::Waiting(match refused.and_then(|event| event["message"].as_str()) {
            Some(message) => format!("creating its Pod, which failed: {message}"),
            None => "creating its Pod".to_owned(),
        });
    };
    let unscheduled = pod["status"]["conditions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| c["type"] == "PodScheduled" && c["reason"] == "Unschedulable");
    if let Some(condition) = unscheduled {
        return Pull::NotNeeded(format!(
            "it has no room for even a tiny Pod: {}",
            condition["message"].as_str().unwrap_or("unschedulable")
        ));
    }
    let container = &pod["status"]["containerStatuses"][0];
    if [
        &container["state"]["running"],
        &container["state"]["terminated"],
        &container["lastState"]["terminated"],
    ]
    .iter()
    .any(|started| !started.is_null())
    {
        return Pull::Done;
    }
    let (Pod::Waiting(why) | Pod::Broken(why)) = &pod_state(objects, pod);
    // containerd's words, then CRI-O's. ADM's images are for amd64 only.
    if why.contains("no match for platform") || why.contains("no image found in") {
        return Pull::NotNeeded(format!("the image isn't built for its platform: {why}"));
    }
    match pod_state(objects, pod) {
        Pod::Waiting(doing) => Pull::Waiting(doing),
        Pod::Broken(why) => Pull::Failed(why),
    }
}

/// The node of a DaemonSet's Pod: until it is scheduled, only its affinity,
/// which the DaemonSet controller writes, names it.
fn target_node(pod: &Value) -> Option<&str> {
    pod["spec"]["nodeName"].as_str().or_else(|| {
        pod["spec"]["affinity"]["nodeAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]
            ["nodeSelectorTerms"][0]["matchFields"][0]["values"][0]
            .as_str()
    })
}

/// Why the scheduler wouldn't put the controller, which tolerates no taint, on
/// this node. A DaemonSet's Pods would go to some of these.
fn keeps_controller_away(node: &Value) -> Option<String> {
    let ready = node["status"]["conditions"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|condition| condition["type"] == "Ready" && condition["status"] == "True");
    if !ready {
        return Some("it is not ready".to_owned());
    }
    if node["spec"]["unschedulable"] == true {
        return Some("it is cordoned".to_owned());
    }
    node["spec"]["taints"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|taint| taint["effect"] != "PreferNoSchedule")
        .map(|taint| {
            format!(
                "it has the taint {}",
                taint["key"].as_str().unwrap_or("without a key")
            )
        })
}

fn puller(namespace: &str, image: &str, nodes: &[String]) -> Value {
    let labels = json!({"app.kubernetes.io/name":PULLER});
    // A field selector takes one value, and terms are alternatives.
    let terms: Vec<Value> = nodes
        .iter()
        .map(
            |node| json!({"matchFields":[{"key":"metadata.name","operator":"In","values":[node]}]}),
        )
        .collect();
    json!({
        "apiVersion":"apps/v1",
        "kind":"DaemonSet",
        "metadata":{
            "name":PULLER,
            "namespace":namespace,
            "labels":{"app.kubernetes.io/managed-by":"adm"},
            "annotations":{"kubernetes.io/description":"Temporary: has the nodes pull the next ADM controller image before the running controller stops. adm setup and adm update remove it; when neither is running it can be deleted."},
        },
        "spec":{
            "selector":{"matchLabels":labels},
            "template":{
                "metadata":{"labels":labels},
                "spec":{
                    // The controller's own account, so that a pull secret on it
                    // counts here too; its token stays out.
                    "serviceAccountName":"adm-lifecycle",
                    "automountServiceAccountToken":false,
                    "enableServiceLinks":false,
                    "terminationGracePeriodSeconds":1,
                    "affinity":{"nodeAffinity":{"requiredDuringSchedulingIgnoredDuringExecution":{"nodeSelectorTerms":terms}}},
                    "containers":[{
                        "name":"image",
                        "image":image,
                        "imagePullPolicy":"IfNotPresent",
                        "command":["sleep","infinity"],
                        "resources":{"requests":{"cpu":"1m","memory":"4Mi"},"limits":{"memory":"32Mi"}},
                        "securityContext":{
                            "runAsUser":1000,
                            "runAsGroup":1000,
                            "runAsNonRoot":true,
                            "allowPrivilegeEscalation":false,
                            "readOnlyRootFilesystem":true,
                            "capabilities":{"drop":["ALL"]},
                            "seccompProfile":{"type":"RuntimeDefault"},
                        },
                    }],
                },
            },
        },
    })
}
