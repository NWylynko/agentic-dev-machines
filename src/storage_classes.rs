//! ADM's two StorageClasses on a cluster without Longhorn (ADM-295). Every
//! workspace, bot and update uses the names `adm-replicated` and
//! `adm-scratch`; here they are copies of two classes that the person running
//! `adm setup` picks. The copies are the record of that choice:
//! `longhorn_storage::runs_without_longhorn` reads their provisioner.
use crate::cluster_requirements::{get, get_if_there};
use crate::longhorn_storage::{
    LONGHORN_PROVISIONER, REPLICATED_STORAGE_CLASS, SCRATCH_STORAGE_CLASS, storage_class_matches,
};
use crate::{Cli, workspaces};
use anyhow::{Context, Result, bail, ensure};
use clap::Args;
use serde_json::{Value, json};
use std::io::{self, IsTerminal, Write};

/// The class a copy was made from.
const COPIED_FROM: &str = "adm.dev/copied-from";
/// On a copy of node-local storage that the person accepted for work volumes.
const NODE_LOCAL: &str = "adm.dev/node-local";
const LOCAL_PATH: &str = "rancher.io/local-path";

#[derive(Args, Default)]
pub struct StorageOptions {
    /// Install on a cluster that has no Longhorn; deploy/storage.md says what ADM then does without
    #[arg(long)]
    pub without_longhorn: bool,
    /// Without Longhorn: the StorageClass for workspaces' files and ADM's own state
    #[arg(long, value_name = "NAME", requires = "without_longhorn")]
    pub work_storage_class: Option<String>,
    /// Without Longhorn: the StorageClass for scratch disks, deleted with their Pod
    #[arg(long, value_name = "NAME", requires = "without_longhorn")]
    pub scratch_storage_class: Option<String>,
    /// Without Longhorn: accept a work class that keeps each workspace on one node
    #[arg(long, requires = "without_longhorn")]
    pub allow_node_local_storage: bool,
}

/// What `setup_control_plane::install` does about ADM's StorageClasses.
pub enum Storage {
    /// Longhorn's, with its settings.
    Longhorn,
    /// Copies of the classes picked in setup: work, then scratch.
    Copies([Value; 2]),
    /// Whatever setup decided: an update never switches.
    AsInstalled,
}

pub enum LonghornPresence {
    Installed,
    /// Neither its settings nor its CSI driver is there.
    Absent,
    /// Its driver without its settings.
    Incomplete,
}

/// An error, never `Absent`, when the cluster didn't answer.
pub fn longhorn_presence(cli: &Cli) -> Result<LonghornPresence> {
    let settings = get_if_there(
        cli,
        &[
            "get",
            "configmap",
            "longhorn-default-setting",
            "-n",
            "longhorn-system",
        ],
    )?;
    if !settings.is_null() {
        return Ok(LonghornPresence::Installed);
    }
    let driver = get_if_there(cli, &["get", "csidriver", LONGHORN_PROVISIONER])?;
    Ok(if driver.is_null() {
        LonghornPresence::Absent
    } else {
        LonghornPresence::Incomplete
    })
}

/// Whether the person accepted in setup that volumes of this class stay on one node.
pub fn node_local_accepted(class: &Value) -> bool {
    class["metadata"]["annotations"][NODE_LOCAL] == "accepted"
}

pub fn copied_from(class: &Value) -> Option<&str> {
    class["metadata"]["annotations"][COPIED_FROM].as_str()
}

const WITHOUT_LONGHORN: &str = "ADM runs without Longhorn on this cluster. What that means:
  - Nothing may limit a scratch disk. Some storage ignores the size of a volume, local-path for one: a workspace can then fill its node's disk, which other workspaces and ADM itself may share.
  - On node-local storage a workspace can't leave its node. While that node is down, the workspace waits, and if the node's disk is lost, so are its files. The same goes for ADM's own state.
  - ADM can't report disk use (adm storage, the DISK column, adm doctor) or check for room before a create.
  - Each workspace downloads and keeps its own copy of a repository.
The whole list is in deploy/storage.md.";

/// Asks for, or takes from the options, the classes ADM copies. Changes nothing.
pub fn choose(cli: &Cli, options: &StorageOptions, configured: &str) -> Result<[Value; 2]> {
    let installed = |name: &str| get_if_there(cli, &["get", "storageclass", name]);
    let recorded = [
        installed(REPLICATED_STORAGE_CLASS)?,
        installed(SCRATCH_STORAGE_CLASS)?,
    ];
    let already = recorded.iter().all(|class| copied_from(class).is_some());
    let asks = io::stdin().is_terminal() && !already;
    println!("{WITHOUT_LONGHORN}");
    if asks && !options.without_longhorn {
        ensure!(
            yes("Install without Longhorn?")?,
            "ADM isn't installed, and nothing was changed. Install Longhorn first (deploy/storage.md), or run adm setup again to do without it"
        );
    }
    if asks && (options.work_storage_class.is_none() || options.scratch_storage_class.is_none()) {
        println!("StorageClasses in this cluster:");
        for class in get(cli, &["get", "storageclass"])?["items"]
            .as_array()
            .into_iter()
            .flatten()
        {
            println!(
                "  {} ({})",
                class["metadata"]["name"].as_str().unwrap_or("?"),
                class["provisioner"].as_str().unwrap_or("?")
            );
        }
    }
    let pick = |given: &Option<String>, recorded: &Value, label: &str, default: Option<&str>| {
        if let Some(name) = given.as_deref().or_else(|| copied_from(recorded)) {
            return Ok(name.to_owned());
        }
        ensure!(
            asks,
            "without Longhorn, name the storage to use: adm setup --without-longhorn --work-storage-class NAME --scratch-storage-class NAME. Nothing was changed"
        );
        ask(label, default)
    };
    let work = pick(
        &options.work_storage_class,
        &recorded[0],
        "StorageClass for work (kept)",
        Some(configured).filter(|name| *name != REPLICATED_STORAGE_CLASS),
    )?;
    let scratch = pick(
        &options.scratch_storage_class,
        &recorded[1],
        "StorageClass for scratch (deleted with the Pod)",
        Some(&work),
    )?;
    let work_source = source(cli, &work, &recorded[0])?;
    let scratch_source = source(cli, &scratch, &recorded[1])?;
    let node_local = work_source["provisioner"] == LOCAL_PATH;
    if node_local
        && !options.allow_node_local_storage
        && !(copied_from(&recorded[0]) == Some(&work) && node_local_accepted(&recorded[0]))
    {
        let question = format!(
            "StorageClass {work} is node-local: workspaces and ADM's own state stay on one node, and are lost with its disk"
        );
        ensure!(
            asks && yes(&format!("{question}. Use it?"))?,
            "{question}. Pick another class, or accept that with --without-longhorn --allow-node-local-storage. Nothing was changed"
        );
    }
    if scratch_source["provisioner"] == LOCAL_PATH {
        println!(
            "Nothing limits a scratch disk on {scratch}: a workspace can fill its node's disk."
        );
    }
    Ok([
        copy(REPLICATED_STORAGE_CLASS, &work, &work_source, node_local),
        copy(SCRATCH_STORAGE_CLASS, &scratch, &scratch_source, false),
    ])
}

