//! Longhorn configured for ADM's storage model (TASK-87). ADM requires
//! Longhorn: `adm setup` and `adm update` apply everything here, so a fresh
//! install and an updated one end up the same.
//!
//! - Each workspace keeps only files that can't be replaced on its replicated
//!   `work` volume. Docker state, caches and node_modules go on a scratch disk:
//!   one Longhorn copy on the Pod's own node, created and deleted with the Pod
//!   ([`SCRATCH_STORAGE_CLASS`]). A full scratch disk is an ordinary "no space
//!   left on device", never an eviction.
//! - A daily filesystem trim gives deleted files' blocks back to the node.
//! - Longhorn refuses new volumes at 85% used, the point where the kubelet
//!   starts deleting images, and booking (over-provisioning) is set so high
//!   that real free disk, not booked sizes, limits how many workspaces fit.
//!
//! Longhorn rewrites its settings from the `longhorn-default-setting`
//! ConfigMap when it restarts, so each setting goes in both places.
use crate::{
    Cli,
    cluster::{READ_LIMIT, ask},
    workspaces,
};
use anyhow::{Context, Result, bail, ensure};
use k8s_openapi::api::storage::v1::StorageClass;
use kube::{
    Api,
    api::{DynamicObject, ListParams},
    core::{ApiResource, GroupVersionKind},
};
use serde_json::{Value, json};
use std::time::Duration;

pub const SCRATCH_STORAGE_CLASS: &str = "adm-scratch";
pub const LONGHORN_PROVISIONER: &str = "driver.longhorn.io";
/// Why a disk size is missing in `--json` on an installation without Longhorn.
pub const NEEDS_LONGHORN: &str = "needs Longhorn";
const LONGHORN_NAMESPACE: &str = "longhorn-system";
const LONGHORN_DEFAULT_SETTING: &str = "longhorn-default-setting";
const FILESYSTEM_TRIM_JOB: &str = "adm-filesystem-trim";

/// Global Longhorn settings ADM depends on.
/// - 15% minimal available: new volumes are refused at 85% used, when the
///   kubelet's image GC (default high threshold 85%) starts freeing space.
/// - 2500% over-provisioning: about 100 workspaces book 8Gi on every node
///   (3 copies) plus two 16Gi scratch disks on one node, ~19Gi per workspace
///   per node, against ~87Gi schedulable on homelab's 125Gi disks.
/// - Trim may remove system snapshots, which otherwise pin deleted blocks.
pub const ADM_LONGHORN_SETTINGS: [(&str, &str); 3] = [
    ("storage-minimal-available-percentage", "15"),
    ("storage-over-provisioning-percentage", "2500"),
    ("remove-snapshots-during-filesystem-trim", "true"),
];

pub const REPLICATED_STORAGE_CLASS: &str = "adm-replicated";

/// A blank 16Gi ext4 Longhorn volume stored 388Mi: the kernel zeroes the
/// inode tables after mount and mkfs writes a 128MiB journal, and Longhorn
/// counts every written block. `noinit_itable` (safe: ext4 tracks
/// uninitialised tables) and a 16MiB journal took it to 26Mi with the default
/// inode count and 20,000 files (homelab probe, 2026-12-04).
fn adm_storage_class(name: &str, parameters: Value) -> Value {
    let mut parameters = parameters;
    parameters["fsType"] = json!("ext4");
    parameters["dataEngine"] = json!("v1");
    json!({
        "apiVersion":"storage.k8s.io/v1","kind":"StorageClass",
        "metadata":{"name":name,"labels":{"app.kubernetes.io/managed-by":"adm"}},
        "provisioner":LONGHORN_PROVISIONER,
        "reclaimPolicy":"Delete",
        "volumeBindingMode":"WaitForFirstConsumer",
        "allowVolumeExpansion":true,
        "mountOptions":["noinit_itable"],
        "parameters":parameters,
    })
}

/// One copy on the Pod's own node, for data that can be rebuilt. Never shared
/// over NFS, so it gets the 16MiB journal too.
pub fn scratch_storage_class() -> Value {
    adm_storage_class(
        SCRATCH_STORAGE_CLASS,
        json!({"numberOfReplicas":"1","dataLocality":"strict-local","mkfsParams":"-J size=16"}),
    )
}

