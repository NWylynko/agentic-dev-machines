use crate::{Cli, print_json, workspaces};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::process::Command;

pub fn doctor(cli: &Cli, storage_class: &str, json_output: bool) -> Result<()> {
    // Beside the rest, which takes longer: it asks every workspace.
    let (requirements, mut report) = std::thread::scope(|scope| {
        let requirements = scope.spawn(|| crate::cluster_requirements::check(cli, storage_class));
        let report = inspect(cli, storage_class);
        (requirements.join(), report)
    });
    let requirements =
        requirements.map_err(|_| anyhow::anyhow!("the check of ADM's requirements panicked"))?;
    report["requirements"] = json!(requirements);
    if json_output {
        print_json(&report)
    } else {
        crate::cluster_requirements::print(&requirements);
        print_doctor_report(&report);
        Ok(())
    }
}

fn inspect(cli: &Cli, storage_class: &str) -> Value {
    let tools = ["node", "git", "gh"].map(|name| {
        (
            name,
            Command::new(name)
                .arg("--version")
                .output()
                .is_ok_and(|output| output.status.success()),
        )
    });
    let cluster = inspect_nodes(cli);
    let (nodes, cluster_error) = match cluster {
        Ok(nodes) => (nodes, None),
        Err(error) => (json!(null), Some(format!("{error:#}"))),
    };
    let storage = match inspect_storage(cli, storage_class) {
        Ok(storage) => storage,
        Err(error) => json!({
            "name": storage_class,
            "status": "unavailable",
            "error": format!("{error:#}"),
            "action": "Configure a replicated StorageClass as described in deploy/storage.md, or inspect an existing class with adm doctor --storage-class NAME.",
        }),
    };
    let connection = if cli.lifecycle_forward {
        "command-scoped-port-forward"
    } else {
        "explicit-url"
    };
    // A failed command-scoped port-forward is reported here rather than
    // ending the command, so the rest of the report still prints.
    let health = match &cli.lifecycle_connect_error {
        Some(error) => Err((error.clone(), true)),
        None => cli
            .request_lifecycle("GET", "/health", None)
            .map_err(|error| {
                let unreachable = is_lifecycle_transport_error(&error);
                (format!("{error:#}"), unreachable)
            }),
    };
    let lifecycle_reachable = cli.lifecycle_connect_error.is_none();
    let lifecycle = match health {
        Ok(mut health) => {
            health["url"] = json!(cli.lifecycle_url);
            health["connection"] = json!(connection);
            health
        }
        Err((error, unreachable)) => {
            let diagnosis = unreachable.then(|| diagnose_unreachable_lifecycle(cli));
            json!({
                "status":"unavailable",
                "url":lifecycle_reachable.then_some(&cli.lifecycle_url),
                "connection":connection,
                "error":error,
                "reason":diagnosis.as_ref().map(|diagnosis| &diagnosis.reason),
                "action":diagnosis
                    .and_then(|diagnosis| diagnosis.action)
                    .unwrap_or_else(|| crate::lifecycle::setup_guidance(cli)),
            })
        }
    };
    let providers = match if lifecycle_reachable {
        provider_logins(cli)
    } else {
        Err(anyhow::anyhow!("the lifecycle service is unreachable"))
    } {
        Ok(providers) => json!(providers),
        Err(error) => json!({
            "status": "unavailable",
            "error": format!("{error:#}"),
        }),
    };
    let infisical = if lifecycle_reachable {
        crate::infisical::infisical_status(cli)
    } else {
        json!({"status":"unavailable","error":"the lifecycle service is unreachable"})
    };
    // Fetched only when a node has a problem and its biggest workspaces are named.
    let names = std::cell::OnceCell::<std::collections::HashMap<String, String>>::new();
    let workspace_name = |namespace: &str| {
        names
            .get_or_init(|| {
                lifecycle_reachable
                    .then(|| cli.request_lifecycle("GET", "/v1/workspaces", None).ok())
                    .flatten()
                    .and_then(|list| list.as_array().cloned())
                    .into_iter()
                    .flatten()
                    .filter_map(|w| {
                        Some((
                            w["namespace"].as_str()?.to_owned(),
                            w["name"].as_str()?.to_owned(),
                        ))
                    })
                    .collect()
            })
            .get(namespace)
            .cloned()
    };
    let disk = crate::longhorn_storage::disk_report(cli, workspace_name);
    let workspaces = if lifecycle_reachable {
        cli.request_lifecycle("GET", "/v1/workspaces", None)
            .map_err(|error| format!("{error:#}"))
    } else {
        Err("the lifecycle service is unreachable".to_owned())
    };
    let (caches, models) = match &workspaces {
        Ok(workspaces) => (
            replicated_caches(cli, workspaces),
            models_harnesses_cannot_run(workspaces),
        ),
        Err(error) => {
            let unavailable = json!({"status":"unavailable","error":error});
            (unavailable.clone(), unavailable)
        }
    };
    let health = match &workspaces {
        Ok(workspaces) => workspace_health(workspaces, lifecycle["release"].as_str()),
        Err(error) => json!({"status":"unavailable","error":error}),
    };
    let github = if lifecycle_reachable {
        crate::repos::github_status(cli)
    } else {
        json!({"status":"unavailable","error":"the lifecycle service is unreachable"})
    };
    let external_mcp = external_mcp_report(cli, &lifecycle);
    let failover = failover_report(cli, nodes.as_array().map(Vec::len));
    let agy_gateway = agy_gateway_report(cli, &providers);
    let agent_slots = crate::agent_slots::report(cli);
    let helm = crate::helm_install::report(cli);
    json!({"tools":tools,"cluster":nodes,"clusterError":cluster_error,"storage":storage,"disk":disk,"caches":caches,"models":models,"workspaces":health,"lifecycle":lifecycle,"externalMcp":external_mcp,"failover":failover,"agyGateway":agy_gateway,"agentSlots":agent_slots,"helm":helm,"providers":providers,"github":github,"infisical":infisical,"state":cli.state_path()})
}

