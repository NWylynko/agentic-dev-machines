//! What ADM needs from a cluster (ADM-294), one entry per requirement. `adm
//! setup` checks them all before it changes anything; `adm doctor` shows
//! them. The list for people is in docs/installation.md; a test keeps the
//! names here and there the same.
//!
//! Some needs can't be read from the Kubernetes API. Once workspaces run,
//! they are the proof; until then the entry says "not checked", never "met".
use crate::longhorn_storage::{LONGHORN_PROVISIONER, SCRATCH_STORAGE_CLASS};
use crate::storage_classes::{self, LonghornPresence, longhorn_presence};
use crate::{Cli, workspaces};
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::thread;

/// ServiceCIDR (workspace egress), in-place resize, user namespaces and
/// `procMount` are all on by default from this release.
const MINIMUM_KUBERNETES: (u64, u64) = (1, 33);
/// The first Linux whose tmpfs can be mounted in a user-namespaced Pod.
const MINIMUM_KERNEL: (u64, u64) = (6, 3);

const KUBERNETES: &str = "Kubernetes 1.33 or later";
const NODES: &str = "Linux amd64 nodes";
const USER_NAMESPACES: &str = "User namespaces for Pods";
const DOCKER_ENGINE: &str = "Privileged Pods that can run rootless Docker";
const ADDRESSES: &str = "Pod and Service addresses that ADM can read";
const NETWORK_POLICY: &str = "Network policy that is enforced";
const LONGHORN: &str = "Longhorn";
const PORTABLE_STORAGE: &str = "Storage that isn't tied to one node";
const SHARED_VOLUME: &str = "A volume that several nodes can mount";
const LONGHORN_ABSENT: &str =
    "the cluster has neither longhorn-system/longhorn-default-setting nor Longhorn's CSI driver";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Met,
    Missing,
    NotChecked,
    /// ADM runs without it, as chosen in `adm setup` (ADM-295).
    LeftOut,
    /// The check itself failed, which says nothing about the cluster.
    Unavailable,
}

#[derive(Debug, Serialize)]
pub struct Requirement {
    name: &'static str,
    status: Status,
    detail: String,
    /// What to do about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<String>,
}

struct Finding {
    status: Status,
    detail: String,
    action: Option<String>,
}

fn met(detail: impl Into<String>) -> Finding {
    Finding {
        status: Status::Met,
        detail: detail.into(),
        action: None,
    }
}

fn missing(detail: impl Into<String>, action: impl Into<String>) -> Finding {
    Finding {
        status: Status::Missing,
        detail: detail.into(),
        action: Some(action.into()),
    }
}

fn not_checked(detail: impl Into<String>) -> Finding {
    Finding {
        status: Status::NotChecked,
        detail: detail.into(),
        action: None,
    }
}

fn left_out(detail: impl Into<String>) -> Finding {
    Finding {
        status: Status::LeftOut,
        detail: detail.into(),
        action: None,
    }
}

pub fn get(cli: &Cli, args: &[&str]) -> Result<Value> {
    let output = workspaces::kubectl(cli, &[args, &["-o", "json"]].concat(), None)?;
    serde_json::from_slice(&output).with_context(|| format!("decode kubectl {}", args.join(" ")))
}

/// Null when the cluster answered that it has no such object.
pub fn get_if_there(cli: &Cli, args: &[&str]) -> Result<Value> {
    match get(cli, args) {
        Err(error) if format!("{error:#}").contains("(NotFound)") => Ok(Value::Null),
        answer => answer,
    }
}

fn items(list: &Value) -> impl Iterator<Item = &Value> {
    list["items"].as_array().into_iter().flatten()
}

fn name_of(object: &Value) -> &str {
    object["metadata"]["name"].as_str().unwrap_or("?")
}