/// Important data: a copy on up to 3 nodes (1 on a single-node cluster).
/// Default journal: the repository bases volume is shared over NFS, and with
/// `-J size=16` Longhorn's share manager never served it, so a fresh
/// cluster's lifecycle never became ready (CI build 8a71751, 2026-12-04).
pub fn replicated_storage_class(nodes: usize) -> Value {
    adm_storage_class(
        REPLICATED_STORAGE_CLASS,
        json!({"numberOfReplicas":nodes.clamp(1, 3).to_string(),"dataLocality":"disabled","disableRevisionCounter":"false","replicaSoftAntiAffinity":"disabled"}),
    )
}

/// Whether this installation runs without Longhorn (ADM-295), which only
/// `adm setup` decides: [`SCRATCH_STORAGE_CLASS`] then has another
/// provisioner. Any doubt counts as Longhorn, so that a class that is missing
/// or can't be read never turns its disk protection off.
pub fn runs_without_longhorn(cli: &Cli) -> bool {
    runs_without_longhorn_within(cli, READ_LIMIT)
}

/// `limit` is the lifecycle's; kubectl, in the CLI, has 10 s.
pub fn runs_without_longhorn_within(cli: &Cli, limit: Duration) -> bool {
    let provisioner = if cli.lifecycle_fence.is_some() {
        ask(cli, limit, "read the scratch class", async |client| {
            let classes: Api<StorageClass> = Api::all(client);
            classes.get(SCRATCH_STORAGE_CLASS).await
        })
        .ok()
        .map(|class| class.provisioner)
        // What a class without one decodes to.
        .filter(|provisioner| !provisioner.is_empty())
    } else {
        workspaces::kubectl(
            cli,
            &[
                "get",
                "storageclass",
                SCRATCH_STORAGE_CLASS,
                "-o",
                "json",
                "--request-timeout=10s",
            ],
            None,
        )
        .ok()
        .and_then(|class| serde_json::from_slice::<Value>(&class).ok())
        .and_then(|class| Some(class["provisioner"].as_str()?.to_owned()))
    };
    provisioner.is_some_and(|provisioner| provisioner != LONGHORN_PROVISIONER)
}

/// Longhorn's own objects of a kind, `Node` or `Volume`.
fn longhorn_objects(cli: &Cli, limit: Duration, kind: &str) -> Result<Vec<Value>> {
    let plural = format!("{}s", kind.to_lowercase());
    if cli.lifecycle_fence.is_some() {
        let kind = GroupVersionKind::gvk("longhorn.io", "v1beta2", kind);
        let kind = ApiResource::from_gvk_with_plural(&kind, &plural);
        let what = format!("list Longhorn {plural}");
        let objects = ask(cli, limit, &what, async |client| {
            Api::<DynamicObject>::namespaced_with(client, LONGHORN_NAMESPACE, &kind)
                .list(&ListParams::default())
                .await
        })?;
        return Ok(objects.items.iter().map(|object| json!(object)).collect());
    }
    let mut objects: Value = serde_json::from_slice(&workspaces::kubectl(
        cli,
        &[
            "get",
            &format!("{plural}.longhorn.io"),
            "-n",
            LONGHORN_NAMESPACE,
            "-o",
            "json",
        ],
        None,
    )?)
    .with_context(|| format!("decode Longhorn {plural}"))?;
    Ok(serde_json::from_value(objects["items"].take()).unwrap_or_default())
}

/// Whether an existing class already is what ADM applies. Parameters,
/// mount options and binding cannot change in place.
pub fn storage_class_matches(existing: &Value, wanted: &Value) -> bool {
    [
        "provisioner",
        "parameters",
        "mountOptions",
        "reclaimPolicy",
        "volumeBindingMode",
        "allowedTopologies",
    ]
    .iter()
    .all(|key| existing[key] == wanted[key])
}