/// The class to copy, or the copy itself when its source is gone since.
fn source(cli: &Cli, name: &str, recorded: &Value) -> Result<Value> {
    ensure!(
        name != REPLICATED_STORAGE_CLASS && name != SCRATCH_STORAGE_CLASS,
        "{name} is the name of ADM's own copy; name the StorageClass to copy. Nothing was changed"
    );
    let class = get_if_there(cli, &["get", "storageclass", name])?;
    if class.is_null() && copied_from(recorded) == Some(name) {
        return Ok(recorded.clone());
    }
    ensure!(
        !class.is_null(),
        "the cluster has no StorageClass {name}. Nothing was changed"
    );
    ensure!(
        class["provisioner"] != "kubernetes.io/no-provisioner",
        "StorageClass {name} makes no volumes by itself (kubernetes.io/no-provisioner), and ADM needs one per workspace. Nothing was changed"
    );
    Ok(class)
}

/// Always deleted with its claim: with Retain, every Pod start would leave a
/// scratch disk behind. Always bound where the Pod starts.
fn copy(name: &str, source_name: &str, source: &Value, node_local: bool) -> Value {
    let mut class = json!({
        "apiVersion":"storage.k8s.io/v1","kind":"StorageClass",
        "metadata":{"name":name,"labels":{"app.kubernetes.io/managed-by":"adm"},"annotations":{COPIED_FROM:source_name}},
        "provisioner":source["provisioner"],
        "reclaimPolicy":"Delete",
        "volumeBindingMode":"WaitForFirstConsumer",
    });
    if node_local {
        class["metadata"]["annotations"][NODE_LOCAL] = json!("accepted");
    }
    for key in [
        "parameters",
        "mountOptions",
        "allowVolumeExpansion",
        "allowedTopologies",
    ] {
        if !source[key].is_null() {
            class[key] = source[key].clone();
        }
    }
    class
}

/// For `adm doctor`: copies that no longer are what their source says.
pub fn changed_copies(cli: &Cli) -> Vec<String> {
    [REPLICATED_STORAGE_CLASS, SCRATCH_STORAGE_CLASS]
        .into_iter()
        .filter_map(|name| {
            let class = get_if_there(cli, &["get", "storageclass", name]).ok()?;
            let from = copied_from(&class)?;
            let source = get_if_there(cli, &["get", "storageclass", from]).ok()?;
            (!source.is_null() && !storage_class_matches(&class, &copy(name, from, &source, false)))
                .then(|| {
                    format!("StorageClass {name} is a copy of {from}, which has changed since")
                })
        })
        .collect()
}

pub fn apply_copies(cli: &Cli, copies: &[Value; 2]) -> Result<()> {
    for class in copies {
        eprintln!(
            "adm: setup: StorageClass {} is a copy of {}",
            class["metadata"]["name"].as_str().unwrap_or("?"),
            copied_from(class).unwrap_or("?")
        );
        crate::longhorn_storage::ensure_storage_class(cli, class)?;
    }
    let list = json!({"apiVersion":"v1","kind":"List","items":copies});
    workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&list)?),
    )
    .context("apply the adm-replicated and adm-scratch StorageClasses")?;
    Ok(())
}

fn read_answer(label: &str) -> Result<String> {
    print!("{label}: ");
    io::stdout().flush()?;
    let mut answer = String::new();
    ensure!(
        io::stdin().read_line(&mut answer)? != 0,
        "setup input ended; nothing was changed"
    );
    Ok(answer.trim().to_owned())
}

fn ask(label: &str, default: Option<&str>) -> Result<String> {
    let label = match default {
        Some(default) => format!("{label} [{default}]"),
        None => label.to_owned(),
    };
    let answer = read_answer(&label)?;
    match (answer.is_empty(), default) {
        (false, _) => Ok(answer),
        (true, Some(default)) => Ok(default.to_owned()),
        (true, None) => bail!("no StorageClass given; nothing was changed"),
    }
}

fn yes(question: &str) -> Result<bool> {
    Ok(matches!(
        read_answer(&format!("{question} (yes/no) [no]"))?
            .to_ascii_lowercase()
            .as_str(),
        "yes" | "y"
    ))
}
