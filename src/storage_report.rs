//! `adm storage` (TASK-171): each node's room up to Longhorn's line, what
//! uses it, and what can be removed, biggest first, with the command that
//! removes each. It only reads: kubectl `get` and lifecycle `GET`s.
//!
//! Node use comes from the same Longhorn disks `adm doctor` reads
//! ([`longhorn_storage::node_disks`]), so the two never disagree. Each
//! volume's real bytes (`actualSize`, per copy) count on every node holding a
//! copy of it (its Longhorn replicas).
use crate::longhorn_storage::{self, NodeDisk, human_bytes};
use crate::{Cli, workspaces};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// A work volume, the repository bases and the lifecycle state have a copy
/// on up to this many nodes (`adm-replicated`).
const REPLICATED_COPIES: usize = 3;

#[derive(Clone, Copy, PartialEq, Eq)]
enum StorageUser {
    Workspace,
    RepositoryBases,
    ImageCache,
    AdmSystem,
    Other,
}

struct StorageVolume {
    user: StorageUser,
    namespace: String,
    claim: String,
    scratch: bool,
    bytes: u64,
    nodes: Vec<String>,
}

fn get_json(cli: &Cli, args: &[&str]) -> Result<Value> {
    serde_json::from_slice(&workspaces::kubectl(cli, args, None)?)
        .with_context(|| format!("decode kubectl {}", args.join(" ")))
}

fn storage_volumes(cli: &Cli) -> Result<Vec<StorageVolume>> {
    let volumes = get_json(
        cli,
        &[
            "get",
            "volumes.longhorn.io",
            "-n",
            "longhorn-system",
            "-o",
            "json",
        ],
    )
    .context("read Longhorn volumes")?;
    let replicas = get_json(
        cli,
        &[
            "get",
            "replicas.longhorn.io",
            "-n",
            "longhorn-system",
            "-o",
            "json",
        ],
    )
    .context("read Longhorn replicas")?;
    let mut nodes_of: HashMap<&str, BTreeSet<String>> = HashMap::new();
    for replica in replicas["items"].as_array().into_iter().flatten() {
        if let (Some(volume), Some(node)) = (
            replica["spec"]["volumeName"].as_str(),
            replica["spec"]["nodeID"]
                .as_str()
                .filter(|node| !node.is_empty()),
        ) {
            nodes_of.entry(volume).or_default().insert(node.to_owned());
        }
    }
    let lifecycle_namespace = cli.lifecycle_namespace.as_str();
    Ok(volumes["items"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|volume| {
            let claim = &volume["status"]["kubernetesStatus"];
            let namespace = claim["namespace"].as_str().unwrap_or_default();
            let claim_name = claim["pvcName"].as_str().unwrap_or_default();
            // A workspace's read-only claim on the bases is named
            // `repository-bases`; Longhorn may name it instead of the lifecycle's.
            let user = if claim_name == "repository-bases"
                || (namespace == lifecycle_namespace && claim_name == "adm-repository-bases")
            {
                StorageUser::RepositoryBases
            } else if namespace == lifecycle_namespace
                && claim_name.starts_with(&format!("{}-", workspaces::IMAGE_CACHE_NAME))
                && claim_name.ends_with("-cache")
            {
                // The cache's disk is named after its Pod: adm-image-cache-<pod>-cache.
                StorageUser::ImageCache
            } else if namespace == lifecycle_namespace {
                StorageUser::AdmSystem
            } else if namespace.starts_with("adm-") {
                StorageUser::Workspace
            } else {
                StorageUser::Other
            };
            let name = volume["metadata"]["name"].as_str().unwrap_or_default();
            StorageVolume {
                user,
                namespace: namespace.to_owned(),
                claim: claim_name.to_owned(),
                scratch: claim_name.ends_with("-scratch"),
                bytes: volume["status"]["actualSize"].as_u64().unwrap_or(0),
                nodes: nodes_of
                    .remove(name)
                    .unwrap_or_default()
                    .into_iter()
                    .collect(),
            }
        })
        .collect())
}

/// Bytes of container images on a node, from its kubelet; `None` when the
/// kubelet can't be reached (a NotReady node).
fn node_images_bytes(cli: &Cli, node: &str) -> Option<u64> {
    get_json(
        cli,
        &[
            "get",
            "--raw",
            &format!("/api/v1/nodes/{node}/proxy/stats/summary"),
        ],
    )
    .ok()?["node"]["runtime"]["imageFs"]["usedBytes"]
        .as_u64()
}