/// Workspaces that should run and don't (ADM-82), from the lifecycle's own
/// list: stopped, queued and deleted ones are as they should be.
/// `otherRelease` counts the ones on another release than the lifecycle's,
/// which is no problem: only adm update-workspace moves them.
fn workspace_health(workspaces: &Value, lifecycle_release: Option<&str>) -> Value {
    let live = workspaces
        .as_array()
        .into_iter()
        .flatten()
        .filter(|workspace| workspace["phase"] != "deleted")
        .collect::<Vec<_>>();
    let problems = live
        .iter()
        .filter_map(|workspace| {
            let runtime = &workspace["runtime_status"];
            let reason = match workspace["phase"].as_str() {
                Some("failed") => workspace["last_error"]
                    .as_str()
                    .unwrap_or("failed")
                    .to_owned(),
                Some("ready") if runtime["ready"] != true => {
                    let phase = runtime["podPhase"].as_str().unwrap_or("Unknown");
                    match runtime["containerReason"]
                        .as_str()
                        .or(runtime["error"].as_str())
                    {
                        Some(reason) => format!("its Pod is not ready ({phase}): {reason}"),
                        None => format!("its Pod is not ready ({phase})"),
                    }
                }
                _ => return None,
            };
            Some(json!({"name":workspace["name"],"id":workspace["id"],"reason":reason}))
        })
        .collect::<Vec<_>>();
    let other_release = lifecycle_release.map(|release| {
        live.iter()
            .filter_map(|workspace| {
                crate::workspace_release(workspace["workspace_image"].as_str()?)
            })
            .filter(|running| *running != release)
            .count()
    });
    json!({
        "status": if problems.is_empty() { "ok" } else { "warning" },
        "total": live.len(),
        "otherRelease": other_release,
        "problems": problems,
    })
}

fn print_workspace_health(health: &Value) {
    println!("Workspaces:");
    if let Some(error) = health["error"].as_str() {
        println!("  unavailable: {error}");
        return;
    }
    let problems = health["problems"].as_array().map_or(&[][..], Vec::as_slice);
    let total = health["total"].as_u64().unwrap_or(0);
    if problems.is_empty() {
        println!("  ok: none of {total} has a problem");
    } else {
        println!("  warning: {} of {total} not running", problems.len());
    }
    for problem in problems {
        println!(
            "  {} ({}): {}",
            problem["name"].as_str().unwrap_or("?"),
            problem["id"].as_str().unwrap_or("?"),
            problem["reason"].as_str().unwrap_or("?")
        );
    }
    if let Some(count @ 1..) = health["otherRelease"].as_u64() {
        println!(
            "  Note: {count} on another release than the lifecycle; adm update-workspace NAME moves one"
        );
    }
}

