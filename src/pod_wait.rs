//! Waits for a workspace's Pod by what the Pod is doing, not by a short
//! deadline (ADM-221). Create and update share this rule: a Pod that is still
//! getting ready is waited for, however slow its image pull, and the operation
//! says what it waits for; a Pod that can't get ready fails with the reason.

use crate::Cli;
use crate::workspaces::{Workspace, kubectl};
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::thread;
use std::time::{Duration, Instant};

/// The longest an operation waits for a Pod that is neither ready nor broken.
const LONGEST_WAIT: Duration = Duration::from_secs(30 * 60);
/// The workspace Deployment's own limit, above `LONGEST_WAIT`: `kubectl
/// rollout status` gives up at it, and Kubernetes' default is 10 minutes.
pub const PROGRESS_DEADLINE_SECONDS: u64 = 60 * 60;
/// How long kubectl waits for readiness between two looks at the Pod.
const SLICE: Duration = Duration::from_secs(5);
/// The kubelet retries a failed pull and restarts a crashed container by
/// itself: one failure can be a blip, this many is a broken workspace.
const FAILURES: u64 = 3;

#[derive(Debug, PartialEq)]
pub(crate) enum Pod {
    /// Not ready yet; what it is doing.
    Waiting(String),
    /// It can't get ready; why.
    Broken(String),
}

/// Runs `check` (a kubectl command that ends when the Deployment is ready)
/// until it succeeds, the Pod is broken, or `LONGEST_WAIT` passes. The
/// operation's stage says what the Pod is doing, and the operation holds no
/// worker while it waits.
pub fn until_ready(
    cli: &Cli,
    operation: &str,
    w: &Workspace,
    stage: &str,
    check: &[&str],
) -> Result<()> {
    crate::lifecycle::without_worker(|| {
        let started = Instant::now();
        let timeout = format!("--timeout={}s", SLICE.as_secs());
        let mut arguments = check.to_vec();
        arguments.push(&timeout);
        let mut shown = String::new();
        loop {
            let doing = match kubectl(cli, &arguments, None) {
                Ok(_) => return record_split(cli, operation, w),
                Err(error) if timed_out(&error) => match look(cli, w) {
                    Ok(Pod::Waiting(doing)) => doing,
                    Ok(Pod::Broken(reason)) => bail!(reason),
                    Err(error) if unreachable(&error) => api_pause(),
                    Err(error) => return Err(error),
                },
                Err(error) if unreachable(&error) => api_pause(),
                Err(error) => return Err(with_storage_reason(cli, w, error)),
            };
            // A newer update replaced this one: it must not wait any longer.
            crate::lifecycle::ensure_operation_current(cli)?;
            // Its node died and it is held at 0: it waits for a slot first.
            crate::lost_agents::ensure_not_leaving(cli, &w.id)?;
            if doing != shown {
                eprintln!("adm: {operation} {}: {stage}: {doing}", w.name);
                shown.clone_from(&doing);
            }
            if let Some(operation_id) = &cli.lifecycle_operation_id {
                cli.store()?
                    .show_lifecycle_stage(operation_id, &format!("{stage}: {doing}"))?;
            }
            if started.elapsed() >= LONGEST_WAIT {
                bail!(
                    "not ready after {} minutes; it was still {doing}",
                    LONGEST_WAIT.as_secs() / 60
                );
            }
        }
    })
}

/// kubectl's own `--timeout` ran out, as opposed to any other failure.
fn timed_out(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    text.contains("timed out waiting for the condition")
        || text.contains("context deadline exceeded")
}