fn node_entry(cli: &Cli, disk: &NodeDisk, volumes: &[StorageVolume]) -> Value {
    let on_node = |user: StorageUser| -> u64 {
        volumes
            .iter()
            .filter(|volume| volume.user == user && volume.nodes.contains(&disk.node))
            .map(|volume| volume.bytes)
            .sum()
    };
    let workspaces = on_node(StorageUser::Workspace);
    let repository_bases = on_node(StorageUser::RepositoryBases);
    let image_cache = on_node(StorageUser::ImageCache);
    let adm_system = on_node(StorageUser::AdmSystem);
    let images = node_images_bytes(cli, &disk.node);
    let known = workspaces + repository_bases + image_cache + adm_system + images.unwrap_or(0);
    let line = disk.maximum * longhorn_storage::REFUSES_NEW_VOLUMES_PERCENT / 100;
    let (level, problem) = longhorn_storage::node_disk_level(disk);
    json!({
        "node": disk.node,
        "usedPercent": disk.used_percent(),
        "level": level,
        "problem": problem,
        "maximumBytes": disk.maximum,
        "usedBytes": disk.used(),
        "lineBytes": line,
        "roomBytes": line.saturating_sub(disk.used()),
        "usedBy": {
            "workspaces": workspaces,
            "repositoryBases": repository_bases,
            "imageCache": image_cache,
            "admSystem": adm_system,
            "containerImages": images,
            "other": disk.used().saturating_sub(known),
        },
    })
}

pub fn storage_report(cli: &Cli) -> Result<Value> {
    ensure!(
        !longhorn_storage::runs_without_longhorn(cli),
        "adm storage needs Longhorn, and this installation runs without it (deploy/storage.md). For a node's disk, run df on the node; kubectl describe node NAME says whether it is under disk pressure"
    );
    let disks = longhorn_storage::node_disks(cli).context("read node disks from Longhorn")?;
    let volumes = storage_volumes(cli)?;
    let nodes: Vec<Value> = disks
        .iter()
        .map(|disk| node_entry(cli, disk, &volumes))
        .collect();
    // Replicated volumes put a copy on REPLICATED_COPIES nodes, so the
    // emptiest such set of nodes is limited by its fullest member.
    let mut rooms: Vec<u64> = nodes
        .iter()
        .filter_map(|node| node["roomBytes"].as_u64())
        .collect();
    rooms.sort_unstable_by(|a, b| b.cmp(a));
    let replicated_room = rooms
        .get(REPLICATED_COPIES.min(rooms.len()).saturating_sub(1))
        .copied()
        .unwrap_or(0);

    let names: HashMap<String, String> = cli
        .request_lifecycle("GET", "/v1/workspaces", None)
        .context("list workspaces")?
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["phase"] != "deleted")
        .filter_map(|w| {
            Some((
                w["namespace"].as_str()?.to_owned(),
                w["name"].as_str()?.to_owned(),
            ))
        })
        .collect();
    let mut by_namespace: BTreeMap<&str, Vec<&StorageVolume>> = BTreeMap::new();
    for volume in volumes.iter().filter(|v| v.user == StorageUser::Workspace) {
        by_namespace
            .entry(&volume.namespace)
            .or_default()
            .push(volume);
    }
    let mut workspace_entries: Vec<Value> = by_namespace
        .into_iter()
        .map(|(namespace, volumes)| {
            let work: Vec<&&StorageVolume> = volumes.iter().filter(|v| !v.scratch).collect();
            let scratch: Vec<&&StorageVolume> = volumes.iter().filter(|v| v.scratch).collect();
            let work_bytes: u64 = work.iter().map(|v| v.bytes).sum();
            let scratch_bytes: u64 = scratch.iter().map(|v| v.bytes).sum();
            let work_copies = work.iter().map(|v| v.nodes.len()).max().unwrap_or(0);
            let scratch_nodes: BTreeSet<&str> = scratch
                .iter()
                .flat_map(|v| v.nodes.iter().map(String::as_str))
                .collect();
            let (name, remove) = match names.get(namespace) {
                Some(name) => (name.clone(), format!("adm destroy {name}")),
                // Left behind by a workspace the lifecycle no longer knows.
                None => (
                    namespace.to_owned(),
                    format!("kubectl delete namespace {namespace}"),
                ),
            };
            json!({
                "name": name,
                "namespace": namespace,
                "bytes": work_bytes + scratch_bytes,
                "workBytes": work_bytes,
                "workCopies": work_copies,
                "scratchBytes": scratch_bytes,
                "scratchNodes": scratch_nodes,
                "remove": remove,
            })
        })
        .collect();
    workspace_entries.sort_by(|a, b| {
        b["bytes"]
            .as_u64()
            .cmp(&a["bytes"].as_u64())
            .then_with(|| a["name"].as_str().cmp(&b["name"].as_str()))
    });

    let registry = cli
        .request_lifecycle("GET", "/v1/repos/registry", None)
        .context("list repositories")?;
    let mut repositories: Vec<Value> = registry["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|repository| {
            let repo = repository["repo"].as_str().unwrap_or("?");
            json!({"repo":repo,"bytes":repository["sizeBytes"],"remove":format!("adm repos remove {repo}")})
        })
        .collect();
    repositories.sort_by(|a, b| b["bytes"].as_u64().cmp(&a["bytes"].as_u64()));

    Ok(json!({
        "nodes": nodes,
        "replicatedRoomBytes": replicated_room,
        "workspaces": workspace_entries,
        "repositories": repositories,
    }))
}