fn ready(pod: &Value) -> bool {
    pod["metadata"]["deletionTimestamp"].is_null()
        && pod["status"]["conditions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|condition| condition["type"] == "Ready" && condition["status"] == "True")
}

/// Major and minor of a version such as `v1.36.5+k3s1` or `6.12.57+deb13-amd64`.
fn major_minor(version: &str) -> Option<(u64, u64)> {
    let mut numbers = version
        .trim_start_matches('v')
        .split(|c: char| !c.is_ascii_digit())
        .map(|number| number.parse().ok());
    Some((numbers.next()??, numbers.next()??))
}

/// Every requirement, in the order of docs/installation.md.
pub fn check(cli: &Cli, storage_class: &str) -> Vec<Requirement> {
    thread::scope(|scope| {
        let nodes = scope.spawn(|| get(cli, &["get", "nodes"]));
        let pods = scope.spawn(|| get(cli, &["get", "pods", "-A"]));
        let longhorn = scope.spawn(|| longhorn(cli));
        let storage = scope.spawn(|| portable_storage(cli, storage_class));
        let shared = scope.spawn(|| shared_volume(cli));
        let network = scope.spawn(|| crate::workspace_egress::ClusterNetwork::read(cli));

        let nodes = joined(nodes);
        let pods = joined(pods);
        let of_nodes = |check: fn(&[&Value]) -> Finding| {
            nodes
                .as_ref()
                .map(|nodes| {
                    check(
                        &items(nodes)
                            .filter(|node| takes_workspaces(node))
                            .collect::<Vec<_>>(),
                    )
                })
                .map_err(|error| format!("{error:#}"))
        };
        let addresses = joined(network).and_then(|network| {
            let pods = pods.as_ref().map_err(|error| anyhow::anyhow!("{error:#}"))?;
            Ok(match network.check(pods) {
                Ok(ranges) => met(ranges),
                Err(error) => missing(format!("{error:#}"), "use a network plugin that gives every node its Pod range in spec.podCIDRs, see \"What a workspace can reach\" in docs/operations.md"),
            })
        });
        let of_pods = |check: &dyn Fn(&Value) -> Result<Finding>| {
            pods.as_ref()
                .map_err(|error| format!("{error:#}"))
                .and_then(|pods| check(pods).map_err(|error| format!("{error:#}")))
        };
        let docker = of_pods(&|pods| {
            let nodes = nodes
                .as_ref()
                .map_err(|error| anyhow::anyhow!("{error:#}"))?;
            Ok(docker_engine(nodes, pods))
        });
        let policy = of_pods(&|pods| network_policy(cli, pods));
        let text = |result: Result<Finding>| result.map_err(|error| format!("{error:#}"));
        [
            (KUBERNETES, of_nodes(kubernetes_version)),
            (NODES, of_nodes(node_platform)),
            (USER_NAMESPACES, of_nodes(user_namespaces)),
            (DOCKER_ENGINE, docker),
            (ADDRESSES, text(addresses)),
            (NETWORK_POLICY, policy),
            (LONGHORN, text(joined(longhorn))),
            (PORTABLE_STORAGE, text(joined(storage))),
            (SHARED_VOLUME, text(joined(shared))),
        ]
        .into_iter()
        .map(|(name, finding)| {
            let finding = finding.unwrap_or_else(|error| Finding {
                status: Status::Unavailable,
                detail: error,
                action: None,
            });
            Requirement {
                name,
                status: finding.status,
                detail: finding.detail,
                action: finding.action,
            }
        })
        .collect()
    })
}

fn joined<T>(check: thread::ScopedJoinHandle<'_, Result<T>>) -> Result<T> {
    check
        .join()
        .unwrap_or_else(|_| Err(anyhow::anyhow!("the check panicked")))
}

/// Not a node that its owner keeps workspaces off, such as a tainted control
/// plane. Kubernetes' own taints (cordoned, not ready) come and go.
fn takes_workspaces(node: &Value) -> bool {
    !node["spec"]["taints"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|taint| {
            (taint["effect"] == "NoSchedule" || taint["effect"] == "NoExecute")
                && !taint["key"]
                    .as_str()
                    .is_some_and(|key| key.starts_with("node.kubernetes.io/"))
        })
}

/// Met when no node has a problem; otherwise names each one that does.
fn on_every_node(
    nodes: &[&Value],
    healthy: impl Into<String>,
    action: &str,
    problem: impl Fn(&Value) -> Option<String>,
) -> Finding {
    if nodes.is_empty() {
        return missing(
            "the cluster has no node that takes workspaces",
            "add a node without a NoSchedule taint",
        );
    }
    let problems = nodes
        .iter()
        .filter_map(|node| Some(format!("{} {}", name_of(node), problem(node)?)))
        .collect::<Vec<_>>();
    if problems.is_empty() {
        met(healthy)
    } else {
        missing(problems.join("; "), action)
    }
}

/// The nodes' own version: a kubelet is never newer than the API server.
fn kubernetes_version(nodes: &[&Value]) -> Finding {
    let version = |node: &Value| {
        node["status"]["nodeInfo"]["kubeletVersion"]
            .as_str()
            .unwrap_or("an unknown version")
            .to_owned()
    };
    let mut versions = nodes.iter().map(|node| version(node)).collect::<Vec<_>>();
    versions.sort();
    versions.dedup();
    on_every_node(
        nodes,
        versions.join(", "),
        "upgrade Kubernetes on these nodes",
        |node| {
            let version = version(node);
            (major_minor(&version) < Some(MINIMUM_KUBERNETES)).then(|| format!("runs {version}"))
        },
    )
}

fn node_platform(nodes: &[&Value]) -> Finding {
    on_every_node(
        nodes,
        format!("{} of {}", nodes.len(), nodes.len()),
        "ADM's images are linux/amd64 only: taint these nodes NoSchedule, so nothing of ADM starts there",
        |node| {
            let info = &node["status"]["nodeInfo"];
            let (system, architecture) = (
                info["operatingSystem"].as_str().unwrap_or("unknown"),
                info["architecture"].as_str().unwrap_or("unknown"),
            );
            ((system, architecture) != ("linux", "amd64"))
                .then(|| format!("is {system}/{architecture}"))
        },
    )
}

/// Each workspace's Docker engine runs in a Pod with `hostUsers: false`. The
/// kubelet reports whether its container runtime can do that.
fn user_namespaces(nodes: &[&Value]) -> Finding {
    on_every_node(
        nodes,
        "every node's kernel and container runtime have them",
        "these nodes need Linux 6.3 or later and a container runtime with user namespaces: containerd 2.0 or CRI-O 1.25, with runc 1.2 or crun 1.9",
        |node| {
            let info = &node["status"]["nodeInfo"];
            let kernel = info["kernelVersion"].as_str().unwrap_or("unknown");
            if major_minor(kernel) < Some(MINIMUM_KERNEL) {
                return Some(format!("has Linux {kernel}"));
            }
            let supported = node["status"]["runtimeHandlers"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|handler| {
                    handler["name"].as_str().unwrap_or_default().is_empty()
                        && handler["features"]["userNamespaces"] == true
                });
            (!supported).then(|| {
                format!(
                    "has {}, which reports no support for them",
                    info["containerRuntimeVersion"]
                        .as_str()
                        .unwrap_or("an unknown container runtime")
                )
            })
        },
    )
}

/// Whether the cluster admits privileged Pods and its nodes let rootless
/// Docker make user namespaces shows only in an engine that runs there.
fn docker_engine(nodes: &Value, pods: &Value) -> Finding {
    let runs_on = |node: &str| {
        items(pods).any(|pod| {
            pod["metadata"]["labels"]["adm.dev/docker-engine-of"].is_string()
                && pod["spec"]["nodeName"] == node
                && ready(pod)
        })
    };
    let (proven, unproven): (Vec<_>, Vec<_>) = items(nodes)
        .filter(|node| takes_workspaces(node))
        .map(name_of)
        .partition(|node| runs_on(node));
    let running = format!("a workspace's Docker runs on {}", proven.join(", "));
    if proven.is_empty() {
        not_checked(
            "shows once a coding workspace runs. Two things can prevent it: Pod Security rules that refuse privileged Pods, and Ubuntu 24.04's kernel.apparmor_restrict_unprivileged_userns=1, which has to be 0",
        )
    } else if unproven.is_empty() {
        met(running)
    } else {
        not_checked(format!(
            "{running}, but none does on {} now",
            unproven.join(", ")
        ))
    }
}

/// Prints `reached`, or why not.
const CONNECT: &str = r#"const socket = require("node:net").connect({ host: process.argv[1], port: 7432 });
const end = (result) => { console.log(result); process.exit(); };
setTimeout(end, 2000, "timeout");
socket.on("connect", () => end("reached")).on("error", (error) => end(error.code));"#;

/// A workspace takes connections from the lifecycle and from no other Pod in
/// its namespace, so one from adm-failover shows whether that holds.
fn network_policy(cli: &Cli, pods: &Value) -> Result<Finding> {
    let running = |matches: &dyn Fn(&Value) -> bool| {
        items(pods)
            .filter(|pod| ready(pod) && matches(pod))
            .collect::<Vec<_>>()
    };
    let service = |name: &'static str| {
        running(&move |pod| {
            pod["metadata"]["namespace"] == cli.lifecycle_namespace.as_str()
                && pod["metadata"]["labels"]["app.kubernetes.io/name"] == name
        })
    };
    let (lifecycle, failover) = (service("adm-lifecycle"), service("adm-failover"));
    let workspaces = running(&|pod| {
        let labels = &pod["metadata"]["labels"];
        labels["app.kubernetes.io/managed-by"] == "adm"
            && labels["adm.dev/workspace-id"].is_string()
            && pod["status"]["podIP"].is_string()
    });
    let pairs = || {
        failover
            .iter()
            .flat_map(|from| workspaces.iter().map(move |to| (*from, *to)))
    };
    // On one node, a broken path between nodes can't pass for a policy.
    let pair = pairs()
        .find(|(from, to)| from["spec"]["nodeName"] == to["spec"]["nodeName"])
        .or_else(|| pairs().next());
    let (Some(lifecycle), Some((failover, workspace))) = (lifecycle.first(), pair) else {
        return Ok(not_checked(
            "shows once a workspace runs. Without it, workspaces can reach each other and your private network. k3s enforces it; some network plugins, such as plain flannel, don't",
        ));
    };
    let address = workspace["status"]["podIP"].as_str().unwrap_or_default();
    let connect = |pod: &Value, container: &str| -> Result<String> {
        let output = workspaces::kubectl(
            cli,
            &[
                "-n",
                &cli.lifecycle_namespace,
                "exec",
                name_of(pod),
                "-c",
                container,
                "--request-timeout=10s",
                "--",
                "node",
                "-e",
                CONNECT,
                address,
            ],
            None,
        )?;
        Ok(String::from_utf8_lossy(&output).trim().to_owned())
    };
    let (allowed, forbidden) = thread::scope(|scope| {
        let allowed = scope.spawn(|| connect(lifecycle, "lifecycle"));
        let forbidden = connect(failover, "failover");
        (joined(allowed), forbidden)
    });
    let namespace = workspace["metadata"]["namespace"].as_str().unwrap_or("?");
    if forbidden? == "reached" {
        return Ok(missing(
            format!(
                "Pod {} reached workspace {namespace}, which that workspace's network policy forbids",
                name_of(failover)
            ),
            "workspaces can reach each other and your private network. Use a network plugin that enforces NetworkPolicy, such as k3s's own, Calico or Cilium",
        ));
    }
    let allowed = allowed?;
    Ok(if allowed == "reached" {
        met(format!(
            "workspace {namespace} turned away a Pod that may not reach it"
        ))
    } else {
        not_checked(format!(
            "the lifecycle couldn't reach workspace {namespace} either ({allowed}), so this shows nothing"
        ))
    })
}

