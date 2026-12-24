use crate::storage_classes::{self, Storage};
use crate::{Cli, lifecycle, longhorn_storage, workspaces};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::fs;

pub fn install(cli: &Cli, image: &str, storage_class: &str, storage: &Storage) -> Result<()> {
    ensure!(
        cli.lifecycle_namespace == "adm-system",
        "automatic setup requires lifecycle namespace adm-system; select --lifecycle-namespace adm-system or install a custom control plane manually"
    );
    let explicit_token = cli
        .lifecycle_token_file
        .as_deref()
        .map(|path| {
            let token = fs::read_to_string(path).context("read lifecycle bearer token file")?;
            let token = token.trim().to_owned();
            ensure!(!token.is_empty(), "lifecycle bearer token file is empty");
            Ok(token)
        })
        .transpose()?;

    // First, so ADM's own adm-replicated exists before the lifecycle's class
    // is checked on a fresh cluster (TASK-87).
    let without_longhorn = match storage {
        Storage::Copies(_) => true,
        Storage::Longhorn => false,
        Storage::AsInstalled => longhorn_storage::runs_without_longhorn(cli),
    };
    match storage {
        Storage::Copies(copies) => storage_classes::apply_copies(cli, copies)?,
        Storage::AsInstalled if without_longhorn => {
            eprintln!("adm: setup: ADM runs without Longhorn; its StorageClasses stay as they are");
        }
        Storage::Longhorn | Storage::AsInstalled => {
            longhorn_storage::configure_longhorn_for_adm(cli)?;
        }
    }
    eprintln!("adm: setup: checking StorageClass {storage_class}");
    let class: Value = serde_json::from_slice(&workspaces::kubectl(
        cli,
        &["get", "storageclass", storage_class, "-o", "json"],
        None,
    )?)
    .context("decode lifecycle StorageClass")?;
    let provisioner = class["provisioner"]
        .as_str()
        .context("lifecycle StorageClass has no provisioner")?;
    ensure!(
        provisioner != "rancher.io/local-path" || storage_classes::node_local_accepted(&class),
        "automatic setup requires portable lifecycle storage; StorageClass {storage_class} uses node-local rancher.io/local-path"
    );

    let mut resources = load_manifest(cli)?;
    // Applied below only once its public URL is set (TASK-238).
    let mut external_mcp = take_external_mcp(&mut resources);
    let namespace = resources
        .iter()
        .find(|resource| {
            resource["kind"] == "Namespace" && resource["metadata"]["name"] == "adm-system"
        })
        .context("lifecycle manifest has no adm-system Namespace")?
        .clone();
    let claim = resources
        .iter_mut()
        .find(|resource| {
            resource["kind"] == "PersistentVolumeClaim"
                && resource["metadata"]["name"] == "adm-lifecycle-state"
        })
        .context("lifecycle manifest has no adm-lifecycle-state PersistentVolumeClaim")?;
    claim["spec"]["storageClassName"] = json!(storage_class);
    let bases = &mut resources
        .iter_mut()
        .find(|resource| {
            resource["kind"] == "PersistentVolumeClaim"
                && resource["metadata"]["name"] == "adm-repository-bases"
        })
        .context("lifecycle manifest has no adm-repository-bases PersistentVolumeClaim")?["spec"];
    bases["storageClassName"] = json!(storage_class);
    if let Some(modes) = bases_access_modes(&installed_bases_claim(cli)?, without_longhorn) {
        bases["accessModes"] = modes;
    }
    let deployment = resources
        .iter_mut()
        .find(|resource| {
            resource["kind"] == "Deployment" && resource["metadata"]["name"] == "adm-lifecycle"
        })
        .context("lifecycle manifest has no adm-lifecycle Deployment")?;
    let pod = &mut deployment["spec"]["template"]["spec"];
    for kind in ["initContainers", "containers"] {
        let containers = pod[kind]
            .as_array_mut()
            .with_context(|| format!("lifecycle manifest has no {kind}"))?;
        ensure!(
            !containers.is_empty(),
            "lifecycle manifest has empty {kind}"
        );
        for container in containers {
            container["image"] = json!(image);
            if container["name"] == "lifecycle" {
                crate::client_release::set_lifecycle_release(container, &cli.project_dir)?;
            }
        }
    }
    // The failover sweep (TASK-91) and the node cache's LRU sweep (TASK-176)
    // run the release's control image too.
    for (kind, name) in [
        ("Deployment", "adm-failover"),
        ("DaemonSet", "adm-node-cache"),
    ] {
        let workload = resources
            .iter_mut()
            .find(|resource| resource["kind"] == kind && resource["metadata"]["name"] == name)
            .with_context(|| format!("lifecycle manifest has no {name} {kind}"))?;
        for container in workload["spec"]["template"]["spec"]["containers"]
            .as_array_mut()
            .with_context(|| format!("{name} {kind} has no containers"))?
        {
            container["image"] = json!(image);
            // So adm doctor can name the release of each replica (ADM-226).
            if name == "adm-failover" {
                set_pod_release(container, &cli.project_dir)?;
            }
        }
    }

    // The new lifecycle has no ADM_DEFAULT_MODEL or ADM_DEFAULT_TIMEZONE: keep
    // the installed one's to store as settings once it answers (TASK-255, ADM-153).
    crate::installation_defaults::remember_defaults_to_move(cli)?;
    eprintln!("adm: setup: provisioning lifecycle control plane");
    workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&namespace)?),
    )?;
    install_token(cli, explicit_token.as_deref())?;
    let serve_external_mcp = crate::external_mcp::configured_url(cli)?;
    match &serve_external_mcp {
        Some(url) => {
            eprintln!("adm: setup: serving the external MCP at {url}");
            configure_external_mcp(cli, &mut external_mcp, image)?;
            resources.extend(external_mcp);
        }
        None => eprintln!(
            "adm: setup: the external MCP for Claude is not served: it has no public URL; set one with adm external-mcp url https://HOST/mcp"
        ),
    }
    let manifest = json!({"apiVersion":"v1","kind":"List","items":resources});
    workspaces::kubectl(
        cli,
        &["apply", "-f", "-"],
        Some(&serde_json::to_vec(&manifest)?),
    )?;
    eprintln!("adm: setup: waiting for lifecycle control plane");
    workspaces::kubectl(
        cli,
        &[
            "-n",
            "adm-system",
            "rollout",
            "status",
            "deployment/adm-lifecycle",
            "--timeout=180s",
        ],
        None,
    )
    .map_err(|error| match unbound_repository_bases(cli, storage_class) {
        Some(reason) => error.context(reason),
        None => error,
    })?;
    // Its replicas become ready only once the new lifecycle answers with
    // their release, so this waits after the lifecycle's rollout.
    if serve_external_mcp.is_some() {
        wait_for_external_mcp_rollout(cli)?;
    }
    Ok(())
}