/// The Kubernetes API did not answer. It says nothing about the Pod; the
/// lifecycle's own Lease ends the wait if this lasts.
pub(crate) fn unreachable(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    [
        "Unable to connect to the server",
        "was refused",
        "connection refused",
        "(ServiceUnavailable)",
        "TLS handshake timeout",
        "i/o timeout",
        "connection lost",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

/// An unreachable API fails at once, so pause as long as kubectl would wait.
fn api_pause() -> String {
    thread::sleep(SLICE);
    "waiting for the Kubernetes API to answer".to_owned()
}

fn unplaced_storage(cli: &Cli, w: &Workspace) -> Option<String> {
    let reasons = crate::longhorn_storage::unscheduled_volumes(cli, &w.namespace).ok()?;
    (!reasons.is_empty()).then(|| {
        format!(
            "Longhorn could not place this workspace's storage: {}",
            reasons.join("; ")
        )
    })
}

fn with_storage_reason(cli: &Cli, w: &Workspace, error: anyhow::Error) -> anyhow::Error {
    match unplaced_storage(cli, w) {
        Some(reason) => error.context(reason),
        None => error,
    }
}

/// Keeps where the wait went, for a create that was slow (ADM-100): one last
/// look at the Pod, now that it is ready. The workspace works without it, so a
/// look that fails is only logged.
fn record_split(cli: &Cli, operation: &str, w: &Workspace) -> Result<()> {
    let Some(operation_id) = &cli.lifecycle_operation_id else {
        return Ok(());
    };
    let split = match pod_and_events(cli, w) {
        Ok(objects) => split(
            &objects,
            &w.id,
            crate::workspaces::workspace_container_name(&w.role),
        ),
        Err(error) => {
            eprintln!(
                "adm: {operation} {}: the parts of its Pod's wait are unknown: {error:#}",
                w.name
            );
            return Ok(());
        }
    };
    if !split.is_null() {
        cli.store()?.record_pod_wait(operation_id, &split)?;
    }
    Ok(())
}

/// The parts of a ready Pod's wait, one after the other, and the image pulls
/// inside them. `name` is the agent's container. The Pod's own times are whole
/// seconds. A part without both its times is left out; null when nothing is known.
fn split(objects: &[Value], workspace_id: &str, name: &str) -> Value {
    let Some(pod) = current_pod(objects, workspace_id) else {
        return Value::Null;
    };
    let reached = |kind: &str| {
        let condition = pod["status"]["conditions"]
            .as_array()?
            .iter()
            .find(|condition| condition["type"] == kind && condition["status"] == "True")?;
        unix_seconds(condition["lastTransitionTime"].as_str()?)
    };
    let created = pod["metadata"]["creationTimestamp"]
        .as_str()
        .and_then(unix_seconds);
    let container = pod["status"]["containerStatuses"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|container| container["name"] == name);
    // After a restart this is the start of the last try, not of the first.
    let started = container
        .filter(|container| container["restartCount"] == 0)
        .and_then(|container| container["state"]["running"]["startedAt"].as_str())
        .and_then(unix_seconds);
    let (scheduled, volumes, initialized, ready) = (
        reached("PodScheduled"),
        reached("PodReadyToStartContainers"),
        reached("Initialized"),
        reached("Ready"),
    );
    let parts: Vec<Value> = [
        (
            "making its volumes and choosing a node".to_owned(),
            created,
            scheduled,
        ),
        ("attaching its volumes".to_owned(), scheduled, volumes),
        (
            "init containers and their images".to_owned(),
            volumes,
            initialized,
        ),
        (format!("starting container {name}"), initialized, started),
        (format!("waiting for {name} to be ready"), started, ready),
    ]
    .into_iter()
    .filter_map(|(part, from, to)| Some(json!({"part":part,"seconds":to?.checked_sub(from?)?})))
    .collect();
    let pulls: Vec<Value> = events_of(objects, pod)
        .into_iter()
        .filter(|event| event["reason"] == "Pulled")
        .filter_map(|event| pulled(event["message"].as_str()?))
        .map(|(image, seconds)| json!({"image":image,"seconds":seconds}))
        .collect();
    if parts.is_empty() && pulls.is_empty() {
        return Value::Null;
    }
    json!({"parts":parts,"pulls":pulls})
}

/// `Successfully pulled image "IMAGE" in 1m2.5s (… including waiting)`; an
/// image that was already on the node has another message.
fn pulled(message: &str) -> Option<(&str, f64)> {
    let (image, rest) = message
        .strip_prefix("Successfully pulled image \"")?
        .split_once("\" in ")?;
    Some((image, go_seconds(rest.split_whitespace().next()?)?))
}

/// Seconds of a Go duration such as `850ms` or `1m2.5s`.
fn go_seconds(mut text: &str) -> Option<f64> {
    let mut seconds = 0.0;
    while !text.is_empty() {
        let unit = text.find(|c: char| c.is_ascii_alphabetic())?;
        let next = text[unit..]
            .find(|c: char| c.is_ascii_digit())
            .map_or(text.len(), |digit| unit + digit);
        let number: f64 = text[..unit].parse().ok()?;
        seconds += number
            * match &text[unit..next] {
                "h" => 3600.0,
                "m" => 60.0,
                "s" => 1.0,
                "ms" => 0.001,
                _ => return None,
            };
        text = &text[next..];
    }
    Some(seconds)
}

/// The Kubernetes API's times, and GitHub's: UTC, in whole seconds.
pub(crate) fn unix_seconds(time: &str) -> Option<u64> {
    let numbers: Vec<i32> = time
        .strip_suffix('Z')?
        .split(['-', 'T', ':'])
        .map(|number| number.parse().ok())
        .collect::<Option<_>>()?;
    let [year, month, day, hour, minute, second] = numbers[..] else {
        return None;
    };
    let mut tm = unsafe { std::mem::zeroed::<libc::tm>() };
    (tm.tm_year, tm.tm_mon, tm.tm_mday) = (year - 1900, month - 1, day);
    (tm.tm_hour, tm.tm_min, tm.tm_sec) = (hour, minute, second);
    u64::try_from(unsafe { libc::timegm(&mut tm) }).ok()
}

/// The recorded parts as one line for a person.
pub fn describe_split(split: &Value) -> Option<String> {
    let list = |key: &str, line: &dyn Fn(&Value) -> Option<String>| -> String {
        let items = split[key].as_array().into_iter().flatten();
        items.filter_map(line).collect::<Vec<_>>().join(", ")
    };
    let parts = list("parts", &|part| {
        Some(format!("{} {}s", part["part"].as_str()?, part["seconds"]))
    });
    let pulls = list("pulls", &|pull| {
        let seconds = pull["seconds"].as_f64()?;
        Some(format!(
            "pulled {} in {seconds:.1}s",
            pull["image"].as_str()?
        ))
    });
    let known: Vec<String> = [parts, pulls]
        .into_iter()
        .filter(|text| !text.is_empty())
        .collect();
    (!known.is_empty()).then(|| known.join("; "))
}

fn pod_and_events(cli: &Cli, w: &Workspace) -> Result<Vec<Value>> {
    let bytes = kubectl(
        cli,
        &[
            "get",
            "pods,events",
            "-n",
            &w.namespace,
            "-o",
            "json",
            "--request-timeout=10s",
        ],
        None,
    )?;
    let mut list: Value =
        serde_json::from_slice(&bytes).context("decode the workspace's Pods and events")?;
    match list["items"].take() {
        Value::Array(objects) => Ok(objects),
        _ => Ok(Vec::new()),
    }
}

fn look(cli: &Cli, w: &Workspace) -> Result<Pod> {
    let pod = state(&pod_and_events(cli, w)?, &w.id);
    // Longhorn's reason counts only once the Pod is stuck on its volumes.
    if let Pod::Waiting(doing) = &pod
        && doing.starts_with(ATTACHING_FAILED)
        && let Some(reason) = unplaced_storage(cli, w)
    {
        return Ok(Pod::Broken(reason));
    }
    Ok(pod)
}

const ATTACHING_FAILED: &str = "attaching its volumes, which failed and is retried";

fn is_pod_of(object: &Value, workspace_id: &str) -> bool {
    object["kind"] == "Pod" && object["metadata"]["labels"]["adm.dev/workspace-id"] == workspace_id
}

/// The workspace's newest Pod that isn't being deleted.
fn current_pod<'a>(objects: &'a [Value], workspace_id: &str) -> Option<&'a Value> {
    objects
        .iter()
        .filter(|object| is_pod_of(object, workspace_id))
        .filter(|pod| pod["metadata"]["deletionTimestamp"].is_null())
        .max_by_key(|pod| pod["metadata"]["creationTimestamp"].as_str())
}