/// Setup may do without it only when it is certainly absent and ADM's own
/// scratch class isn't Longhorn's: [`before_setup`] reads `LONGHORN_ABSENT`.
fn longhorn(cli: &Cli) -> Result<Finding> {
    let (presence, scratch) = thread::scope(|scope| {
        let presence = scope.spawn(|| longhorn_presence(cli));
        let scratch = get_if_there(cli, &["get", "storageclass", SCRATCH_STORAGE_CLASS]);
        (joined(presence), scratch)
    });
    let copied = |scratch: &Value| {
        scratch["provisioner"]
            .as_str()
            .is_some_and(|provisioner| provisioner != LONGHORN_PROVISIONER)
    };
    const INSTALL: &str = "Install it first, with its node packages (open-iscsi and an NFSv4 client), see deploy/storage.md";
    Ok(match presence? {
        LonghornPresence::Installed if scratch.as_ref().is_ok_and(copied) => Finding {
            action: Some(
                "run adm setup to use it for new workspaces; existing ones stay on their storage"
                    .into(),
            ),
            ..left_out("installed, but ADM was set up without it")
        },
        LonghornPresence::Installed => met("installed"),
        LonghornPresence::Incomplete => missing(
            "the cluster has no longhorn-system/longhorn-default-setting, but has Longhorn's CSI driver",
            format!("ADM requires Longhorn's settings. {INSTALL}"),
        ),
        LonghornPresence::Absent => {
            let scratch = scratch?;
            if scratch.is_null() {
                missing(
                    LONGHORN_ABSENT,
                    format!(
                        "{INSTALL}. Or do without it: adm setup --without-longhorn --work-storage-class NAME --scratch-storage-class NAME"
                    ),
                )
            } else if copied(&scratch) {
                left_out(
                    "ADM runs without it: no disk reports, no check for room and no shared repository copies, see deploy/storage.md",
                )
            } else {
                missing(
                    "this installation uses it, and it is no longer in the cluster",
                    INSTALL,
                )
            }
        }
    })
}

