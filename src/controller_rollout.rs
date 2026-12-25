//! Replacing the running controller by a new release's (ADM-308). The nodes
//! pull its image before anything stops: the agents' leases last 300 s without
//! a controller, and a pull can take longer than that or never work. A new
//! controller that doesn't start is replaced by the previous one again, unless
//! it may have opened the database: an older release writes records back
//! without the fields it doesn't know.

use crate::Cli;
use crate::lease;
use crate::pod_wait::{Pod, pod_state, unreachable};
use crate::workspaces::kubectl;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::thread;
use std::time::{Duration, Instant};

const CONTROLLER: &str = "adm-lifecycle";
/// The temporary DaemonSets that have each node pull the new image, and hold
/// the previous one for as long as it may be needed again.
const PULLER: &str = "adm-control-image";
const PREVIOUS_PULLER: &str = "adm-control-image-previous";
const LONGEST_PULL: Duration = Duration::from_secs(10 * 60);
/// Between two looks at the Pods.
const LOOK: Duration = Duration::from_secs(1);
/// How often a wait that doesn't change says that it still waits.
const REPEAT: Duration = Duration::from_secs(5);
/// For a new controller while the previous one can still come back. That needs
/// the rest of the agents' 300 s: 35 s to stop the new one, 15 s for a Lease
/// that has to run out, and the previous one's own start.
const NEW_START: Duration = Duration::from_secs(90);
/// For a controller that nothing can replace.
const LONGEST_START: Duration = Duration::from_secs(180);
/// The Pod has 30 s to end.
const LONGEST_STOP: Duration = Duration::from_secs(35);
/// How long a step of putting back is asked again while the API is away.
const API_AWAY: Duration = Duration::from_secs(30);

/// Keeps the images on the nodes until it is dropped.
pub struct HeldImages(Cli);

impl Drop for HeldImages {
    fn drop(&mut self) {
        if let Err(error) = remove(&self.0) {
            eprintln!("adm: {error:#}");
        }
    }
}

/// Has every node that the controller can run on pull `image`, and fails with
/// the kubelet's reason when one can't. Then the image that runs now, for
/// putting it back; that one failing is a warning. Does nothing on a first
/// setup, which has no controller to stop, and when the controller runs
/// `image` already.
pub fn pull_first(cli: &Cli, image: &str) -> Result<Option<HeldImages>> {
    let Some(installed) = installed(cli)? else {
        return Ok(None);
    };
    // Those of a command that was cut off.
    remove(cli)?;
    let pod = &installed["spec"]["template"]["spec"];
    if ["initContainers", "containers"]
        .iter()
        .filter_map(|kind| pod[*kind].as_array())
        .flatten()
        .all(|container| container["image"] == image)
    {
        return Ok(None);
    }
    let held = HeldImages(cli.clone_for_lifecycle());
    pull(cli, PULLER, "the new controller image", image).map_err(|error| {
        anyhow!(
            "the new controller image {image} is not on the nodes: {error:#}\nNothing was stopped or changed in the cluster: the controller and the agents keep running."
        )
    })?;
    if installed["spec"]["replicas"] != 0 {
        let previous = controller_image(&installed)?;
        if let Err(error) = pull(
            cli,
            PREVIOUS_PULLER,
            "the running controller's image",
            previous,
        ) {
            eprintln!(
                "adm: warning: the running controller's image {previous} can't be kept on the nodes: {error:#}\nadm: the update goes on, but if the new controller doesn't start, putting this one back may fail"
            );
        }
    }
    Ok(Some(held))
}