/// Null before the first setup.
fn installed_bases_claim(cli: &Cli) -> Result<Value> {
    let claim = workspaces::kubectl(
        cli,
        &[
            "get",
            "pvc",
            "adm-repository-bases",
            "-n",
            "adm-system",
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?;
    if claim.iter().all(u8::is_ascii_whitespace) {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&claim).context("decode PersistentVolumeClaim adm-repository-bases")
}

/// What the bases' claim asks for instead of the manifest's ReadWriteMany
/// (ADM-295). A claim that exists keeps its modes, which can't change. A new
/// one without Longhorn is for the lifecycle alone: workspaces don't share it.
fn bases_access_modes(installed: &Value, without_longhorn: bool) -> Option<Value> {
    let modes = &installed["spec"]["accessModes"];
    if modes.is_array() {
        Some(modes.clone())
    } else {
        (without_longhorn && installed.is_null()).then(|| json!(["ReadWriteOnce"]))
    }
}

fn load_manifest(cli: &Cli) -> Result<Vec<Value>> {
    let path = cli.project_dir.join("deploy/lifecycle/control-plane.yaml");
    let manifest_bytes = workspaces::kubectl(
        cli,
        &[
            "create",
            "--dry-run=client",
            "--validate=false",
            "-f",
            path.to_str()
                .context("lifecycle manifest path must be UTF-8")?,
            "-o",
            "json",
        ],
        None,
    )
    .context("load packaged lifecycle control-plane manifest")?;
    serde_json::Deserializer::from_slice(&manifest_bytes)
        .into_iter::<Value>()
        .collect::<serde_json::Result<Vec<_>>>()
        .context("decode lifecycle control-plane manifest")
}

/// Every resource of the external MCP (TASK-238) is named adm-external-mcp.
const EXTERNAL_MCP: &str = "adm-external-mcp";
/// The release files the external MCP's `adm` reads as its project dir.
const EXTERNAL_MCP_RELEASE_FILES: [&str; 6] = [
    "VERSION",
    "CONTROL_IMAGE",
    "CODE_IMAGE",
    "BOT_IMAGE",
    "WORKSPACE_IMAGE",
    "REPOSITORIES_IMAGE",
];

fn take_external_mcp(resources: &mut Vec<Value>) -> Vec<Value> {
    let (external, rest) = std::mem::take(resources)
        .into_iter()
        .partition(|resource| resource["metadata"]["name"] == EXTERNAL_MCP);
    *resources = rest;
    external
}

/// Points the external MCP at the release image and hands its `adm` the
/// client's release files (VERSION and images) in ConfigMap
/// adm-external-mcp-release, so it creates workspaces from the cluster's
/// release and passes the lifecycle's release check.
fn configure_external_mcp(cli: &Cli, resources: &mut Vec<Value>, image: &str) -> Result<()> {
    for kind in [
        "ServiceAccount",
        "ClusterRoleBinding",
        "Deployment",
        "Service",
    ] {
        ensure!(
            resources.iter().any(|resource| resource["kind"] == kind),
            "lifecycle manifest has no adm-external-mcp {kind}"
        );
    }
    for resource in resources.iter_mut().filter(|r| r["kind"] == "Deployment") {
        for container in resource["spec"]["template"]["spec"]["containers"]
            .as_array_mut()
            .context("adm-external-mcp Deployment has no containers")?
        {
            container["image"] = json!(image);
            set_pod_release(container, &cli.project_dir)?;
        }
    }
    let mut release = serde_json::Map::new();
    for file in EXTERNAL_MCP_RELEASE_FILES {
        match fs::read_to_string(cli.project_dir.join(file)) {
            Ok(value) => {
                release.insert(file.to_owned(), json!(value.trim()));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error).with_context(|| format!("read release file {file}")),
        }
    }
    // Before the Deployment, so a new Pod never mounts the previous release's
    // files (ADM-182).
    resources.insert(
        0,
        json!({
            "apiVersion":"v1","kind":"ConfigMap",
            "metadata":{"name":"adm-external-mcp-release","namespace":cli.lifecycle_namespace},
            "data":release,
        }),
    );
    Ok(())
}

/// Names the installing client's release (`ADM_RELEASE`) in a container of a
/// Pod template, for the external MCP and adm-failover. The external MCP can't
/// take it from the shared release ConfigMap, which a running Pod of the
/// previous ReplicaSet would see change under it (ADM-182): its readiness
/// compares it with the lifecycle's, and a new release always changes the
/// template, so it always rolls out.
fn set_pod_release(container: &mut Value, project_dir: &std::path::Path) -> Result<()> {
    if container["env"].is_null() {
        container["env"] = json!([]);
    }
    let env = container["env"]
        .as_array_mut()
        .context("control-plane container env is not a list")?;
    env.retain(|variable| variable["name"] != "ADM_RELEASE");
    if let Some(release) = crate::client_release::installed_release(project_dir)? {
        env.push(json!({"name":"ADM_RELEASE","value":release}));
    }
    Ok(())
}

/// Waits for the external MCP's rollout, so setup and update never finish
/// with a replica left on the previous release (ADM-182).
pub fn wait_for_external_mcp_rollout(cli: &Cli) -> Result<()> {
    eprintln!("adm: waiting for the external MCP rollout");
    workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "rollout",
            "status",
            "deployment/adm-external-mcp",
            "--timeout=180s",
        ],
        None,
    )
    .context("the external MCP did not finish rolling out to this release; a replica left on another release than the lifecycle takes no traffic (it is not ready). See why with kubectl -n adm-system describe pods -l app.kubernetes.io/name=adm-external-mcp, and adm doctor")?;
    Ok(())
}