fn portable_storage(cli: &Cli, storage_class: &str) -> Result<Finding> {
    const ACTION: &str = "choose a StorageClass whose volumes can move to another node, such as adm-replicated, see deploy/storage.md";
    let class = get_if_there(cli, &["get", "storageclass", storage_class])?;
    if class.is_null() {
        return Ok(
            if storage_class == crate::longhorn_storage::REPLICATED_STORAGE_CLASS {
                not_checked(format!("adm setup creates StorageClass {storage_class}"))
            } else {
                missing(
                    format!("the cluster has no StorageClass {storage_class}"),
                    ACTION,
                )
            },
        );
    }
    let provisioner = class["provisioner"].as_str().unwrap_or("unknown");
    Ok(match provisioner {
        _ if storage_classes::node_local_accepted(&class) => left_out(format!(
            "{storage_class} is a copy of {}: workspaces and ADM's own state stay on one node, as accepted in adm setup",
            storage_classes::copied_from(&class).unwrap_or("node-local storage")
        )),
        "rancher.io/local-path" => missing(
            format!("StorageClass {storage_class} uses node-local {provisioner}"),
            ACTION,
        ),
        "driver.longhorn.io" => met(match class["parameters"]["numberOfReplicas"].as_str() {
            Some("1") => format!("{storage_class} keeps 1 copy, which is lost with its node"),
            Some(copies) => format!("{storage_class} keeps {copies} copies"),
            None => format!("{storage_class} is Longhorn's"),
        }),
        _ => not_checked(format!(
            "StorageClass {storage_class} uses {provisioner}, and ADM can't tell whether its volumes survive losing a node"
        )),
    })
}