fn events_of<'a>(objects: &'a [Value], pod: &Value) -> Vec<&'a Value> {
    objects
        .iter()
        .filter(|object| {
            object["kind"] == "Event" && object["involvedObject"]["uid"] == pod["metadata"]["uid"]
        })
        .collect()
}

/// What the workspace's Pod is doing, from its status and events.
fn state(objects: &[Value], workspace_id: &str) -> Pod {
    let waiting = |doing: &str| Pod::Waiting(doing.to_owned());
    let Some(pod) = current_pod(objects, workspace_id) else {
        return if objects.iter().any(|object| is_pod_of(object, workspace_id)) {
            waiting("stopping its previous Pod")
        } else {
            waiting("creating its Pod")
        };
    };
    pod_state(objects, pod)
}

/// What `pod` is doing, from its status and its events among `objects`.
pub(crate) fn pod_state(objects: &[Value], pod: &Value) -> Pod {
    let waiting = |doing: &str| Pod::Waiting(doing.to_owned());
    let events = events_of(objects, pod);
    let messages = |reason: &str| {
        events
            .iter()
            .filter(|event| event["reason"] == reason)
            .filter_map(|event| Some((event["message"].as_str()?, event)))
            .collect::<Vec<_>>()
    };
    if let Some(unscheduled) = pod["status"]["conditions"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|c| c["type"] == "PodScheduled" && c["status"] == "False")
    {
        return Pod::Waiting(format!(
            "waiting for a node: {}",
            unscheduled["message"].as_str().unwrap_or("not scheduled")
        ));
    }
    let containers: Vec<&Value> = ["initContainerStatuses", "containerStatuses"]
        .iter()
        .filter_map(|kind| pod["status"][*kind].as_array())
        .flatten()
        .collect();
    for container in &containers {
        let name = container["name"].as_str().unwrap_or("?");
        let image = container["image"].as_str().unwrap_or("?");
        let blocked = &container["state"]["waiting"];
        let reason = blocked["reason"].as_str().unwrap_or("");
        if matches!(reason, "InvalidImageName" | "ErrImageNeverPull") {
            return Pod::Broken(format!(
                "image {image} can't be pulled: {}",
                blocked["message"].as_str().unwrap_or(reason)
            ));
        }
        if matches!(reason, "ErrImagePull" | "ImagePullBackOff") {
            let failed: Vec<_> = messages("Failed")
                .into_iter()
                .filter(|(message, _)| {
                    message.starts_with("Failed to pull image") && quoted(message) == Some(image)
                })
                .collect();
            let attempts: u64 = failed
                .iter()
                .map(|(_, event)| event["count"].as_u64().unwrap_or(1))
                .sum();
            let why = failed
                .last()
                .and_then(|(message, _)| message.split_once("\": "))
                .map(|(_, why)| why)
                .or(blocked["message"].as_str())
                .unwrap_or(reason);
            return if attempts >= FAILURES {
                Pod::Broken(format!(
                    "image {image} can't be pulled ({attempts} attempts): {why}"
                ))
            } else {
                Pod::Waiting(format!(
                    "pulling image {image}, which failed and is retried: {why}"
                ))
            };
        }
        let restarts = container["restartCount"].as_u64().unwrap_or(0);
        if restarts > 0 && container["state"]["running"].is_null() && container["ready"] != true {
            let ended = [&container["state"], &container["lastState"]]
                .into_iter()
                .map(|state| &state["terminated"])
                .find(|ended| !ended.is_null())
                .unwrap_or(&Value::Null);
            // A finished init container keeps its restarts from before.
            if ended["exitCode"] == 0 {
                continue;
            }
            let why = format!(
                "exit code {} ({}){}",
                ended["exitCode"],
                ended["reason"].as_str().unwrap_or("unknown reason"),
                ended["message"]
                    .as_str()
                    .map(|message| format!(": {}", message.trim()))
                    .unwrap_or_default()
            );
            return if restarts >= FAILURES {
                Pod::Broken(format!(
                    "container {name} keeps crashing ({restarts} restarts): {why}"
                ))
            } else {
                Pod::Waiting(format!("restarting container {name} after {why}"))
            };
        }
    }
    let pulled: Vec<_> = messages("Pulled")
        .into_iter()
        .filter_map(|(message, _)| quoted(message))
        .collect();
    if let Some(image) = messages("Pulling")
        .into_iter()
        .filter_map(|(message, _)| quoted(message))
        .find(|image| !pulled.contains(image))
    {
        return Pod::Waiting(format!("pulling image {image}"));
    }
    let started = |container: &&&Value| {
        !container["state"]["running"].is_null() || !container["state"]["terminated"].is_null()
    };
    if pulled.is_empty() && !containers.iter().any(|container| started(&container)) {
        let stuck = ["FailedAttachVolume", "FailedMount"]
            .iter()
            .flat_map(|reason| messages(reason))
            .last();
        return match stuck {
            Some((message, _)) => Pod::Waiting(format!("{ATTACHING_FAILED}: {message}")),
            None => waiting("attaching its volumes"),
        };
    }
    match containers.iter().find(|container| !started(container)) {
        Some(container) => Pod::Waiting(format!(
            "starting container {}",
            container["name"].as_str().unwrap_or("?")
        )),
        None => waiting("waiting for its containers to report ready"),
    }
}