/// ADM-182: the external MCP's replicas, each with the release it runs next
/// to the lifecycle's. The lifecycle turns away every token check from
/// another release, so such a replica is not ready and takes no traffic.
fn external_mcp_report(cli: &Cli, lifecycle: &Value) -> Value {
    let url = match crate::external_mcp::configured_url(cli) {
        Ok(Some(url)) => url,
        Ok(None) => return json!({"status":"not_served"}),
        Err(error) => return json!({"status":"unavailable","error":format!("{error:#}")}),
    };
    let pods = match live_pods(cli, "adm-external-mcp") {
        Ok(pods) => pods,
        Err(error) => {
            return json!({"status":"unavailable","url":url,"error":format!("{error:#}")});
        }
    };
    // Known only from a lifecycle that answers and reports it; null is an
    // unreleased build.
    let lifecycle_release = (lifecycle["status"] == "ok")
        .then(|| lifecycle.get("release"))
        .flatten();
    let mut replicas = Vec::new();
    let mut problems = Vec::new();
    for pod in &pods {
        let name = pod["metadata"]["name"].as_str().unwrap_or("?");
        let release = release_of(&pod["spec"]);
        let ready = pod_ready(pod);
        let reason = unscheduled_reason(pod);
        let shown = |release: &Value| {
            release
                .as_str()
                .unwrap_or("an unreleased or pre-ADM-182 build")
                .to_owned()
        };
        if let Some(lifecycle_release) = lifecycle_release
            && *lifecycle_release != release
        {
            problems.push(format!(
                "{name} runs adm {}, but the lifecycle runs {}: the lifecycle turns away its token checks, so it is not ready and takes no traffic. Run adm update to roll both to one release",
                shown(&release),
                shown(lifecycle_release)
            ));
        } else if !ready {
            problems.push(format!(
                "{name} is not ready ({}){}",
                pod["status"]["phase"].as_str().unwrap_or("unknown phase"),
                reason
                    .as_ref()
                    .map(|reason| format!(": {reason}"))
                    .unwrap_or_default()
            ));
        }
        replicas.push(json!({
            "name":name,
            "node":pod["spec"]["nodeName"],
            "phase":pod["status"]["phase"],
            "ready":ready,
            "release":release,
            "reason":reason,
        }));
    }
    if !replicas.iter().any(|replica| replica["ready"] == true) {
        problems.push(
            "no replica is ready, so Claude's connector gets no answer: see kubectl -n adm-system describe pods -l app.kubernetes.io/name=adm-external-mcp"
                .to_owned(),
        );
    }
    json!({
        "status": if problems.is_empty() { "ok" } else { "warning" },
        "url": url,
        "lifecycleRelease": lifecycle_release,
        "replicas": replicas,
        "problems": problems,
    })
}

/// The Pods of one adm-system service, without those already being deleted.
fn live_pods(cli: &Cli, service: &str) -> Result<Vec<Value>> {
    let output = workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "get",
            "pods",
            "-l",
            &format!("app.kubernetes.io/name={service}"),
            "-o",
            "json",
        ],
        None,
    )?;
    let mut pods: Value =
        serde_json::from_slice(&output).context("kubectl returned invalid Pod JSON")?;
    let Value::Array(mut pods) = pods["items"].take() else {
        anyhow::bail!("kubectl Pod response has no items array");
    };
    pods.retain(|pod| pod["metadata"]["deletionTimestamp"].is_null());
    Ok(pods)
}

fn pod_condition<'a>(pod: &'a Value, kind: &str) -> Option<&'a Value> {
    pod["status"]["conditions"]
        .as_array()?
        .iter()
        .find(|condition| condition["type"] == kind)
}

fn pod_ready(pod: &Value) -> bool {
    pod_condition(pod, "Ready").is_some_and(|ready| ready["status"] == "True")
}

fn unscheduled_reason(pod: &Value) -> Option<String> {
    pod_condition(pod, "PodScheduled")
        .filter(|scheduled| scheduled["status"] == "False")
        .and_then(|scheduled| scheduled["message"].as_str())
        .map(|message| format!("not scheduled: {message}"))
}

/// The release setup and update wrote into a Pod spec (`ADM_RELEASE`); null
/// for an unreleased build and for Pods from before their service had it.
fn release_of(pod_spec: &Value) -> Value {
    pod_spec["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|container| container["env"].as_array().into_iter().flatten())
        .find(|variable| variable["name"] == "ADM_RELEASE")
        .map_or(Value::Null, |variable| variable["value"].clone())
}

fn container_image<'a>(pod_spec: &'a Value, container: &str) -> Option<&'a str> {
    pod_spec["containers"]
        .as_array()?
        .iter()
        .find(|candidate| candidate["name"] == container)?["image"]
        .as_str()
}

/// ADM-226: `adm update` doesn't wait for the adm-failover rollout, so this is
/// where a failed one shows: no ready replica, or one on another release than
/// the lifecycle. Setup gives both the same control image, so the images
/// decide; `ADM_RELEASE` only names the releases. `nodes` is the cluster's
/// node count, `None` when it could not be read.
fn failover_report(cli: &Cli, nodes: Option<usize>) -> Value {
    match inspect_failover(cli, nodes) {
        Ok(report) => report,
        Err(error) => json!({"status":"unavailable","error":format!("{error:#}")}),
    }
}