/// A StorageClass doesn't say which access modes it can do; the claim that
/// needs it does, once it is bound.
fn shared_volume(cli: &Cli) -> Result<Finding> {
    let claim = get_if_there(
        cli,
        &[
            "get",
            "pvc",
            "adm-repository-bases",
            "-n",
            &cli.lifecycle_namespace,
        ],
    )?;
    if claim.is_null() {
        return Ok(not_checked(
            "shows while ADM is installed, when the volume for repository bases is made. With Longhorn, every node needs an NFSv4 client (nfs-common on Debian)",
        ));
    }
    let has = |modes: &Value| {
        modes
            .as_array()
            .map(|modes| modes.contains(&json!("ReadWriteMany")))
    };
    let bound = claim["status"]["phase"] == "Bound";
    Ok(
        if bound && has(&claim["status"]["accessModes"]) == Some(true) {
            met("the repository bases are on one")
        } else if bound && has(&claim["spec"]["accessModes"]) == Some(false) {
            left_out("each workspace keeps its own copy of a repository")
        } else {
            missing(
                format!(
                    "PersistentVolumeClaim adm-repository-bases is {}",
                    claim["status"]["phase"].as_str().unwrap_or("not bound")
                ),
                format!(
                    "its StorageClass must support ReadWriteMany, see deploy/storage.md and kubectl -n {} describe pvc adm-repository-bases",
                    cli.lifecycle_namespace
                ),
            )
        },
    )
}