/// The first quoted text in an event message: the image it is about.
fn quoted(message: &str) -> Option<&str> {
    message.split('"').nth(1)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pod(status: Value) -> Value {
        json!({"kind":"Pod","metadata":{"uid":"new","creationTimestamp":"2026-01-02T00:00:00Z","labels":{"adm.dev/workspace-id":"w"}},"status":status})
    }
    fn event(reason: &str, message: &str, count: u64) -> Value {
        json!({"kind":"Event","involvedObject":{"uid":"new"},"reason":reason,"message":message,"count":count})
    }
    fn dev(state: Value) -> Value {
        json!({"containerStatuses":[{"name":"dev","image":"r/dev:1","ready":false,"restartCount":0,"state":state}]})
    }
    fn waiting(objects: &[Value]) -> String {
        match state(objects, "w") {
            Pod::Waiting(doing) => doing,
            Pod::Broken(reason) => panic!("broken: {reason}"),
        }
    }
    fn broken(objects: &[Value]) -> String {
        match state(objects, "w") {
            Pod::Broken(reason) => reason,
            Pod::Waiting(doing) => panic!("waiting: {doing}"),
        }
    }

    #[test]
    fn a_pod_getting_ready_says_what_it_is_doing() {
        let creating = || pod(dev(json!({"waiting":{"reason":"ContainerCreating"}})));
        assert_eq!(waiting(&[]), "creating its Pod");
        let mut old = pod(json!({}));
        old["metadata"]["deletionTimestamp"] = json!("2026-01-01T00:00:00Z");
        assert_eq!(waiting(&[old]), "stopping its previous Pod");
        assert_eq!(
            waiting(&[pod(
                json!({"conditions":[{"type":"PodScheduled","status":"False","message":"0/3 nodes are available"}]})
            )]),
            "waiting for a node: 0/3 nodes are available"
        );
        assert_eq!(waiting(&[creating()]), "attaching its volumes");
        assert_eq!(
            waiting(&[
                creating(),
                event("FailedAttachVolume", "volume is not ready", 2)
            ]),
            "attaching its volumes, which failed and is retried: volume is not ready"
        );
        let pulling = event("Pulling", "Pulling image \"r/dev:1\"", 1);
        assert_eq!(
            waiting(&[creating(), pulling.clone()]),
            "pulling image r/dev:1"
        );
        let pulled = event("Pulled", "Successfully pulled image \"r/dev:1\" in 174s", 1);
        assert_eq!(
            waiting(&[creating(), pulling, pulled]),
            "starting container dev"
        );
        assert_eq!(
            waiting(&[pod(dev(json!({"running":{}})))]),
            "waiting for its containers to report ready"
        );
    }

    #[test]
    fn an_image_that_cannot_be_pulled_fails_on_the_third_attempt_with_the_registrys_reason() {
        let backing_off = || {
            pod(dev(
                json!({"waiting":{"reason":"ImagePullBackOff","message":"Back-off pulling image"}}),
            ))
        };
        let failed = |count| {
            event(
                "Failed",
                "Failed to pull image \"r/dev:1\": manifest unknown",
                count,
            )
        };
        assert_eq!(
            waiting(&[backing_off(), failed(2)]),
            "pulling image r/dev:1, which failed and is retried: manifest unknown"
        );
        assert_eq!(
            broken(&[backing_off(), failed(3)]),
            "image r/dev:1 can't be pulled (3 attempts): manifest unknown"
        );
        // A pull that recovered is no failure, whatever its old events say.
        assert_eq!(
            waiting(&[pod(dev(json!({"running":{}}))), failed(5)]),
            "waiting for its containers to report ready"
        );
        assert_eq!(
            broken(&[pod(dev(
                json!({"waiting":{"reason":"InvalidImageName","message":"invalid reference format"}})
            ))]),
            "image r/dev:1 can't be pulled: invalid reference format"
        );
    }

    #[test]
    fn a_container_that_keeps_crashing_fails_on_its_third_restart() {
        let crashing = |restarts: u64| {
            pod(
                json!({"containerStatuses":[{"name":"dev","image":"r/dev:1","ready":false,"restartCount":restarts,
                "state":{"waiting":{"reason":"CrashLoopBackOff"}},
                "lastState":{"terminated":{"exitCode":1,"reason":"Error","message":"no config\n"}}}]}),
            )
        };
        assert_eq!(
            waiting(&[crashing(1)]),
            "restarting container dev after exit code 1 (Error): no config"
        );
        assert_eq!(
            broken(&[crashing(3)]),
            "container dev keeps crashing (3 restarts): exit code 1 (Error): no config"
        );
        // An init container that succeeded in the end is not crashing.
        assert_eq!(
            waiting(&[pod(json!({
                "initContainerStatuses":[{"name":"setup","image":"r/setup:1","ready":true,"restartCount":4,"state":{"terminated":{"exitCode":0}}}],
                "containerStatuses":[{"name":"dev","image":"r/dev:1","ready":false,"restartCount":0,"state":{"running":{}}}]
            }))]),
            "waiting for its containers to report ready"
        );
    }
}