fn installed(cli: &Cli) -> Result<Option<Value>> {
    let found = kubectl(
        cli,
        &[
            "get",
            "deployment",
            CONTROLLER,
            "-n",
            &cli.lifecycle_namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the installed controller")?;
    if found.trim_ascii().is_empty() {
        return Ok(None);
    }
    serde_json::from_slice(&found)
        .map(Some)
        .context("decode the adm-lifecycle Deployment")
}

fn controller_image(deployment: &Value) -> Result<&str> {
    deployment["spec"]["template"]["spec"]["containers"][0]["image"]
        .as_str()
        .context("the adm-lifecycle Deployment names no image")
}

fn remove(cli: &Cli) -> Result<()> {
    let namespace = cli.lifecycle_namespace.as_str();
    kubectl(
        cli,
        &[
            "delete",
            "daemonset",
            PULLER,
            PREVIOUS_PULLER,
            "-n",
            namespace,
            "--ignore-not-found",
        ],
        None,
    )
    .with_context(|| {
        format!("could not remove the temporary DaemonSets that pull images; remove them with kubectl delete daemonset {PULLER} {PREVIOUS_PULLER} -n {namespace}")
    })?;
    Ok(())
}

/// `called` is the image in the messages.
fn pull(cli: &Cli, puller: &str, called: &str, image: &str) -> Result<()> {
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
        Some(&serde_json::to_vec(&daemonset(
            puller,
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
        let doing = match look(cli, puller, uid, &nodes) {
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
                        "adm: every node that can take it has {called}: {}",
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
                "adm: the nodes pull {called} before the running controller stops ({} s): {doing}",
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

fn look<'a>(
    cli: &Cli,
    puller: &str,
    uid: &str,
    nodes: &'a [String],
) -> Result<Vec<(&'a str, Pull)>> {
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
        "the temporary DaemonSet {puller} is gone; is another adm setup or adm update running?"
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

fn daemonset(name: &str, namespace: &str, image: &str, nodes: &[String]) -> Value {
    let labels = json!({"app.kubernetes.io/name":name});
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
            "name":name,
            "namespace":namespace,
            "labels":{"app.kubernetes.io/managed-by":"adm"},
            "annotations":{"kubernetes.io/description":"Temporary: has the nodes pull or keep an ADM controller image while the controller is replaced. adm setup and adm update remove it; when neither is running it can be deleted."},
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

/// The previous controller runs again; what `adm setup` or `adm update` wanted
/// failed all the same.
#[derive(Debug)]
pub struct PutBack(String);

impl std::fmt::Display for PutBack {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for PutBack {}

/// Applies the release's `objects`, whose controller runs `image`, and waits
/// until that is ready. If it isn't, the previous release is put back.
pub fn replace(cli: &Cli, objects: Vec<Value>, image: &str) -> Result<()> {
    let previous = Previous::read(cli, &objects)?;
    let applied = apply(cli, objects);
    let stopped = Instant::now();
    eprintln!("adm: setup: waiting for lifecycle control plane");
    let Some(previous) = previous else {
        applied?;
        return rollout(cli, LONGEST_START);
    };
    let replaced = !matches!(
        persistently(|| installed(cli)),
        Ok(Some(now)) if now["metadata"]["generation"] == previous.generation
    );
    if applied.is_ok() && !replaced {
        return rollout(cli, LONGEST_START);
    }
    let Err(why) = applied.and_then(|()| previous.wait_for_new(cli, image)) else {
        return Ok(());
    };
    Err(previous.put_back(cli, image, &why, replaced, stopped))
}

/// Starts a controller that was left at 0 replicas by a command that was cut
/// off while it put the previous one back.
pub fn start_if_stopped(cli: &Cli) -> Result<()> {
    let Some(stopped) = installed(cli)?.filter(|found| found["spec"]["replicas"] == 0) else {
        return Ok(());
    };
    eprintln!("adm: no controller runs, it is scaled to 0; starting it");
    scale(cli, 1)?;
    wait(cli, controller_image(&stopped)?, LONGEST_START, false).context(
        "the controller was scaled to 0 and doesn't start; adm setup installs this client's release over it",
    )
}

/// What the cluster ran before.
struct Previous {
    /// As they were applied then. Volume claims stay as they are.
    objects: Vec<Value>,
    image: String,
    generation: Value,
    /// The Lease's fencing token.
    token: String,
}

impl Previous {
    /// None when there is nothing to put back.
    fn read(cli: &Cli, new: &[Value]) -> Result<Option<Self>> {
        let Some(controller) = installed(cli)?.filter(|found| found["spec"]["replicas"] != 0)
        else {
            return Ok(None);
        };
        let impossible = |why: &str| {
            eprintln!(
                "adm: if the new controller doesn't start, the running one can't be put back: {why}"
            );
            Ok(None)
        };
        if last_applied(&controller).is_none() {
            return impossible("it wasn't installed with kubectl apply, as adm setup does");
        }
        let Some(token) = fencing_token(cli)? else {
            return impossible("it has no Lease");
        };
        let named: Vec<Value> = new
            .iter()
            .filter(|object| object["kind"] != "PersistentVolumeClaim")
            .map(|object| {
                json!({"apiVersion":object["apiVersion"],"kind":object["kind"],"metadata":{
                    "name":object["metadata"]["name"],"namespace":object["metadata"]["namespace"]}})
            })
            .collect();
        let list = json!({"apiVersion":"v1","kind":"List","items":named});
        let mut found: Value = serde_json::from_slice(
            &kubectl(
                cli,
                &["get", "-f", "-", "--ignore-not-found", "-o", "json"],
                Some(&serde_json::to_vec(&list)?),
            )
            .context("read the installed release")?,
        )
        .context("decode the installed release")?;
        let found = match found["items"].take() {
            Value::Array(items) => items,
            _ => vec![found],
        };
        let mut objects = Vec::with_capacity(found.len());
        for object in &found {
            match last_applied(object) {
                Some(applied) => objects.push(applied),
                None => {
                    return impossible(&format!(
                        "{} {} wasn't installed with kubectl apply, as adm setup does",
                        object["kind"].as_str().unwrap_or("?"),
                        object["metadata"]["name"].as_str().unwrap_or("?")
                    ));
                }
            }
        }
        Ok(Some(Self {
            objects,
            image: controller_image(&controller)?.to_owned(),
            generation: controller["metadata"]["generation"].clone(),
            token,
        }))
    }

    fn wait_for_new(&self, cli: &Cli, image: &str) -> Result<()> {
        let started = Instant::now();
        let Err(why) = wait(cli, image, NEW_START, true) else {
            return Ok(());
        };
        if self.never_opened(cli).is_ok() {
            return Err(why);
        }
        eprintln!("adm: the new controller may have opened the database, so it stays; waiting on");
        wait(
            cli,
            image,
            LONGEST_START.saturating_sub(started.elapsed()),
            false,
        )
    }

    /// Fails, with the reason, unless it is certain that no other controller
    /// has opened the database: each one raises the Lease's token first.
    fn never_opened(&self, cli: &Cli) -> Result<()> {
        match persistently(|| fencing_token(cli)) {
            Ok(Some(token)) if token == self.token => Ok(()),
            Ok(Some(_)) => bail!("it has taken over ADM's database"),
            Ok(None) => bail!("the Lease that says whether it opened ADM's database is gone"),
            Err(error) => {
                bail!("ADM can't tell whether it opened ADM's database: {error:#}")
            }
        }
    }

    /// The error to end with. Whatever happens, the Deployment is not left at 0.
    fn put_back(
        &self,
        cli: &Cli,
        image: &str,
        why: &anyhow::Error,
        replaced: bool,
        stopped: Instant,
    ) -> anyhow::Error {
        let failed = format!("the new controller ({image}) didn't start: {why:#}");
        let namespace = &cli.lifecycle_namespace;
        let look = format!(
            "Look further with `adm system-log`, `kubectl -n {namespace} describe pods -l app.kubernetes.io/name={CONTROLLER}` and `kubectl -n {namespace} get deployment {CONTROLLER}`. `adm setup` installs this client's release again."
        );
        let start = format!("kubectl -n {namespace} scale deployment {CONTROLLER} --replicas=1");
        let stays = |reason: &anyhow::Error| {
            format!(
                "{failed}\nIt stays, and the previous controller ({}) was not put back: {reason:#}. An older release could lose data that it doesn't know. {look}",
                self.image
            )
        };
        // What to do when nothing can run and nothing could start it.
        let start_again = |text: String| match scale(cli, 1) {
            Ok(()) => anyhow!(text),
            Err(error) => anyhow!(
                "{text}\nNo controller runs now, because starting it again failed too: {error:#}. Run: {start}"
            ),
        };
        if replaced {
            if let Err(reason) = self.never_opened(cli) {
                return anyhow!(stays(&reason));
            }
            eprintln!("adm: {failed}");
            eprintln!(
                "adm: stopping it to put the previous one back. If this command is cut off before it says that the previous one is ready, no controller runs. Then run `adm update` again, or: {start}"
            );
            if let Some(release) = crate::workspace_release(&self.image) {
                eprintln!(
                    "adm: that starts the new one again. For the previous release: curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh | sh -s -- --version {release} --no-setup && adm setup"
                );
            }
            let unopened = scale(cli, 0)
                .and_then(|()| wait_until_gone(cli))
                .and_then(|()| self.never_opened(cli));
            if let Err(reason) = unopened {
                return start_again(stays(&reason));
            }
        }
        let applied = Instant::now();
        if let Err(error) = persistently(|| apply(cli, self.objects.clone())) {
            return start_again(format!(
                "{failed}\nPutting the previous release ({}) back failed too: {error:#}. {look}",
                self.image
            ));
        }
        if let Err(error) = wait(cli, &self.image, LONGEST_START, true) {
            return anyhow!(
                "{failed}\nThe previous controller ({}) was put back and didn't start either: {error:#}. {look}",
                self.image
            );
        }
        eprintln!(
            "adm: the previous controller is ready, {} s after it was stopped; its own start took {} s",
            stopped.elapsed().as_secs(),
            applied.elapsed().as_secs()
        );
        PutBack(format!(
            "{failed}\nThe previous release was put back, and its controller ({}) is ready. Agents keep running.",
            self.image
        ))
        .into()
    }
}

fn last_applied(object: &Value) -> Option<Value> {
    let applied =
        &object["metadata"]["annotations"]["kubectl.kubernetes.io/last-applied-configuration"];
    serde_json::from_str(applied.as_str()?).ok()
}

/// None when there is no Lease, or none that an ADM lifecycle has held.
fn fencing_token(cli: &Cli) -> Result<Option<String>> {
    let found = kubectl(
        cli,
        &[
            "get",
            "lease",
            lease::NAME,
            "-n",
            &cli.lifecycle_namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the lifecycle Lease")?;
    if found.trim_ascii().is_empty() {
        return Ok(None);
    }
    let found: Value = serde_json::from_slice(&found).context("decode the lifecycle Lease")?;
    Ok(found["metadata"]["annotations"][lease::FENCING_TOKEN]
        .as_str()
        .map(str::to_owned))
}

fn apply(cli: &Cli, objects: Vec<Value>) -> Result<()> {
    let list = json!({"apiVersion":"v1","kind":"List","items":objects});
    kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&list)?),
    )
    .map(drop)
}

fn scale(cli: &Cli, replicas: u8) -> Result<()> {
    persistently(|| {
        kubectl(
            cli,
            &[
                "-n",
                &cli.lifecycle_namespace,
                "scale",
                "deployment",
                CONTROLLER,
                &format!("--replicas={replicas}"),
            ],
            None,
        )
        .map(drop)
    })
}

/// Asks again while the API doesn't answer.
fn persistently<T>(mut step: impl FnMut() -> Result<T>) -> Result<T> {
    let started = Instant::now();
    loop {
        match step() {
            Err(error) if unreachable(&error) && started.elapsed() < API_AWAY => {
                thread::sleep(LOOK);
            }
            result => return result,
        }
    }
}

/// Until the controller scaled to 0 has no Pod that could still run anything.
fn wait_until_gone(cli: &Cli) -> Result<()> {
    let started = Instant::now();
    loop {
        // It has seen the 0, so it makes no Pod any more.
        let settled = persistently(|| installed(cli))?.is_some_and(|found| {
            found["status"]["observedGeneration"] == found["metadata"]["generation"]
                && found["status"]["replicas"].as_u64().unwrap_or(0) == 0
        });
        let running = persistently(|| controller_pods(cli))?.iter().any(|object| {
            is_controller_pod(object)
                && !matches!(
                    object["status"]["phase"].as_str(),
                    Some("Succeeded" | "Failed")
                )
        });
        if settled && !running {
            return Ok(());
        }
        ensure!(
            started.elapsed() < LONGEST_STOP,
            "its Pod was still there after {} s, so it may still open ADM's database",
            LONGEST_STOP.as_secs()
        );
        thread::sleep(LOOK);
    }
}

/// The namespace's Pods and events.
fn controller_pods(cli: &Cli) -> Result<Vec<Value>> {
    let mut list: Value = serde_json::from_slice(&kubectl(
        cli,
        &[
            "get",
            "pods,events",
            "-n",
            &cli.lifecycle_namespace,
            "-o",
            "json",
            "--request-timeout=10s",
        ],
        None,
    )?)
    .context("decode the controller's Pods and events")?;
    match list["items"].take() {
        Value::Array(objects) => Ok(objects),
        _ => bail!("kubectl listed no Pods and events"),
    }
}

fn is_controller_pod(object: &Value) -> bool {
    object["kind"] == "Pod" && object["metadata"]["labels"]["app.kubernetes.io/name"] == CONTROLLER
}

fn rollout(cli: &Cli, limit: Duration) -> Result<()> {
    kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "rollout",
            "status",
            "deployment/adm-lifecycle",
            &format!("--timeout={}s", limit.as_secs().max(1)),
        ],
        None,
    )
    .map(drop)
}

/// Until the controller on `image` is ready. Fails with what its Pod is doing
/// after `limit`, or, with `give_up`, as soon as the Pod keeps failing.
fn wait(cli: &Cli, image: &str, limit: Duration, give_up: bool) -> Result<()> {
    let started = Instant::now();
    let mut shown = (String::new(), started);
    loop {
        let left = limit.saturating_sub(started.elapsed());
        let Err(error) = rollout(cli, left.min(REPEAT)) else {
            return Ok(());
        };
        let pod = if unreachable(&error) {
            Pod::Waiting("waiting for the Kubernetes API to answer".to_owned())
        } else {
            match controller_pods(cli) {
                Ok(objects) => controller_state(&objects, image),
                Err(error) => Pod::Waiting(format!("its Pod can't be read: {error:#}")),
            }
        };
        let (doing, broken) = match pod {
            Pod::Waiting(doing) => (doing, false),
            Pod::Broken(why) => (why, true),
        };
        if broken && give_up {
            bail!("{doing}{}", last_words(cli));
        }
        if left.is_zero() {
            bail!(
                "not ready after {} s; it was still: {doing}{}",
                limit.as_secs(),
                last_words(cli)
            );
        }
        if doing != shown.0 || shown.1.elapsed() >= REPEAT * 2 {
            eprintln!(
                "adm: waiting for the controller ({} s): {doing}",
                started.elapsed().as_secs()
            );
            shown = (doing, Instant::now());
        }
        thread::sleep(LOOK);
    }
}

fn controller_state(objects: &[Value], image: &str) -> Pod {
    let pod = objects
        .iter()
        .filter(|object| is_controller_pod(object))
        .filter(|pod| pod["metadata"]["deletionTimestamp"].is_null())
        .filter(|pod| pod["spec"]["containers"][0]["image"] == image)
        .max_by_key(|pod| pod["metadata"]["creationTimestamp"].as_str());
    match pod {
        Some(pod) => pod_state(objects, pod),
        None => {
            Pod::Waiting("waiting for its Pod, which starts when the one before is gone".to_owned())
        }
    }
}

/// The end of the controller's log. Its Pod may be gone in a moment.
fn last_words(cli: &Cli) -> String {
    let log = kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "logs",
            "deployment/adm-lifecycle",
            "-c",
            "lifecycle",
            "--tail=5",
            "--request-timeout=10s",
        ],
        None,
    );
    match log {
        Ok(log) if !log.trim_ascii().is_empty() => {
            format!(
                "\nIts log ends with:\n{}",
                String::from_utf8_lossy(&log).trim_end()
            )
        }
        Ok(_) => String::new(),
        Err(error) => format!(" (its log can't be read: {error:#})"),
    }
}