/// Creates the class, or replaces it when it differs. Volumes already bound
/// to the old class keep working; only new volumes get the new options.
pub fn ensure_storage_class(cli: &Cli, wanted: &Value) -> Result<()> {
    let name = wanted["metadata"]["name"]
        .as_str()
        .context("StorageClass without a name")?;
    let existing = workspaces::kubectl(
        cli,
        &[
            "get",
            "storageclass",
            name,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?;
    if !existing.iter().all(u8::is_ascii_whitespace) {
        let existing: Value = serde_json::from_slice(&existing).context("decode StorageClass")?;
        if storage_class_matches(&existing, wanted) {
            return Ok(());
        }
        eprintln!(
            "adm: setup: replacing StorageClass {name} with ADM's (volumes already created keep their settings)"
        );
        workspaces::kubectl(cli, &["delete", "storageclass", name], None)
            .with_context(|| format!("replace StorageClass {name}"))?;
    }
    Ok(())
}

/// Applies the scratch StorageClass, the trim job and the settings. Fails
/// loudly when Longhorn is not installed.
pub fn configure_longhorn_for_adm(cli: &Cli) -> Result<()> {
    eprintln!("adm: setup: configuring Longhorn storage for workspaces");
    let defaults: Value = serde_json::from_slice(
        &workspaces::kubectl(
            cli,
            &["-n", LONGHORN_NAMESPACE, "get", "configmap", LONGHORN_DEFAULT_SETTING, "-o", "json"],
            None,
        )
        .with_context(|| {
            format!(
                "ADM requires Longhorn: could not read {LONGHORN_NAMESPACE}/{LONGHORN_DEFAULT_SETTING}. Install Longhorn first, see deploy/storage.md"
            )
        })?,
    )
    .context("decode Longhorn's default settings ConfigMap")?;
    let trim = json!({
        "apiVersion":"longhorn.io/v1beta2","kind":"RecurringJob",
        "metadata":{"name":FILESYSTEM_TRIM_JOB,"namespace":LONGHORN_NAMESPACE,"labels":{"app.kubernetes.io/managed-by":"adm"}},
        // Group "default" covers every volume that has no recurring jobs of its own.
        "spec":{"name":FILESYSTEM_TRIM_JOB,"task":"filesystem-trim","cron":"0 4 * * *","groups":["default"],"retain":0,"concurrency":2,"labels":{}},
    });
    let nodes = node_disks(cli).context("count Longhorn nodes")?.len();
    let classes = [scratch_storage_class(), replicated_storage_class(nodes)];
    for class in &classes {
        ensure_storage_class(cli, class)?;
    }
    let [scratch, replicated] = classes;
    let list = json!({"apiVersion":"v1","kind":"List","items":[scratch,replicated,trim]});
    workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&list)?),
    )
    .context("apply the adm-scratch and adm-replicated StorageClasses and the Longhorn trim job")?;
    let current = defaults["data"]["default-setting.yaml"]
        .as_str()
        .unwrap_or("");
    let patch = json!({"data":{"default-setting.yaml":with_adm_settings(current)}}).to_string();
    workspaces::kubectl(
        cli,
        &[
            "-n",
            LONGHORN_NAMESPACE,
            "patch",
            "configmap",
            LONGHORN_DEFAULT_SETTING,
            "--type",
            "merge",
            "-p",
            &patch,
        ],
        None,
    )
    .context("save ADM's settings in Longhorn's default settings ConfigMap")?;
    for (name, value) in ADM_LONGHORN_SETTINGS {
        let patch = json!({"value":value}).to_string();
        workspaces::kubectl(
            cli,
            &[
                "-n",
                LONGHORN_NAMESPACE,
                "patch",
                "settings.longhorn.io",
                name,
                "--type",
                "merge",
                "-p",
                &patch,
            ],
            None,
        )
        .with_context(|| format!("set Longhorn setting {name} to {value}"))?;
    }
    Ok(())
}

/// Longhorn's `default-setting.yaml` is flat `key: "value"` lines; replace
/// ADM's keys in place and append missing ones, leaving the rest untouched.
fn with_adm_settings(current: &str) -> String {
    let mut lines: Vec<String> = current.lines().map(str::to_owned).collect();
    for (name, value) in ADM_LONGHORN_SETTINGS {
        let line = format!("{name}: \"{value}\"");
        match lines.iter_mut().find(|existing| {
            existing
                .split_once(':')
                .is_some_and(|(key, _)| key.trim() == name)
        }) {
            Some(existing) => *existing = line,
            None => lines.push(line),
        }
    }
    lines.join("\n")
}

/// Longhorn refuses new volumes on a node above this much disk used
/// (100 - `storage-minimal-available-percentage`); the kubelet starts
/// deleting images at the same point (image GC high threshold 85%).
pub const REFUSES_NEW_VOLUMES_PERCENT: u64 = 85;
/// k3s evicts Pods at 95% used (`evictionHard` 5%); this leaves room to act.
pub const EVICTION_NEAR_PERCENT: u64 = 90;

/// One node's real disk, as Longhorn sees its disks (the node's filesystem).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeDisk {
    pub node: String,
    pub maximum: u64,
    pub available: u64,
}

