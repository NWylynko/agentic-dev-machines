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
use crate::{Cli, workspaces};
use anyhow::{Context, Result};
use serde_json::{Value, json};

pub const SCRATCH_STORAGE_CLASS: &str = "adm-scratch";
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

pub fn scratch_storage_class() -> Value {
    json!({
        "apiVersion":"storage.k8s.io/v1","kind":"StorageClass",
        "metadata":{"name":SCRATCH_STORAGE_CLASS,"labels":{"app.kubernetes.io/managed-by":"adm"}},
        "provisioner":"driver.longhorn.io",
        "reclaimPolicy":"Delete",
        "volumeBindingMode":"WaitForFirstConsumer",
        "allowVolumeExpansion":true,
        "parameters":{"numberOfReplicas":"1","dataLocality":"strict-local","fsType":"ext4","dataEngine":"v1"},
    })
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
    let list = json!({"apiVersion":"v1","kind":"List","items":[scratch_storage_class(),trim]});
    workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&list)?),
    )
    .context("apply the adm-scratch StorageClass and the Longhorn trim job")?;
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