pub fn run_storage(cli: &Cli, as_json: bool) -> Result<()> {
    let report = storage_report(cli)?;
    if as_json {
        return crate::print_json(&report);
    }
    print_storage_report(&report);
    Ok(())
}

fn print_storage_report(report: &Value) {
    let size = |value: &Value| match value.as_u64() {
        Some(bytes) => human_bytes(bytes),
        None => "unknown".to_owned(),
    };
    let nodes = report["nodes"].as_array().cloned().unwrap_or_default();
    println!(
        "Nodes (Longhorn refuses new volumes above {}% used):",
        longhorn_storage::REFUSES_NEW_VOLUMES_PERCENT
    );
    for node in &nodes {
        println!(
            "  {}  {} used of {} allowed ({}%), {} left",
            node["node"].as_str().unwrap_or("?"),
            size(&node["usedBytes"]),
            size(&node["lineBytes"]),
            node["usedPercent"],
            size(&node["roomBytes"]),
        );
        let used = &node["usedBy"];
        println!(
            "    workspaces {}, repository bases {}, image cache {}, ADM system {}, container images {}, other {}",
            size(&used["workspaces"]),
            size(&used["repositoryBases"]),
            size(&used["imageCache"]),
            size(&used["admSystem"]),
            size(&used["containerImages"]),
            size(&used["other"]),
        );
    }
    for node in &nodes {
        if let Some(problem) = node["problem"].as_str() {
            let label = if node["level"] == "error" {
                "Error"
            } else {
                "Warning"
            };
            println!("  {label}: {problem}");
        }
    }
    println!(
        "  Workspace files and repository bases keep a copy on up to {REPLICATED_COPIES} nodes: {} more fits.",
        size(&report["replicatedRoomBytes"])
    );

    println!("Workspaces (remove with adm destroy NAME):");
    let workspaces = report["workspaces"].as_array().cloned().unwrap_or_default();
    if workspaces.is_empty() {
        println!("  none");
    }
    for workspace in &workspaces {
        let copies = workspace["workCopies"].as_u64().unwrap_or(0);
        let copies = if copies as usize == nodes.len() {
            "on every node".to_owned()
        } else {
            format!("on {copies} nodes")
        };
        let scratch_nodes: Vec<&str> = workspace["scratchNodes"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let scratch = if scratch_nodes.is_empty() {
            String::new()
        } else {
            format!(
                ", scratch {} on {}",
                size(&workspace["scratchBytes"]),
                scratch_nodes.join(", ")
            )
        };
        let remove = workspace["remove"].as_str().unwrap_or_default();
        let hint = if remove.starts_with("adm destroy") {
            String::new()
        } else {
            format!("  unknown to the lifecycle: {remove}")
        };
        println!(
            "  {}  {}  (work {} {copies}{scratch}){hint}",
            workspace["name"].as_str().unwrap_or("?"),
            size(&workspace["bytes"]),
            size(&workspace["workBytes"]),
        );
    }

    println!("Repositories (remove with adm repos remove OWNER/REPO):");
    let repositories = report["repositories"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if repositories.is_empty() {
        println!("  none");
    }
    for repository in &repositories {
        println!(
            "  {}  {}",
            repository["repo"].as_str().unwrap_or("?"),
            size(&repository["bytes"])
        );
    }
}

/// Bytes of files per folder of the work volume's `.adm`, from the workspace
/// container. `-xdev` skips the `/repos` FUSE mounts under `catalog`/`views`.
const WORK_VOLUME_FOLDERS_SCRIPT: &str = r#"cd /workspace/.adm 2>/dev/null || exit 0
for d in repositories git views runtime pi claude agy; do
  [ -d "$d" ] && printf '%s %s\n' "$d" "$(find "$d" -xdev -type f -printf '%s\n' | awk '{s+=$1} END {print s+0}')"
done
exit 0"#;

/// `adm status NAME`'s disk breakdown. The total is the DISK column (Longhorn's
/// real bytes per copy): the work volume split into repos (the sidecar's
/// checkout state), agent history (runner, Pi and Claude state) and other
/// (home, installed tools, deleted blocks not yet trimmed), plus the Docker
/// engine's scratch disk and the workspace's cache scratch disk. Only the
/// workspace's Pod can split the work volume, so without one (queued or
/// stopped) `repos`, `agentHistory` and `other` are missing.
pub fn workspace_disk(cli: &Cli, workspace: &workspaces::Workspace) -> Result<Value> {
    if longhorn_storage::runs_without_longhorn(cli) {
        return Ok(json!({"diskUnavailable":longhorn_storage::NEEDS_LONGHORN}));
    }
    let volumes: Vec<StorageVolume> = storage_volumes(cli)?
        .into_iter()
        .filter(|volume| volume.namespace == workspace.namespace)
        .collect();
    let sum = |keep: &dyn Fn(&StorageVolume) -> bool| -> u64 {
        volumes.iter().filter(|v| keep(v)).map(|v| v.bytes).sum()
    };
    let work = sum(&|v| !v.scratch);
    let docker = sum(&|v| v.scratch && v.claim.starts_with("docker-"));
    let caches = sum(&|v| v.scratch && !v.claim.starts_with("docker-"));
    let total = work + docker + caches;
    // kubectl exec would wait a minute for a Pod that isn't coming (ADM-243).
    if workspaces::has_no_pods(workspace) {
        return Ok(json!({"totalBytes":total,"docker":docker,"caches":caches}));
    }
    let output = workspaces::kubectl(
        cli,
        &[
            "exec",
            "-n",
            &workspace.namespace,
            "deployment/workspace",
            "-c",
            workspaces::workspace_container_name(&workspace.role),
            "--",
            "sh",
            "-c",
            WORK_VOLUME_FOLDERS_SCRIPT,
        ],
        None,
    )
    .context("measure the work volume's folders in the workspace container")?;
    let folders: HashMap<String, u64> = String::from_utf8_lossy(&output)
        .lines()
        .filter_map(|line| {
            let (folder, bytes) = line.split_once(' ')?;
            Some((folder.to_owned(), bytes.trim().parse().ok()?))
        })
        .collect();
    let folder = |names: &[&str]| -> u64 { names.iter().filter_map(|n| folders.get(*n)).sum() };
    let repos = folder(&["repositories", "git", "views"]);
    let history = folder(&["runtime", "pi", "claude", "agy"]);
    Ok(json!({
        "totalBytes": total,
        "repos": repos,
        "agentHistory": history,
        "docker": docker,
        "caches": caches,
        "other": work.saturating_sub(repos + history),
    }))
}

pub fn print_workspace_disk(disk: &Value) {
    if let Some(error) = disk["error"].as_str() {
        println!("Disk breakdown unavailable: {error}");
        return;
    }
    if disk["diskUnavailable"].is_string() {
        println!("Disk: not available without Longhorn");
        return;
    }
    let size = |key: &str| human_bytes(disk[key].as_u64().unwrap_or(0));
    if disk["repos"].is_null() {
        println!("Disk {}", size("totalBytes"));
        return;
    }
    println!(
        "Disk {}: repos {}, agent history {}, Docker {}, caches {}, other {}",
        size("totalBytes"),
        size("repos"),
        size("agentHistory"),
        size("docker"),
        size("caches"),
        size("other"),
    );
}

/// The image cache's real bytes and the node holding its one copy; `None`
/// when it has no disk (its Pod is starting or was just replaced).
pub fn image_cache_disk(cli: &Cli) -> Result<Option<(u64, Vec<String>)>> {
    Ok(storage_volumes(cli)?
        .into_iter()
        .find(|volume| volume.user == StorageUser::ImageCache)
        .map(|volume| (volume.bytes, volume.nodes)))
}