impl NodeDisk {
    pub fn used(&self) -> u64 {
        self.maximum.saturating_sub(self.available)
    }
    pub fn used_percent(&self) -> u64 {
        (self.used() * 100).checked_div(self.maximum).unwrap_or(0)
    }
}

pub fn node_disks(cli: &Cli) -> Result<Vec<NodeDisk>> {
    let mut disks = Vec::new();
    for node in longhorn_objects(cli, READ_LIMIT, "Node")? {
        let name = node["metadata"]["name"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let (mut maximum, mut available) = (0, 0);
        for disk in node["status"]["diskStatus"]
            .as_object()
            .into_iter()
            .flat_map(|d| d.values())
        {
            maximum += disk["storageMaximum"].as_u64().unwrap_or(0);
            available += disk["storageAvailable"].as_u64().unwrap_or(0);
        }
        disks.push(NodeDisk {
            node: name,
            maximum,
            available,
        });
    }
    disks.sort_by(|a, b| a.node.cmp(&b.node));
    Ok(disks)
}

/// Real bytes each namespace's Longhorn volumes hold (per copy), largest first.
pub fn namespace_disk_use(cli: &Cli) -> Result<Vec<(String, u64)>> {
    namespace_disk_use_within(cli, READ_LIMIT)
}

/// `limit` is the lifecycle's; kubectl, in the CLI, has none.
pub fn namespace_disk_use_within(cli: &Cli, limit: Duration) -> Result<Vec<(String, u64)>> {
    let mut totals: std::collections::BTreeMap<String, u64> = Default::default();
    for volume in longhorn_objects(cli, limit, "Volume")? {
        let claim = &volume["status"]["kubernetesStatus"];
        // The shared repository bases volume shows up under whichever
        // workspace last mounted it through its read-only claim; it belongs
        // to the whole installation.
        let namespace = if claim["pvcName"] == "repository-bases" {
            Some("adm-system")
        } else {
            claim["namespace"].as_str()
        };
        if let Some(namespace) = namespace {
            *totals.entry(namespace.to_owned()).or_default() +=
                volume["status"]["actualSize"].as_u64().unwrap_or(0);
        }
    }
    let mut totals: Vec<_> = totals.into_iter().collect();
    totals.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    Ok(totals)
}

/// Why Longhorn could not place a namespace's volumes, from each volume's
/// `Scheduled` condition, e.g. "precheck new replica failed: insufficient storage".
pub fn unscheduled_volumes(cli: &Cli, namespace: &str) -> Result<Vec<String>> {
    Ok(longhorn_objects(cli, READ_LIMIT, "Volume")?
        .iter()
        .filter(|volume| volume["status"]["kubernetesStatus"]["namespace"] == namespace)
        .filter_map(|volume| {
            let condition = volume["status"]["conditions"]
                .as_array()?
                .iter()
                .find(|c| c["type"] == "Scheduled" && c["status"] == "False")?;
            Some(format!(
                "volume {} ({}): {}",
                volume["status"]["kubernetesStatus"]["pvcName"]
                    .as_str()
                    .unwrap_or("?"),
                condition["reason"].as_str().unwrap_or(""),
                condition["message"].as_str().unwrap_or("")
            ))
        })
        .collect())
}

pub fn gib(bytes: u64) -> String {
    format!("{:.1}Gi", bytes as f64 / 1073741824.0)
}

/// Sizes that may be small (repository bases, images): 0 B, 12.0Ki, 3.4Mi, 1.2Gi.
pub fn human_bytes(bytes: u64) -> String {
    match bytes {
        b if b >= 1 << 30 => gib(b),
        b if b >= 1 << 20 => format!("{:.1}Mi", b as f64 / 1048576.0),
        b if b >= 1 << 10 => format!("{:.1}Ki", b as f64 / 1024.0),
        b => format!("{b} B"),
    }
}

/// A node's disk level against Longhorn's line and k3s eviction, with the
/// message `adm doctor` and `adm storage` both print.
pub fn node_disk_level(disk: &NodeDisk) -> (&'static str, Option<String>) {
    let percent = disk.used_percent();
    if percent >= EVICTION_NEAR_PERCENT {
        (
            "error",
            Some(format!(
                "{} is {percent}% used: k3s evicts Pods at 95%.",
                disk.node
            )),
        )
    } else if percent >= REFUSES_NEW_VOLUMES_PERCENT {
        (
            "warning",
            Some(format!(
                "{} is {percent}% used: Longhorn refuses new workspaces above {REFUSES_NEW_VOLUMES_PERCENT}% and the kubelet is deleting unused images.",
                disk.node
            )),
        )
    } else {
        ("ok", None)
    }
}

/// Fails with the full nodes and the biggest workspaces when fewer nodes are
/// under Longhorn's line than a work volume has copies (3, on 3 nodes).
pub fn ensure_room_for_workspace(
    cli: &Cli,
    workspace_name: impl Fn(&str) -> Option<String>,
) -> Result<()> {
    const WORK_VOLUME_COPIES: usize = 3;
    let disks = node_disks(cli).context("read node disk use from Longhorn")?;
    ensure!(
        !disks.is_empty(),
        "Longhorn reports no nodes, so no workspace storage can be placed; check `kubectl -n longhorn-system get nodes.longhorn.io`"
    );
    let full: Vec<&NodeDisk> = disks
        .iter()
        .filter(|disk| disk.used_percent() >= REFUSES_NEW_VOLUMES_PERCENT)
        .collect();
    if disks.len() - full.len() >= WORK_VOLUME_COPIES.min(disks.len()) {
        return Ok(());
    }
    let nodes = full
        .iter()
        .map(|disk| {
            format!(
                "{} is {}% used ({} of {})",
                disk.node,
                disk.used_percent(),
                gib(disk.used()),
                gib(disk.maximum)
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    let biggest = namespace_disk_use(cli)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|(namespace, bytes)| {
            Some(format!("{} {}", workspace_name(&namespace)?, gib(bytes)))
        })
        .take(3)
        .collect::<Vec<_>>();
    let biggest = if biggest.is_empty() {
        String::new()
    } else {
        format!(" Biggest workspaces: {}.", biggest.join(", "))
    };
    bail!(
        "no room for a new workspace: {nodes}. Longhorn refuses new volumes on a node above {REFUSES_NEW_VOLUMES_PERCENT}% disk used, and a workspace needs a copy on {WORK_VOLUME_COPIES} nodes.{biggest} Free space with `docker system prune` in a workspace, `adm destroy`, or `crictl rmi --prune` on the node."
    )
}

/// `adm doctor`'s Disk section: real use per node against Longhorn's line
/// (85%) and k3s eviction (95%), the biggest workspaces, and drift in the
/// Longhorn configuration setup and update apply.
pub fn disk_report(cli: &Cli, workspace_name: impl Fn(&str) -> Option<String>) -> Value {
    let (disks, without_longhorn) = std::thread::scope(|scope| {
        let without_longhorn = scope.spawn(|| runs_without_longhorn(cli));
        (node_disks(cli), without_longhorn.join().unwrap_or(false))
    });
    if without_longhorn {
        return json!({"status":"unavailable","diskUnavailable":NEEDS_LONGHORN,"drift":crate::storage_classes::changed_copies(cli)});
    }
    let disks = match disks {
        Ok(disks) => disks,
        Err(error) => {
            return json!({"status":"unavailable","error":format!("{error:#}"),"action":"ADM requires Longhorn, see deploy/storage.md"});
        }
    };
    let mut problems = Vec::new();
    let nodes: Vec<Value> = disks
        .iter()
        .map(|disk| {
            let percent = disk.used_percent();
            let (level, problem) = node_disk_level(disk);
            if let Some(message) = problem {
                problems.push(json!({"level":level,"message":message}));
            }
            let images = workspaces::kubectl(cli, &["get", "--raw", &format!("/api/v1/nodes/{}/proxy/stats/summary", disk.node)], None)
                .ok()
                .and_then(|summary| serde_json::from_slice::<Value>(&summary).ok())
                .and_then(|summary| summary["node"]["runtime"]["imageFs"]["usedBytes"].as_u64());
            json!({"node":disk.node,"usedPercent":percent,"usedBytes":disk.used(),"maximumBytes":disk.maximum,"imagesBytes":images,"level":level})
        })
        .collect();
    let biggest: Vec<Value> = if problems.is_empty() { Vec::new() } else { namespace_disk_use(cli).unwrap_or_default() }
        .into_iter()
        .filter(|(namespace, _)| namespace.starts_with("adm-") && namespace != "adm-system")
        .take(3)
        .map(|(namespace, bytes)| json!({"workspace":workspace_name(&namespace).unwrap_or(namespace),"bytes":bytes}))
        .collect();
    let mut drift = Vec::new();
    match workspaces::kubectl(
        cli,
        &[
            "get",
            "settings.longhorn.io",
            "-n",
            LONGHORN_NAMESPACE,
            "-o",
            "json",
        ],
        None,
    )
    .ok()
    .and_then(|settings| serde_json::from_slice::<Value>(&settings).ok())
    {
        Some(settings) => {
            for (name, wanted) in ADM_LONGHORN_SETTINGS {
                let current = settings["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|setting| setting["metadata"]["name"] == name)
                    .and_then(|setting| setting["value"].as_str())
                    .unwrap_or("missing");
                if current != wanted {
                    drift.push(format!(
                        "Longhorn setting {name} is {current}, ADM sets {wanted}"
                    ));
                }
            }
        }
        None => drift.push("Longhorn settings could not be read".to_owned()),
    }
    if workspaces::kubectl(
        cli,
        &[
            "get",
            "recurringjobs.longhorn.io",
            FILESYSTEM_TRIM_JOB,
            "-n",
            LONGHORN_NAMESPACE,
            "-o",
            "json",
        ],
        None,
    )
    .is_err()
    {
        drift.push(format!("Longhorn RecurringJob {FILESYSTEM_TRIM_JOB} is missing, so deleted files never free disk"));
    }
    for wanted in [
        scratch_storage_class(),
        replicated_storage_class(disks.len()),
    ] {
        let name = wanted["metadata"]["name"].as_str().unwrap_or_default();
        match workspaces::kubectl(cli, &["get", "storageclass", name, "-o", "json"], None)
            .ok()
            .and_then(|class| serde_json::from_slice::<Value>(&class).ok())
        {
            Some(class) if storage_class_matches(&class, &wanted) => {}
            Some(_) => drift.push(format!("StorageClass {name} differs from what ADM applies")),
            None => drift.push(format!(
                "StorageClass {name} is missing, so no workspace can start"
            )),
        }
    }
    json!({"status":"available","nodes":nodes,"problems":problems,"biggestWorkspaces":biggest,"drift":drift})
}

pub fn print_disk_report(disk: &Value) {
    println!("Disk:");
    if disk["diskUnavailable"].is_string() {
        println!("  not available: disk reports need Longhorn (deploy/storage.md)");
        let changed = disk["drift"].as_array().cloned().unwrap_or_default();
        for message in changed.iter().filter_map(Value::as_str) {
            println!("  Warning: {message}");
        }
        if !changed.is_empty() {
            println!(
                "  Next: run `adm setup` to copy it again; volumes already created stay as they are."
            );
        }
        return;
    }
    if let Some(error) = disk["error"].as_str() {
        println!("  unavailable: {error}");
        if let Some(action) = disk["action"].as_str() {
            println!("  Next: {action}");
        }
        return;
    }
    for node in disk["nodes"].as_array().into_iter().flatten() {
        let images = node["imagesBytes"]
            .as_u64()
            .map(|bytes| format!(", images {}", gib(bytes)))
            .unwrap_or_default();
        println!(
            "  {}: {}% used ({} of {}){images}",
            node["node"].as_str().unwrap_or("?"),
            node["usedPercent"],
            gib(node["usedBytes"].as_u64().unwrap_or(0)),
            gib(node["maximumBytes"].as_u64().unwrap_or(0)),
        );
    }
    let problems = disk["problems"].as_array().cloned().unwrap_or_default();
    for problem in &problems {
        let label = if problem["level"] == "error" {
            "Error"
        } else {
            "Warning"
        };
        println!("  {label}: {}", problem["message"].as_str().unwrap_or(""));
    }
    let biggest: Vec<String> = disk["biggestWorkspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|w| {
            format!(
                "{} {}",
                w["workspace"].as_str().unwrap_or("?"),
                gib(w["bytes"].as_u64().unwrap_or(0))
            )
        })
        .collect();
    if !problems.is_empty() && !biggest.is_empty() {
        println!("  Biggest workspaces: {}", biggest.join(", "));
        println!(
            "  Next: free space with `docker system prune` in a workspace, `adm destroy`, or `crictl rmi --prune` on the node."
        );
    }
    let drift: Vec<&str> = disk["drift"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for message in &drift {
        println!("  Warning: {message}");
    }
    if !drift.is_empty() {
        println!(
            "  Next: run `adm update` to reapply ADM's Longhorn settings (deploy/storage.md)."
        );
    }
}