/// The external MCP's resources ready to apply with `image`, or None while
/// it has no public URL.
pub fn external_mcp_resources(cli: &Cli, image: &str) -> Result<Option<Vec<Value>>> {
    if crate::external_mcp::configured_url(cli)?.is_none() {
        return Ok(None);
    }
    let mut resources = take_external_mcp(&mut load_manifest(cli)?);
    configure_external_mcp(cli, &mut resources, image)?;
    Ok(Some(resources))
}

/// The image the installed lifecycle container runs.
pub fn running_controller_image(cli: &Cli) -> Result<String> {
    let deployment: Value = serde_json::from_slice(&workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "get",
            "deployment",
            "adm-lifecycle",
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode the adm-lifecycle Deployment")?;
    deployment["spec"]["template"]["spec"]["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|container| container["name"] == "lifecycle")
        .and_then(|container| container["image"].as_str())
        .map(str::to_owned)
        .context("the adm-lifecycle Deployment has no lifecycle container image; run adm setup")
}

/// Why the lifecycle cannot start when its shared repository bases volume
/// (ReadWriteMany, TASK-113) never bound, or None when it is bound.
fn unbound_repository_bases(cli: &Cli, storage_class: &str) -> Option<String> {
    let claim: Value = serde_json::from_slice(
        &workspaces::kubectl(
            cli,
            &[
                "get",
                "pvc",
                "adm-repository-bases",
                "-n",
                "adm-system",
                "-o",
                "json",
            ],
            None,
        )
        .ok()?,
    )
    .ok()?;
    if claim["status"]["phase"] == "Bound" {
        return None;
    }
    let events: Value = workspaces::kubectl(
        cli,
        &[
            "get",
            "events",
            "-n",
            "adm-system",
            "--field-selector",
            "involvedObject.name=adm-repository-bases",
            "-o",
            "json",
        ],
        None,
    )
    .ok()
    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    .unwrap_or_default();
    let last = events["items"]
        .as_array()
        .and_then(|items| items.last())
        .and_then(|event| event["message"].as_str())
        .unwrap_or("no events");
    let shared = claim["spec"]["accessModes"]
        .as_array()
        .is_none_or(|modes| modes.contains(&json!("ReadWriteMany")));
    let needs = if shared {
        format!("StorageClass {storage_class} must support ReadWriteMany, see deploy/storage.md")
    } else {
        format!("it needs a volume from StorageClass {storage_class}")
    };
    Some(format!(
        "the shared repository bases volume adm-system/adm-repository-bases is {} ({last}); {needs}",
        claim["status"]["phase"].as_str().unwrap_or("not bound")
    ))
}

fn install_token(cli: &Cli, explicit_token: Option<&str>) -> Result<()> {
    let existing = workspaces::kubectl(
        cli,
        &[
            "-n",
            "adm-system",
            "get",
            "secret",
            "adm-lifecycle-token",
            "--ignore-not-found",
            "-o",
            "name",
        ],
        None,
    )?;
    if !existing.is_empty() {
        if let Some(explicit_token) = explicit_token {
            ensure!(
                lifecycle::kubernetes_token(cli)? == explicit_token,
                "the lifecycle token file does not match the existing adm-system/adm-lifecycle-token Secret; select the matching credential; setup will not rotate an existing token"
            );
        }
        return Ok(());
    }
    let token = explicit_token.map(str::to_owned).unwrap_or_else(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    });
    workspaces::kubectl(
        cli,
        &[
            "-n",
            "adm-system",
            "create",
            "secret",
            "generic",
            "adm-lifecycle-token",
            "--from-file=token=/dev/stdin",
        ],
        Some(token.as_bytes()),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bases_claim_keeps_its_access_modes_and_is_shared_only_with_longhorn() {
        let claim = |mode: &str| json!({"spec":{"accessModes":[mode]}});
        for without_longhorn in [false, true] {
            for mode in ["ReadWriteMany", "ReadWriteOnce"] {
                assert_eq!(
                    bases_access_modes(&claim(mode), without_longhorn),
                    Some(json!([mode]))
                );
            }
        }
        assert_eq!(bases_access_modes(&Value::Null, false), None);
        assert_eq!(
            bases_access_modes(&Value::Null, true),
            Some(json!(["ReadWriteOnce"]))
        );
    }
}