fn inspect_failover(cli: &Cli, nodes: Option<usize>) -> Result<Value> {
    let namespace = &cli.lifecycle_namespace;
    let output = workspaces::kubectl(
        cli,
        &[
            "-n",
            namespace,
            "get",
            "deployments",
            "adm-failover",
            "adm-lifecycle",
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?;
    // kubectl prints nothing at all when neither exists.
    let deployments: Value = if output.trim_ascii().is_empty() {
        json!({"items":[]})
    } else {
        serde_json::from_slice(&output).context("kubectl returned invalid Deployment JSON")?
    };
    let deployments = deployments["items"]
        .as_array()
        .context("kubectl Deployment response has no items array")?;
    let deployment = |name: &str| {
        deployments
            .iter()
            .find(|deployment| deployment["metadata"]["name"] == name)
    };
    let Some(failover) = deployment("adm-failover") else {
        return Ok(json!({
            "status":"warning",
            "wanted":0,
            "ready":0,
            "replicas":[],
            "notes":[],
            "problems":[format!("adm-failover is not installed in namespace {namespace}, so workspaces won't be moved off a dead node. Run adm update to install it")],
        }));
    };
    let wanted = failover["spec"]["replicas"].as_u64().unwrap_or(1);
    let lifecycle = deployment("adm-lifecycle").map(|lifecycle| {
        let pod = &lifecycle["spec"]["template"]["spec"];
        (container_image(pod, "lifecycle"), release_of(pod))
    });
    let shown = |release: &Value, image: Option<&str>| match (release.as_str(), image) {
        (Some(release), _) => format!("adm {release}"),
        (None, Some(image)) => format!("image {image}"),
        (None, None) => "an unknown image".to_owned(),
    };

    let mut replicas = Vec::new();
    let mut notes = Vec::new();
    let mut problems = Vec::new();
    let mut ready_replicas = 0;
    let pods = live_pods(cli, "adm-failover")?;
    let any_ready = pods.iter().any(pod_ready);
    for pod in &pods {
        let name = pod["metadata"]["name"].as_str().unwrap_or("?");
        let image = container_image(&pod["spec"], "failover");
        let release = release_of(&pod["spec"]);
        let ready = pod_ready(pod);
        ready_replicas += u64::from(ready);
        let unscheduled = unscheduled_reason(pod);
        let reason = unscheduled.clone().or_else(|| waiting_reason(pod));
        if let Some((lifecycle_image, lifecycle_release)) = &lifecycle
            && *lifecycle_image != image
        {
            problems.push(format!(
                "{name} runs {}, but the lifecycle runs {}. Run adm update to roll both to one release",
                shown(&release, image),
                shown(lifecycle_release, *lifecycle_image)
            ));
        }
        if !ready {
            // Two replicas never share a node, so one node has room for one.
            if nodes == Some(1) && any_ready && unscheduled.is_some() {
                notes.push(format!(
                    "{name} stays Pending: replicas never share a node, and this cluster has one"
                ));
            } else {
                problems.push(format!(
                    "{name} is not ready ({}){}",
                    pod["status"]["phase"].as_str().unwrap_or("unknown phase"),
                    reason
                        .as_ref()
                        .map(|reason| format!(": {reason}"))
                        .unwrap_or_default()
                ));
            }
        }
        replicas.push(json!({
            "name":name,
            "node":pod["spec"]["nodeName"],
            "phase":pod["status"]["phase"],
            "ready":ready,
            "release":release,
            "image":image,
            "reason":reason,
        }));
    }
    if ready_replicas == 0 {
        // Without Pods, only the Deployment can say why.
        let subject = if pods.is_empty() {
            "deployment adm-failover"
        } else {
            "pods -l app.kubernetes.io/name=adm-failover"
        };
        problems.push(format!(
            "no replica is ready, so workspaces won't be moved off a dead node: see kubectl -n {namespace} describe {subject}"
        ));
    }
    if ready_replicas > 0 && (pods.len() as u64) < wanted {
        problems.push(format!(
            "only {} of {wanted} replicas exist: see kubectl -n {namespace} describe replicasets -l app.kubernetes.io/name=adm-failover",
            pods.len()
        ));
    }
    if lifecycle.is_none() {
        problems.push(format!(
            "couldn't compare its release: namespace {namespace} has no adm-lifecycle Deployment"
        ));
    }
    let (lifecycle_image, lifecycle_release) = lifecycle.unwrap_or((None, Value::Null));
    Ok(json!({
        "status": if problems.is_empty() { "ok" } else { "warning" },
        "wanted": wanted,
        "ready": ready_replicas,
        "lifecycleRelease": lifecycle_release,
        "lifecycleImage": lifecycle_image,
        "replicas": replicas,
        "notes": notes,
        "problems": problems,
    }))
}

/// Why a scheduled Pod's container has not started, such as an image that
/// can't be pulled.
fn waiting_reason(pod: &Value) -> Option<String> {
    let waiting = pod["status"]["containerStatuses"]
        .as_array()?
        .iter()
        .map(|container| &container["state"]["waiting"])
        .find(|waiting| waiting.is_object())?;
    Some(
        [waiting["reason"].as_str(), waiting["message"].as_str()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(": "),
    )
    .filter(|reason| !reason.is_empty())
}

fn print_failover_report(report: &Value) {
    println!("Failover:");
    if report["status"] == "unavailable" {
        println!(
            "  couldn't check: {}",
            report["error"].as_str().unwrap_or("unknown error")
        );
        return;
    }
    println!(
        "  {} of {} replicas ready{}",
        report["ready"],
        report["wanted"],
        if report["status"] == "ok" {
            ", on the lifecycle's release"
        } else {
            ""
        }
    );
    for note in report["notes"].as_array().into_iter().flatten() {
        println!("  Note: {}", note.as_str().unwrap_or(""));
    }
    for problem in report["problems"].as_array().into_iter().flatten() {
        println!("  Warning: {}", problem.as_str().unwrap_or(""));
    }
}

fn agy_signed_in(providers: &Value) -> bool {
    providers.as_array().is_some_and(|list| {
        list.iter()
            .any(|provider| provider["provider"] == "agy" && provider["status"] == "authenticated")
    })
}

/// ADM-393 (piece 5e): `adm update` does not wait for `adm-agy-gateway`
/// rollout (open calls get 25 min), so `adm doctor` warns when `agy` is signed
/// in and no gateway replica is ready. Silent when `agy` isn't signed in.
fn agy_gateway_report(cli: &Cli, providers: &Value) -> Value {
    if !agy_signed_in(providers) {
        return json!({"status":"not_signed_in"});
    }
    match inspect_agy_gateway(cli) {
        Ok(report) => report,
        Err(error) => json!({"status":"unavailable","error":format!("{error:#}")}),
    }
}

fn inspect_agy_gateway(cli: &Cli) -> Result<Value> {
    let namespace = &cli.lifecycle_namespace;
    let output = workspaces::kubectl(
        cli,
        &[
            "-n",
            namespace,
            "get",
            "deployment",
            "adm-agy-gateway",
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?;
    if output.trim_ascii().is_empty() {
        return Ok(json!({
            "status":"warning",
            "wanted":0,
            "ready":0,
            "replicas":[],
            "problems":[format!("adm-agy-gateway is not installed in namespace {namespace}, so agy workspaces can't reach Google. Run adm update to install it")],
        }));
    }
    let deployment: Value =
        serde_json::from_slice(&output).context("kubectl returned invalid Deployment JSON")?;
    let wanted = deployment["spec"]["replicas"].as_u64().unwrap_or(1);
    let pods = live_pods(cli, "adm-agy-gateway")?;
    let mut replicas = Vec::new();
    let mut problems = Vec::new();
    let mut ready_replicas = 0;
    for pod in &pods {
        let name = pod["metadata"]["name"].as_str().unwrap_or("?");
        let ready = pod_ready(pod);
        ready_replicas += u64::from(ready);
        let reason = unscheduled_reason(pod).or_else(|| waiting_reason(pod));
        replicas.push(json!({
            "name":name,
            "node":pod["spec"]["nodeName"],
            "phase":pod["status"]["phase"],
            "ready":ready,
            "reason":reason,
        }));
    }
    if ready_replicas == 0 {
        for replica in &replicas {
            if replica["ready"] != true {
                problems.push(format!(
                    "{} is not ready ({}){}",
                    replica["name"].as_str().unwrap_or("?"),
                    replica["phase"].as_str().unwrap_or("unknown phase"),
                    replica["reason"]
                        .as_str()
                        .map(|reason| format!(": {reason}"))
                        .unwrap_or_default()
                ));
            }
        }
        let subject = if pods.is_empty() {
            "deployment adm-agy-gateway"
        } else {
            "pods -l app.kubernetes.io/name=adm-agy-gateway"
        };
        problems.push(format!(
            "no replica is ready, so agy workspaces can't reach Google: see kubectl -n {namespace} describe {subject}"
        ));
    }
    Ok(json!({
        "status": if problems.is_empty() { "ok" } else { "warning" },
        "wanted": wanted,
        "ready": ready_replicas,
        "replicas": replicas,
        "problems": problems,
    }))
}

fn print_agy_gateway_report(report: &Value) {
    if report["status"] == "not_signed_in" {
        return;
    }
    println!("Agy gateway:");
    if report["status"] == "unavailable" {
        println!(
            "  couldn't check: {}",
            report["error"].as_str().unwrap_or("unknown error")
        );
        return;
    }
    println!(
        "  {} of {} replicas ready",
        report["ready"], report["wanted"]
    );
    for problem in report["problems"].as_array().into_iter().flatten() {
        println!("  Warning: {}", problem.as_str().unwrap_or(""));
    }
}

fn print_external_mcp_report(report: &Value) {
    println!("External MCP:");
    match report["status"].as_str() {
        Some("not_served") => {
            println!("  not served: it has no public URL (adm external-mcp url https://HOST/mcp)");
            return;
        }
        Some("unavailable") => {
            println!(
                "  unavailable: {}",
                report["error"].as_str().unwrap_or("unknown error")
            );
            return;
        }
        _ => {}
    }
    println!("  serving {}", report["url"].as_str().unwrap_or("?"));
    let release = |value: &Value| value.as_str().unwrap_or("unreleased").to_owned();
    if let Some(lifecycle_release) = report["lifecycleRelease"].as_str() {
        println!("  lifecycle release: {lifecycle_release}");
    }
    for replica in report["replicas"].as_array().into_iter().flatten() {
        println!(
            "  {} on {}: release {}, {}",
            replica["name"].as_str().unwrap_or("?"),
            replica["node"].as_str().unwrap_or("no node"),
            release(&replica["release"]),
            if replica["ready"] == true {
                "ready"
            } else {
                "not ready"
            }
        );
    }
    for problem in report["problems"].as_array().into_iter().flatten() {
        println!("  Warning: {}", problem.as_str().unwrap_or(""));
    }
}

/// TASK-176: every running coding workspace's caches that sit on the
/// replicated work volume (an image that set its own location), or the
/// workspaces that could not be asked.
fn replicated_caches(cli: &Cli, workspaces: &Value) -> Value {
    let mut found = Vec::new();
    for workspace in workspaces.as_array().into_iter().flatten() {
        if workspace["role"] != "coding" || workspace["phase"] != "ready" {
            continue;
        }
        let (Some(name), Some(namespace)) =
            (workspace["name"].as_str(), workspace["namespace"].as_str())
        else {
            continue;
        };
        match crate::node_cache::cache_placement(cli, namespace, "coding") {
            Ok(caches) => found.extend(
                caches
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|cache| cache["placement"] == "replicated")
                    .map(|cache| {
                        let mut cache = cache.clone();
                        cache["workspace"] = json!(name);
                        cache
                    }),
            ),
            Err(error) => found.push(json!({"workspace":name,"error":format!("{error:#}")})),
        }
    }
    Value::Array(found)
}

/// TASK-255: live Claude agents created before admission checked models,
/// carrying a model Claude can't run.
fn models_harnesses_cannot_run(workspaces: &Value) -> Value {
    Value::Array(
        workspaces
            .as_array()
            .into_iter()
            .flatten()
            .filter(|workspace| workspace["phase"] != "deleted")
            .filter_map(|workspace| {
                let problem = crate::models::stored_model_problem(workspace)?;
                Some(json!({"workspace":workspace["name"],"id":workspace["id"],"problem":problem}))
            })
            .collect(),
    )
}

fn print_models_harnesses_cannot_run(models: &Value) {
    println!("Models:");
    let Some(models) = models.as_array() else {
        println!(
            "  unavailable: {}",
            models["error"].as_str().unwrap_or("unknown error")
        );
        return;
    };
    if models.is_empty() {
        println!("  every agent's model runs on its harness");
    }
    for model in models {
        println!(
            "  Warning: {} ({}): {}",
            model["workspace"].as_str().unwrap_or("unknown"),
            model["id"].as_str().unwrap_or("unknown"),
            model["problem"].as_str().unwrap_or("")
        );
    }
}

fn print_replicated_caches(caches: &Value) {
    println!("Caches:");
    let Some(caches) = caches.as_array() else {
        println!(
            "  unavailable: {}",
            caches["error"].as_str().unwrap_or("unknown error")
        );
        return;
    };
    if caches.is_empty() {
        println!("  no running coding workspace keeps a cache on the replicated work volume");
    }
    for cache in caches {
        let workspace = cache["workspace"].as_str().unwrap_or("unknown");
        match cache["error"].as_str() {
            Some(error) => println!("  {workspace}: unavailable: {error}"),
            None => {
                for line in crate::node_cache::replicated_cache_lines(&json!([cache])) {
                    println!("  {workspace}: {line}");
                }
            }
        }
    }
}

fn print_doctor_report(report: &Value) {
    println!("Tools:");
    for tool in report["tools"].as_array().into_iter().flatten() {
        let name = tool[0].as_str().unwrap_or("unknown");
        let status = if tool[1].as_bool() == Some(true) {
            "available"
        } else {
            "unavailable"
        };
        println!("  {name}: {status}");
    }

    println!("Cluster:");
    if let Some(error) = report["clusterError"].as_str() {
        println!("  unavailable: {error}");
        println!("  Next: Check kubectl access and the selected Kubernetes context.");
    } else {
        for node in report["cluster"].as_array().into_iter().flatten() {
            println!(
                "  {}: {}",
                node["name"].as_str().unwrap_or("unknown"),
                if node["ready"] == true {
                    "ready"
                } else {
                    "not ready"
                }
            );
        }
    }

    println!("Storage:");
    let storage = &report["storage"];
    println!(
        "  {}: {}",
        storage["name"].as_str().unwrap_or("unknown"),
        storage["status"].as_str().unwrap_or("unknown")
    );
    for key in ["error", "warning", "note"] {
        if let Some(message) = storage[key].as_str() {
            println!(
                "  {}: {message}",
                if key == "error" {
                    "Error"
                } else if key == "warning" {
                    "Warning"
                } else {
                    "Note"
                }
            );
        }
    }
    if let Some(action) = storage["action"].as_str() {
        println!("  Next: {action}");
    }

    crate::longhorn_storage::print_disk_report(&report["disk"]);

    print_replicated_caches(&report["caches"]);
    print_models_harnesses_cannot_run(&report["models"]);

    crate::helm_install::print(&report["helm"]);
    println!("Lifecycle service:");
    println!(
        "  {}",
        report["lifecycle"]["status"].as_str().unwrap_or("unknown")
    );
    if let Some(error) = report["lifecycle"]["error"].as_str() {
        println!("  Error: {error}");
    }
    if let Some(reason) = report["lifecycle"]["reason"].as_str() {
        println!("  Why: {reason}");
    }
    if let Some(action) = report["lifecycle"]["action"].as_str() {
        println!("  Next: {action}");
    }
    print_workspace_health(&report["workspaces"]);
    print_failover_report(&report["failover"]);
    print_agy_gateway_report(&report["agyGateway"]);
    crate::agent_slots::print_report(&report["agentSlots"]);
    print_external_mcp_report(&report["externalMcp"]);
    println!("Providers:");
    if let Some(providers) = report["providers"].as_array() {
        let lines = provider_login_lines(providers);
        if lines.is_empty() {
            println!("  no shared provider logins");
        }
        for line in lines {
            println!("  {line}");
        }
    } else if let Some(error) = report["providers"]["error"].as_str() {
        println!("  unavailable: {error}");
    } else {
        println!("  unavailable");
    }
    println!("{}", crate::repos::status_text(&report["github"]));
    println!("Infisical:");
    for line in crate::infisical::infisical_status_lines(&report["infisical"]) {
        println!("  {}", line.trim_start_matches("Infisical: "));
    }
    println!("State: {}", report["state"].as_str().unwrap_or("unknown"));
}

pub fn provider_logins(cli: &Cli) -> Result<Vec<Value>> {
    let value = cli.request_lifecycle("GET", "/v1/provider-auth/providers", None)?;
    serde_json::from_value(value).context("provider login health")
}

pub fn provider_login_lines(providers: &[Value]) -> Vec<String> {
    let mut lines = Vec::new();
    for provider in providers {
        let id = provider["provider"].as_str().unwrap_or("unknown");
        match provider["status"].as_str() {
            Some("login_expired") => {
                lines.push(format!("{id}: login expired"));
                lines.push(format!("Next: run adm login {id}"));
            }
            Some("authenticated") => lines.push(format!("{id}: authenticated")),
            _ => {}
        }
    }
    lines
}

/// Expired logins only, so `adm list` stays quiet when provider-auth is down.
pub fn print_expired_provider_logins(cli: &Cli) {
    let Ok(providers) = provider_logins(cli) else {
        return;
    };
    for line in provider_login_lines(&providers) {
        if line.contains("login expired") || line.contains("adm login ") {
            println!("{line}");
        }
    }
}

/// Why the lifecycle cannot be reached, read through the client kubeconfig
/// (TASK-91), with the operator's next step when the cause is known.
pub struct LifecycleUnreachable {
    pub reason: String,
    pub action: Option<String>,
}

/// Transport failures only: an HTTP error status means the lifecycle answered.
pub fn is_lifecycle_transport_error(error: &anyhow::Error) -> bool {
    error
        .chain()
        .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some())
}

/// Adds the diagnosed cause to an unreachable-lifecycle error.
pub fn explain_unreachable_lifecycle(cli: &Cli, error: anyhow::Error) -> anyhow::Error {
    let diagnosis = diagnose_unreachable_lifecycle(cli);
    match diagnosis.action {
        Some(action) => error.context(format!(
            "lifecycle unreachable: {}. Next: {action}",
            diagnosis.reason
        )),
        None => error.context(format!("lifecycle unreachable: {}", diagnosis.reason)),
    }
}

pub fn diagnose_unreachable_lifecycle(cli: &Cli) -> LifecycleUnreachable {
    let namespace = &cli.lifecycle_namespace;
    let pods = workspaces::kubectl(
        cli,
        &[
            "-n",
            namespace,
            "get",
            "pods",
            "-l",
            "app.kubernetes.io/name=adm-lifecycle",
            "-o",
            "json",
            "--request-timeout=10s",
        ],
        None,
    )
    .and_then(|output| {
        serde_json::from_slice::<Value>(&output).context("kubectl returned invalid Pod JSON")
    });
    let pods = match pods {
        Ok(pods) => pods["items"].as_array().cloned().unwrap_or_default(),
        Err(error) => {
            return LifecycleUnreachable {
                reason: format!(
                    "the lifecycle Pod could not be inspected through the kubeconfig: {error:#}"
                ),
                action: None,
            };
        }
    };
    if pods.is_empty() {
        return LifecycleUnreachable {
            reason: format!("no lifecycle Pod exists in namespace {namespace}"),
            action: None,
        };
    }
    // Node name -> (Ready status, lastTransitionTime). Missing when nodes
    // cannot be listed; Pods are then described from their own status.
    let nodes = workspaces::kubectl(
        cli,
        &["get", "nodes", "-o", "json", "--request-timeout=10s"],
        None,
    )
    .ok()
    .and_then(|output| serde_json::from_slice::<Value>(&output).ok())
    .map(|nodes| {
        nodes["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|node| {
                let ready = node["status"]["conditions"]
                    .as_array()?
                    .iter()
                    .find(|condition| condition["type"] == "Ready")?;
                Some((
                    node["metadata"]["name"].as_str()?.to_owned(),
                    (
                        ready["status"].as_str().unwrap_or("Unknown").to_owned(),
                        ready["lastTransitionTime"]
                            .as_str()
                            .unwrap_or("an unknown time")
                            .to_owned(),
                    ),
                ))
            })
            .collect::<std::collections::HashMap<_, _>>()
    });
    let mut reasons = Vec::new();
    let mut actions = Vec::new();
    for pod in &pods {
        let name = pod["metadata"]["name"].as_str().unwrap_or("unknown");
        let node = pod["spec"]["nodeName"].as_str();
        if let Some(node) = node
            && let Some((status, since)) = nodes.as_ref().and_then(|nodes| nodes.get(node))
            && status != "True"
        {
            reasons.push(format!(
                "lifecycle Pod {name} is on NotReady node {node} since {since}"
            ));
            actions.push(format!(
                "adm-failover moves the lifecycle to a healthy node once {node} has been NotReady for 3 min; its volume then takes a few minutes to attach there (`adm system-log --service failover`). If both adm-failover replicas are down too, bring node {node} back to Ready. Workspaces on other nodes keep running turns for up to 5 min after the lifecycle became unreachable; new input waits for it"
            ));
            continue;
        }
        if pod["metadata"]["deletionTimestamp"].is_string() {
            reasons.push(format!(
                "lifecycle Pod {name} is terminating since {}",
                pod["metadata"]["deletionTimestamp"].as_str().unwrap_or("")
            ));
            continue;
        }
        let Some(node) = node else {
            let scheduling = pod["status"]["conditions"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|condition| condition["type"] == "PodScheduled")
                .and_then(|condition| condition["message"].as_str())
                .unwrap_or("no scheduling message");
            reasons.push(format!(
                "lifecycle Pod {name} is not scheduled on any node: {scheduling}"
            ));
            continue;
        };
        let ready = pod["status"]["conditions"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|condition| condition["type"] == "Ready" && condition["status"] == "True");
        if ready {
            reasons.push(format!(
                "lifecycle Pod {name} is Ready on node {node}, so the failure is in the connection from this client to it"
            ));
            continue;
        }
        let containers = ["initContainerStatuses", "containerStatuses"]
            .iter()
            .flat_map(|key| pod["status"][*key].as_array().cloned().unwrap_or_default())
            .filter(|container| container["ready"] != true)
            .map(|container| {
                let state = container["state"]
                    .as_object()
                    .and_then(|state| state.values().next())
                    .cloned()
                    .unwrap_or_default();
                let detail = [state["reason"].as_str(), state["message"].as_str()]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(": ");
                format!(
                    "container {} {}",
                    container["name"].as_str().unwrap_or("unknown"),
                    if detail.is_empty() {
                        "is not ready"
                    } else {
                        &detail
                    }
                )
            })
            .collect::<Vec<_>>();
        reasons.push(format!(
            "lifecycle Pod {name} on node {node} is not ready: {}",
            if containers.is_empty() {
                format!(
                    "phase {}",
                    pod["status"]["phase"].as_str().unwrap_or("unknown")
                )
            } else {
                containers.join("; ")
            }
        ));
        actions.push(format!(
            "read its logs with `adm system-log`, or run `kubectl -n {namespace} describe pod {name}`"
        ));
    }
    LifecycleUnreachable {
        reason: reasons.join("; "),
        action: (!actions.is_empty()).then(|| actions.join("; ")),
    }
}

fn inspect_nodes(cli: &Cli) -> Result<Value> {
    let output = workspaces::kubectl(cli, &["get", "nodes", "-o", "json"], None)?;
    let cluster: Value =
        serde_json::from_slice(&output).context("kubectl returned invalid node JSON")?;
    let nodes = cluster["items"]
        .as_array()
        .context("kubectl node response has no items array")?;
    Ok(json!(nodes.iter().map(|node| json!({
        "name":node["metadata"]["name"],
        "ready":node["status"]["conditions"].as_array().is_some_and(|conditions| conditions.iter().any(|condition| condition["type"]=="Ready" && condition["status"]=="True")),
    })).collect::<Vec<_>>()))
}

fn inspect_storage(cli: &Cli, storage_class: &str) -> Result<Value> {
    let output = workspaces::kubectl(
        cli,
        &["get", "storageclass", storage_class, "-o", "json"],
        None,
    )?;
    let storage: Value =
        serde_json::from_slice(&output).context("kubectl returned invalid StorageClass JSON")?;
    let provisioner = storage["provisioner"]
        .as_str()
        .context("StorageClass has no provisioner")?;
    if crate::storage_classes::node_local_accepted(&storage) {
        Ok(
            json!({"name":storage_class,"status":"node-local","provisioner":provisioner,"note":"Each workspace stays on one node, as accepted in adm setup."}),
        )
    } else if provisioner == "rancher.io/local-path" {
        Ok(
            json!({"name":storage_class,"status":"node-local","provisioner":provisioner,"warning":"This class cannot recover a volume on another node. Creating a workspace requires --allow-node-local-storage."}),
        )
    } else {
        Ok(
            json!({"name":storage_class,"status":"available","provisioner":provisioner,"note":"Availability does not prove replication or a node-failure loss window; validate the provisioner's guarantees."}),
        )
    }
}
