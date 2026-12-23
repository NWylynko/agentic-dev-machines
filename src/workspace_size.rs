//! A workspace's size: its `--cpu`/`--memory` limits (TASK-310).
//!
//! The lifecycle refuses a size no ready node can hold, at every create (CLI,
//! external MCP, a bot's createAgent) and at `adm resize`, naming the largest
//! node, and warns when a size would push a node's committed limits past its
//! allocatable. Committed limits are the sum of the container limits of every
//! ADM Pod on the node (`app.kubernetes.io/managed-by=adm`): workspace Pods,
//! Docker engine Pods and `/repos` sidecars; init containers don't run beside
//! them and aren't counted.
//!
//! A coding workspace's `--memory` is the limit of its agent's container and,
//! separately, of its Docker engine's (another Pod on the same node), plus the
//! sidecar's own 512Mi: a 4Gi workspace commits about 8.5Gi on its node.
//!
//! `adm resize` changes the namespace's LimitRange (`workspaces::
//! workspace_size_limit_range`), which sizes every later Pod, and the running
//! Pods through their `resize` subresource, so nothing restarts. A change the
//! kubelet doesn't apply (a memory limit below what the container uses) is
//! put back, and the resize fails with the kubelet's reason.

use crate::Cli;
use crate::workspaces::{
    REPOSITORIES_CPU_LIMIT, REPOSITORIES_MEMORY_LIMIT, WORKSPACE_SIZE, Workspace, WorkspaceStore,
    kubectl, kubernetes_quantity, workspace_container_name, workspace_requests,
    workspace_size_limit_range,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const GI: f64 = 1024.0 * 1024.0 * 1024.0;
const MI: f64 = 1024.0 * 1024.0;

/// How long the kubelet gets to apply a resize before it is put back.
/// `ADM_RESIZE_DEADLINE_SECONDS` shortens it in tests.
fn resize_deadline() -> Duration {
    let seconds = std::env::var("ADM_RESIZE_DEADLINE_SECONDS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(60);
    Duration::from_secs(seconds)
}

/// The kubelet has no memory reading for a container yet, so it won't lower
/// its limit (`cannot decrease memory limits: missing container "bot" memory
/// usage`). It tries again by itself, so this isn't a refusal (ADM-210).
fn is_missing_memory_usage(message: &str) -> bool {
    message.contains("missing container") && message.contains("memory usage")
}

/// A node: what it can hold, and what the ADM Pods on it reserve (requests)
/// and commit (limits).
#[derive(Clone, Debug, Default)]
pub struct Node {
    pub name: String,
    /// Why it takes no new workspace; None for a ready, schedulable node.
    pub unusable: Option<&'static str>,
    pub capacity_cpu: f64,
    pub capacity_memory: f64,
    /// Allocatable.
    pub cpu: f64,
    pub memory: f64,
    pub requested_cpu: f64,
    pub requested_memory: f64,
    pub committed_cpu: f64,
    pub committed_memory: f64,
    pub workspaces: usize,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Resource {
    Cpu,
    Memory,
}

impl Resource {
    pub fn key(self) -> &'static str {
        match self {
            Resource::Cpu => "cpu",
            Resource::Memory => "memory",
        }
    }
    pub fn capacity(self, node: &Node) -> f64 {
        match self {
            Resource::Cpu => node.capacity_cpu,
            Resource::Memory => node.capacity_memory,
        }
    }
    pub fn allocatable(self, node: &Node) -> f64 {
        match self {
            Resource::Cpu => node.cpu,
            Resource::Memory => node.memory,
        }
    }
    pub fn requested(self, node: &Node) -> f64 {
        match self {
            Resource::Cpu => node.requested_cpu,
            Resource::Memory => node.requested_memory,
        }
    }
    pub fn committed(self, node: &Node) -> f64 {
        match self {
            Resource::Cpu => node.committed_cpu,
            Resource::Memory => node.committed_memory,
        }
    }
    /// Whether `committed` limits are more than the node can hold: the one
    /// definition for `adm nodes` and the create and resize warnings.
    pub fn overcommits(self, node: &Node, committed: f64) -> bool {
        committed > self.allocatable(node)
    }
    pub fn show(self, value: f64) -> String {
        match self {
            Resource::Cpu => format_cpu(value),
            Resource::Memory => format_memory(value),
        }
    }
}

/// `16Gi`, `11.4Gi`, `512Mi`.
pub fn format_memory(bytes: f64) -> String {
    if bytes >= GI {
        let gibibytes = (bytes / GI * 10.0).round() / 10.0;
        if gibibytes.fract() == 0.0 {
            format!("{gibibytes:.0}Gi")
        } else {
            format!("{gibibytes:.1}Gi")
        }
    } else {
        format!("{:.0}Mi", (bytes / MI).round())
    }
}

/// `4`, `3.5`, `500m`.
pub fn format_cpu(cores: f64) -> String {
    if cores < 1.0 {
        format!("{:.0}m", (cores * 1000.0).round())
    } else if cores.fract() == 0.0 {
        format!("{cores:.0}")
    } else {
        format!("{:.1}", (cores * 10.0).round() / 10.0)
    }
}

pub fn quantity(value: &Value) -> f64 {
    value
        .as_str()
        .and_then(kubernetes_quantity)
        .or_else(|| value.as_f64())
        .unwrap_or(0.0)
}

fn parse(resource: Resource, text: &str) -> Result<f64> {
    let value = kubernetes_quantity(text)
        .filter(|value| *value > 0.0)
        .with_context(|| {
            format!(
                "{} {text} is not a Kubernetes quantity (for example {})",
                resource.key(),
                if resource == Resource::Cpu {
                    "2 or 500m"
                } else {
                    "4Gi or 512Mi"
                }
            )
        })?;
    Ok(value)
}

/// The nodes that take new workspaces. One that reports no allocatable is left
/// out: nothing can be judged against it.
fn read_nodes(cli: &Cli) -> Result<Vec<Node>> {
    let mut nodes = read_all_nodes(cli)?;
    nodes.retain(|node| node.unusable.is_none());
    Ok(nodes)
}

/// Every node, ready or not, with what the ADM Pods on it add up to.
pub fn read_all_nodes(cli: &Cli) -> Result<Vec<Node>> {
    let nodes: Value = serde_json::from_slice(
        &kubectl(cli, &["get", "nodes", "-o", "json"], None).context("read the cluster's nodes")?,
    )?;
    let mut all = Vec::new();
    for node in nodes["items"].as_array().into_iter().flatten() {
        let is_ready = node["status"]["conditions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|condition| condition["type"] == "Ready" && condition["status"] == "True");
        let allocatable = &node["status"]["allocatable"];
        let capacity = &node["status"]["capacity"];
        let unusable = if !is_ready {
            Some("not ready")
        } else if node["spec"]["unschedulable"] == true {
            Some("cordoned")
        } else if quantity(&allocatable["cpu"]) == 0.0 || quantity(&allocatable["memory"]) == 0.0 {
            Some("reports no allocatable")
        } else {
            None
        };
        all.push(Node {
            name: node["metadata"]["name"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            unusable,
            capacity_cpu: quantity(&capacity["cpu"]),
            capacity_memory: quantity(&capacity["memory"]),
            cpu: quantity(&allocatable["cpu"]),
            memory: quantity(&allocatable["memory"]),
            ..Node::default()
        });
    }
    // No node: nothing ADM Pods commit matters.
    if all.is_empty() {
        return Ok(all);
    }
    let pods: Value = serde_json::from_slice(
        &kubectl(
            cli,
            &[
                "get",
                "pods",
                "-A",
                "-l",
                "app.kubernetes.io/managed-by=adm",
                "-o",
                "json",
            ],
            None,
        )
        .context("read ADM's Pods")?,
    )?;
    for pod in pods["items"].as_array().into_iter().flatten() {
        if matches!(
            pod["status"]["phase"].as_str(),
            Some("Succeeded" | "Failed")
        ) {
            continue;
        }
        let Some(node) = all
            .iter_mut()
            .find(|node| pod["spec"]["nodeName"].as_str() == Some(node.name.as_str()))
        else {
            continue;
        };
        // Its Docker engine runs in a Pod of its own.
        let labels = &pod["metadata"]["labels"];
        if labels["adm.dev/workspace-id"].is_string()
            && !labels["adm.dev/docker-engine-of"].is_string()
        {
            node.workspaces += 1;
        }
        for container in pod["spec"]["containers"].as_array().into_iter().flatten() {
            let requests = &container["resources"]["requests"];
            node.requested_cpu += quantity(&requests["cpu"]);
            node.requested_memory += quantity(&requests["memory"]);
            let limits = &container["resources"]["limits"];
            node.committed_cpu += quantity(&limits["cpu"]);
            node.committed_memory += quantity(&limits["memory"]);
        }
    }
    Ok(all)
}

/// Refuses a `--cpu` or `--memory` larger than every ready node's
/// allocatable, naming the largest. With no node to judge by, nothing is
/// refused.
fn refuse_unfittable(nodes: &[Node], cpu: Option<&str>, memory: Option<&str>) -> Result<()> {
    for (resource, text) in [(Resource::Cpu, cpu), (Resource::Memory, memory)] {
        let Some(text) = text else { continue };
        let value = parse(resource, text)?;
        let Some(largest) = nodes
            .iter()
            .max_by(|a, b| resource.allocatable(a).total_cmp(&resource.allocatable(b)))
        else {
            continue;
        };
        ensure!(
            value <= resource.allocatable(largest),
            "{} {text} is more than any node can hold: the largest, {}, has {} allocatable",
            resource.key(),
            largest.name,
            resource.show(resource.allocatable(largest))
        );
    }
    Ok(())
}

/// The limits a new workspace commits on its node: its agent's, a coding
/// workspace's Docker engine's, and the `/repos` sidecar's.
fn footprint(role: &str, repositories: bool, resource: Resource, size: f64) -> f64 {
    let engines = if role == "coding" { 2.0 } else { 1.0 };
    let sidecar = match (repositories, resource) {
        (false, _) => 0.0,
        (true, Resource::Cpu) => kubernetes_quantity(REPOSITORIES_CPU_LIMIT).unwrap_or(0.0),
        (true, Resource::Memory) => kubernetes_quantity(REPOSITORIES_MEMORY_LIMIT).unwrap_or(0.0),
    };
    size * engines + sidecar
}

fn coding_note(role: &str, resource: Resource) -> &'static str {
    match (role, resource) {
        ("coding", Resource::Memory) => {
            " (a coding workspace's --memory counts twice, for its agent and its Docker engine, plus 512Mi for /repos: a 4Gi workspace commits about 8.5Gi)"
        }
        ("coding", Resource::Cpu) => {
            " (a coding workspace's --cpu counts twice, for its agent and its Docker engine, plus 2 for /repos)"
        }
        _ => "",
    }
}

/// Create admission (TASK-310): refuses a spec no node can hold and returns
/// a warning for each resource every node would be overcommitted on.
pub fn admit_create(cli: &Cli, request: &Value) -> Result<Vec<String>> {
    if request["kind"] != "create" {
        return Ok(Vec::new());
    }
    let spec = &request["spec"];
    let cpu = spec["cpu"].as_str().context("create spec needs cpu")?;
    let memory = spec["memory"]
        .as_str()
        .context("create spec needs memory")?;
    let role = spec["role"].as_str().unwrap_or("coding");
    let repositories = spec["repositories"] == true;
    let nodes = read_nodes(cli)?;
    refuse_unfittable(&nodes, Some(cpu), Some(memory))?;
    let mut warnings = Vec::new();
    for (resource, text) in [(Resource::Cpu, cpu), (Resource::Memory, memory)] {
        let adds = footprint(role, repositories, resource, parse(resource, text)?);
        let over = |node: &&Node| resource.overcommits(node, resource.committed(node) + adds);
        if nodes.is_empty() || !nodes.iter().all(|node| over(&node)) {
            continue;
        }
        let roomiest = nodes
            .iter()
            .max_by(|a, b| {
                (resource.allocatable(a) - resource.committed(a))
                    .total_cmp(&(resource.allocatable(b) - resource.committed(b)))
            })
            .expect("nodes is not empty");
        warnings.push(format!(
            "every node would be over its {key} allocatable with this workspace, which commits {adds} of {key} limits{note}. The roomiest, {name}, has {allocatable} allocatable and {committed} committed, {after} after",
            key = resource.key(),
            adds = resource.show(adds),
            note = coding_note(role, resource),
            name = roomiest.name,
            allocatable = resource.show(resource.allocatable(roomiest)),
            committed = resource.show(resource.committed(roomiest)),
            after = resource.show(resource.committed(roomiest) + adds),
        ));
    }
    Ok(warnings)
}

/// One Pod container resize governs: the agent's, or the Docker engine's.
struct Governed {
    pod: String,
    container: String,
    node: Option<String>,
    /// Its resources now, put back if the resize fails.
    resources: Value,
    /// Its resources at the new size.
    resized: Value,
}

fn governed_containers(cli: &Cli, before: &Workspace, after: &Workspace) -> Result<Vec<Governed>> {
    let pods: Value = serde_json::from_slice(&kubectl(
        cli,
        &["get", "pods", "-n", &before.namespace, "-o", "json"],
        None,
    )?)?;
    let mut governed = Vec::new();
    for pod in pods["items"].as_array().into_iter().flatten() {
        if pod["status"]["phase"] != "Running" || !pod["metadata"]["deletionTimestamp"].is_null() {
            continue;
        }
        let labels = &pod["metadata"]["labels"];
        let (container, requests) = if labels["adm.dev/docker-engine-of"].is_string() {
            ("docker", json!({"cpu":"50m","memory":"128Mi"}))
        } else if labels["adm.dev/workspace-id"].as_str() == Some(&before.id) {
            (
                workspace_container_name(&before.role),
                workspace_requests(after),
            )
        } else {
            continue;
        };
        let Some(spec) = pod["spec"]["containers"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|candidate| candidate["name"] == container)
        else {
            continue;
        };
        governed.push(Governed {
            pod: pod["metadata"]["name"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            container: container.to_owned(),
            node: pod["spec"]["nodeName"].as_str().map(str::to_owned),
            resources: spec["resources"].clone(),
            resized: json!({"requests":requests,"limits":{"cpu":after.cpu,"memory":after.memory}}),
        });
    }
    Ok(governed)
}

fn patch_resources(
    cli: &Cli,
    namespace: &str,
    pod: &str,
    container: &str,
    resources: &Value,
) -> Result<()> {
    let patch =
        json!({"spec":{"containers":[{"name":container,"resources":resources}]}}).to_string();
    kubectl(
        cli,
        &[
            "patch",
            "pod",
            pod,
            "-n",
            namespace,
            "--subresource",
            "resize",
            "--type",
            "strategic",
            "-p",
            &patch,
        ],
        None,
    )
    .with_context(|| format!("resize Pod {pod} in place"))?;
    Ok(())
}

/// Waits until the kubelet runs every governed container at its new limits.
/// Fails at once with the kubelet's reason when it reports the resize
/// infeasible or in error, else at the deadline.
fn wait_until_applied(cli: &Cli, namespace: &str, governed: &[Governed]) -> Result<()> {
    let started = Instant::now();
    let deadline = resize_deadline();
    loop {
        let pods: Value = serde_json::from_slice(&kubectl(
            cli,
            &["get", "pods", "-n", namespace, "-o", "json"],
            None,
        )?)?;
        let mut pending = Vec::new();
        let mut unread_memory = None;
        for target in governed {
            let Some(pod) = pods["items"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|pod| pod["metadata"]["name"] == target.pod.as_str())
            else {
                bail!("Pod {} went away during the resize", target.pod);
            };
            for condition in pod["status"]["conditions"].as_array().into_iter().flatten() {
                let stuck = match condition["type"].as_str() {
                    Some("PodResizePending") => condition["reason"] == "Infeasible",
                    Some("PodResizeInProgress") => condition["reason"] == "Error",
                    _ => false,
                };
                if stuck && condition["status"] == "True" {
                    let message = condition["message"].as_str().unwrap_or("no reason given");
                    if is_missing_memory_usage(message) {
                        unread_memory = Some(target.pod.clone());
                        continue;
                    }
                    bail!(
                        "the kubelet did not apply it to Pod {}: {message}",
                        target.pod
                    );
                }
            }
            let applied = pod["status"]["containerStatuses"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|status| status["name"] == target.container.as_str())
                .map(|status| &status["resources"]["limits"]);
            let matches = applied.is_some_and(|limits| {
                ["cpu", "memory"].iter().all(|key| {
                    (quantity(&limits[*key]) - quantity(&target.resized["limits"][*key])).abs()
                        < 0.000_1
                })
            });
            if !matches {
                pending.push(target.pod.clone());
            }
        }
        if pending.is_empty() {
            return Ok(());
        }
        if started.elapsed() > deadline {
            if let Some(pod) = unread_memory {
                bail!(
                    "the kubelet could not read how much memory Pod {pod} uses for {} s, so it did not lower the limit",
                    deadline.as_secs()
                );
            }
            bail!(
                "the kubelet had not applied it to {} after {} s",
                pending.join(", "),
                deadline.as_secs()
            );
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[derive(serde::Serialize)]
pub struct Resized {
    workspace: Workspace,
    /// The Pods whose limits changed.
    pods: Vec<String>,
    warnings: Vec<String>,
}

/// `adm resize` (TASK-310): the outcome, and any overcommit warning.
pub fn resize(
    cli: &Cli,
    store: &mut WorkspaceStore,
    workspace_id: &str,
    cpu: Option<&str>,
    memory: Option<&str>,
) -> Result<Resized> {
    ensure!(
        cpu.is_some() || memory.is_some(),
        "resize needs --cpu, --memory or both"
    );
    let before = store.find(workspace_id)?;
    ensure!(
        before.id == workspace_id,
        "workspace not found: {workspace_id}"
    );
    ensure!(
        before.phase != crate::agent_queue::QUEUED,
        "{} is queued; only a ready workspace can be resized. Its Kueue Workload asks for the size it was created with; resize it once it has started",
        before.name
    );
    ensure!(
        before.phase == "ready",
        "workspace {} is {}; only a ready workspace can be resized",
        before.name,
        before.phase
    );
    for (resource, text) in [(Resource::Cpu, cpu), (Resource::Memory, memory)] {
        if let Some(text) = text {
            parse(resource, text)?;
        }
    }
    let has_limit_range = !kubectl(
        cli,
        &[
            "get",
            "limitrange",
            WORKSPACE_SIZE,
            "-n",
            &before.namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?
    .iter()
    .all(u8::is_ascii_whitespace);
    ensure!(
        has_limit_range,
        "workspace {name} was created before in-place resize, so its size is fixed in its Pod template: run adm update-workspace {name} first; it replaces the Pod, which resets the scratch disk and Docker data, and after that adm resize changes its size in place",
        name = before.name
    );
    let nodes = read_nodes(cli)?;
    refuse_unfittable(&nodes, cpu, memory)?;
    let mut after = before.clone();
    if let Some(cpu) = cpu {
        after.cpu = cpu.to_owned();
    }
    if let Some(memory) = memory {
        after.memory = memory.to_owned();
    }
    let governed = governed_containers(cli, &before, &after)?;

    // On the node it runs on: the committed limits before and after.
    let mut warnings = Vec::new();
    let home = governed.iter().find_map(|target| target.node.clone());
    if let Some(node) = home.and_then(|home| nodes.into_iter().find(|node| node.name == home)) {
        for resource in [Resource::Cpu, Resource::Memory] {
            let before_value = resource.committed(&node);
            let change: f64 = governed
                .iter()
                .filter(|target| target.node.as_deref() == Some(node.name.as_str()))
                .map(|target| {
                    quantity(&target.resized["limits"][resource.key()])
                        - quantity(&target.resources["limits"][resource.key()])
                })
                .sum();
            let after_value = before_value + change;
            if resource.overcommits(&node, after_value) && change > 0.0 {
                warnings.push(format!(
                    "{name} has {allocatable} of {key} allocatable, and its committed {key} limits go from {before} to {after}{note}",
                    name = node.name,
                    allocatable = resource.show(resource.allocatable(&node)),
                    key = resource.key(),
                    before = resource.show(before_value),
                    after = resource.show(after_value),
                    note = coding_note(&before.role, resource),
                ));
            }
        }
    }

    let mut patched = Vec::new();
    let outcome = (|| -> Result<()> {
        for target in &governed {
            patch_resources(
                cli,
                &before.namespace,
                &target.pod,
                &target.container,
                &target.resized,
            )?;
            patched.push(target);
        }
        wait_until_applied(cli, &before.namespace, &governed)?;
        let limit_range = serde_json::to_vec(&workspace_size_limit_range(&after))?;
        kubectl(cli, &["apply", "-f", "-"], Some(&limit_range))
            .context("apply the workspace's LimitRange")?;
        Ok(())
    })();
    if let Err(error) = outcome {
        for target in patched {
            if let Err(put_back) = patch_resources(
                cli,
                &before.namespace,
                &target.pod,
                &target.container,
                &target.resources,
            ) {
                eprintln!(
                    "adm lifecycle: resize of {} ({}): could not put Pod {} back: {put_back:#}",
                    before.name, before.id, target.pod
                );
            }
        }
        bail!(
            "resize refused: {error:#}. {} keeps {} CPU and {} memory",
            before.name,
            before.cpu,
            before.memory
        );
    }
    let workspace = store.set_workspace_size(&before.id, &after.cpu, &after.memory)?;
    Ok(Resized {
        workspace,
        pods: governed.into_iter().map(|target| target.pod).collect(),
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_read_like_kubernetes_quantities() {
        assert_eq!(format_memory(16.0 * GI), "16Gi");
        assert_eq!(format_memory(1.5 * GI), "1.5Gi");
        assert_eq!(format_memory(512.0 * MI), "512Mi");
        assert_eq!(format_cpu(8.0), "8");
        assert_eq!(format_cpu(3.5), "3.5");
        assert_eq!(format_cpu(0.5), "500m");
    }

    #[test]
    fn a_4gi_coding_workspace_commits_about_8_5gi() {
        assert_eq!(
            format_memory(footprint("coding", true, Resource::Memory, 4.0 * GI)),
            "8.5Gi"
        );
        assert_eq!(
            footprint("bot", false, Resource::Memory, 4.0 * GI),
            4.0 * GI
        );
    }
}