/// Before `adm setup` changes anything. Stops with everything that is missing
/// at once, and also when the API refused a read: that is no proof that all is
/// well. The network policy check runs a command in ADM's own Pods instead, and
/// setup has to be able to repair those.
///
/// Returns whether ADM is to run without Longhorn. A first setup may choose
/// that only when it `can_choose`: with the option for it, or by asking.
pub fn before_setup(cli: &Cli, storage_class: &str, can_choose: bool) -> Result<bool> {
    eprintln!("adm: setup: checking what ADM needs from the cluster");
    let requirements = check(cli, storage_class);
    let with = |status: Status| {
        requirements
            .iter()
            .filter(move |requirement| requirement.status == status)
    };
    for requirement in with(Status::NotChecked) {
        eprintln!(
            "adm: setup: not checked: {}: {}",
            requirement.name, requirement.detail
        );
    }
    let (probe, unread): (Vec<_>, Vec<_>) =
        with(Status::Unavailable).partition(|requirement| requirement.name == NETWORK_POLICY);
    for requirement in probe {
        eprintln!(
            "adm: setup: warning: couldn't check: {}: {}",
            requirement.name, requirement.detail
        );
    }
    let longhorn = requirements
        .iter()
        .find(|requirement| requirement.name == LONGHORN);
    let without_longhorn = longhorn.is_some_and(|longhorn| {
        (longhorn.status == Status::LeftOut && longhorn.action.is_none())
            || (can_choose && longhorn.detail == LONGHORN_ABSENT)
    });
    // An earlier setup left this claim waiting. What it waits for may be what
    // this one installs, and setup says why when it still can't be bound.
    let problems = with(Status::Missing)
        .filter(|requirement| requirement.name != SHARED_VOLUME)
        // Setup is about to ask for the storage to use instead.
        .filter(|requirement| {
            !without_longhorn || ![LONGHORN, PORTABLE_STORAGE].contains(&requirement.name)
        })
        .chain(unread)
        .flat_map(lines)
        .collect::<Vec<_>>();
    if problems.is_empty() {
        return Ok(without_longhorn);
    }
    bail!(
        "this cluster doesn't have everything ADM needs. Nothing was changed.\n{}\nThe whole list is in docs/installation.md",
        problems.join("\n")
    )
}

fn lines(requirement: &Requirement) -> Vec<String> {
    let label = match requirement.status {
        Status::Met => "met",
        Status::Missing => "Missing",
        Status::NotChecked => "not checked",
        Status::LeftOut => "left out",
        Status::Unavailable => "couldn't check",
    };
    let mut lines = vec![format!(
        "  {label}: {}: {}",
        requirement.name, requirement.detail
    )];
    lines.extend(
        requirement
            .action
            .as_ref()
            .map(|action| format!("    Next: {action}")),
    );
    lines
}

pub fn print(requirements: &[Requirement]) {
    println!("Requirements:");
    // A cluster that doesn't answer fails every check for the same reason.
    if requirements
        .iter()
        .all(|requirement| requirement.status == Status::Unavailable)
    {
        if let Some(first) = requirements.first() {
            println!("  couldn't check any of them: {}", first.detail);
        }
        return;
    }
    for line in requirements.iter().flat_map(lines) {
        println!("{line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_installation_docs_list_every_requirement() {
        let docs = include_str!("../docs/installation.md");
        let section = docs
            .split_once("## What the cluster needs\n")
            .expect("docs/installation.md has the list")
            .1
            .split_once("\n## ")
            .unwrap()
            .0;
        let listed = section
            .lines()
            .filter_map(|line| line.strip_prefix("| **")?.split_once("** |"))
            .map(|(name, _)| name)
            .collect::<Vec<_>>();
        assert_eq!(
            listed,
            [
                KUBERNETES,
                NODES,
                USER_NAMESPACES,
                DOCKER_ENGINE,
                ADDRESSES,
                NETWORK_POLICY,
                LONGHORN,
                PORTABLE_STORAGE,
                SHARED_VOLUME
            ]
        );
    }

    #[test]
    fn versions_are_read_up_to_their_minor() {
        for (version, expected) in [
            ("v1.36.5+k3s1", Some((1, 36))),
            ("v1.33.4-eks-99bf0dc", Some((1, 33))),
            ("6.12.57+deb13-amd64", Some((6, 12))),
            ("6.3", Some((6, 3))),
            ("unknown", None),
        ] {
            assert_eq!(major_minor(version), expected, "{version}");
        }
    }
}
