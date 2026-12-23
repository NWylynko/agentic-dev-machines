//! A coding agent reports to the bot that manages it (TASK-140).
//!
//! A coding workspace's `manager` is a bot's immutable ID: a bot's createAgent
//! names itself, `adm create --manager BOT` names a live bot. The agent's
//! `messageManager` tool posts to `POST /v1/workspaces/MANAGER/runtime/message`
//! with its Pod token. The lifecycle checks that MANAGER is the caller's own
//! manager and forwards the text to the bot runner's
//! `/v1/workspaces/MANAGER/agent-messages` (coding Pods cannot reach bot Pods).
//! The coding Pod's token never leaves the lifecycle: the bot runner gets a
//! one-delivery bearer instead, which it presents to `runtime/authorize` with
//! action `message` to learn which agent is speaking.
//!
//! A bot adopts an agent whose manager bot was deleted (TASK-161,
//! `adopt_agent`): `POST /v1/workspaces/AGENT/runtime/adopt` with the bot's
//! Pod token. The store keeps the old manager in `previous_managers`. The
//! agent's Pod keeps the manager it started with in its messageManager path,
//! so a message naming the current manager or a previous one is delivered to
//! the current manager.

use crate::token_digest::TokenDigest;
use crate::workspaces::WorkspaceStore;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeMap, io::Read, net::IpAddr, sync::Mutex, time::Duration};

/// Prefix of the bearer a bot runner receives with one agent message.
const AGENT_MESSAGE_DELIVERY_BEARER_PREFIX: &str = "adm-agent-message-delivery.";
const AGENT_MESSAGE_FORWARD_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_AGENT_MESSAGE_RESPONSE_BYTES: u64 = 64 * 1024;

struct AgentMessageDelivery {
    manager_id: String,
    agent_id: String,
    agent_name: String,
}

/// Deliveries in flight, by bearer. An entry lives only while its forward to
/// the bot runner is open, and is consumed by the bot's first authorize.
static AGENT_MESSAGE_DELIVERIES: Mutex<BTreeMap<TokenDigest, AgentMessageDelivery>> =
    Mutex::new(BTreeMap::new());

/// Removes a delivery's bearer however its forward ends.
struct AgentMessageDeliveryBearer(TokenDigest);

impl Drop for AgentMessageDeliveryBearer {
    fn drop(&mut self) {
        AGENT_MESSAGE_DELIVERIES
            .lock()
            .expect("agent message deliveries lock")
            .remove(&self.0);
    }
}

pub(crate) fn is_agent_message_route(method: &str, path: &str) -> bool {
    method == "POST" && agent_message_manager_id(path).is_some()
}

fn agent_message_manager_id(path: &str) -> Option<&str> {
    path.strip_prefix("/v1/workspaces/")?
        .strip_suffix("/runtime/message")
        .filter(|id| !id.is_empty() && !id.contains('/'))
}

/// Operator creates name the manager by bot name or ID; admission stores the
/// live bot's immutable ID so a retry with either spelling replays.
pub(crate) fn resolve_create_manager(store: &WorkspaceStore, operation: &mut Value) -> Result<()> {
    if operation["kind"] != "create" {
        return Ok(());
    }
    let Some(requested) = operation["spec"]["manager"].as_str() else {
        return Ok(());
    };
    let bot = store.find(requested)?;
    ensure!(
        bot.role == "bot",
        "--manager must name a bot; {} is a coding workspace",
        bot.name
    );
    ensure!(
        bot.phase != "deleting" && bot.phase != "deleted",
        "manager bot {} has been deleted",
        bot.name
    );
    operation["spec"]["manager"] = json!(bot.id);
    Ok(())
}

/// `POST /v1/workspaces/MANAGER/runtime/message`, from a coding Pod.
pub(crate) fn deliver_agent_message(
    cli: &crate::Cli,
    wake: &std::sync::mpsc::Sender<String>,
    path: &str,
    body: &[u8],
    authorization: &str,
) -> Result<(u16, Value)> {
    let manager_id = agent_message_manager_id(path).context("invalid agent message path")?;
    let request: Value = serde_json::from_slice(body).context("agent message must be JSON")?;
    let text = request["text"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .context("agent message needs text")?;
    let request_id = request["requestId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("agent message needs a requestId of 1-128 characters")?;
    let mut store = cli.store()?;
    let agent = crate::lifecycle::authorize_runtime_caller(cli, &store, authorization)?;
    ensure!(
        agent.role == "coding"
            && (agent.manager.as_deref() == Some(manager_id)
                || agent.previous_managers.iter().any(|id| id == manager_id)),
        "runtime caller is not authorized for workspace {manager_id}: it is not this agent's manager"
    );
    let manager_id = agent
        .manager
        .as_deref()
        .context("agent has previous managers but no manager")?;
    let manager = store.find(manager_id)?;
    ensure!(
        manager.id == manager_id && manager.role == "bot",
        "runtime caller is not authorized for workspace {manager_id}: it is not a bot"
    );
    if manager.phase == "deleting" || manager.phase == "deleted" {
        anyhow::bail!(
            "manager bot {} ({}) is deleting or deleted",
            manager.name,
            manager.id
        );
    }
    ensure!(
        manager.phase != crate::workspace_power::STOPPING,
        "manager bot {} is stopping and takes no new work; send this again in a while (once it has stopped, a message starts it)",
        manager.name
    );
    // The report starts a stopped bot and waits for it (ADM-68).
    if crate::workspace_power::needs_start(&manager) {
        let conversation = (manager.harness.as_deref()
            == Some(crate::claude_agents::CLAUDE_HARNESS))
        .then(|| {
            // Its cache is cold after a stop, and nobody could answer the
            // question what to do about that: a new conversation, as for a
            // bot's wakeup. Later reports join it.
            if store.waiting_prompts(&manager.id)? == 0 {
                anyhow::Ok("clear".to_owned())
            } else {
                anyhow::Ok("continue".to_owned())
            }
        })
        .transpose()?;
        let receipt = crate::lifecycle::admit(
            &mut store,
            &crate::lifecycle::OperationRequest::Start {
                operation_id: uuid::Uuid::new_v4().to_string(),
                workspace_id: manager.id.clone(),
                prompt: Some(crate::workspace_power::WaitingPrompt {
                    message: format!("[agent {} {}] {text}", agent.name, agent.id),
                    request_id: format!("agent-message:{}:{request_id}", agent.id),
                    when_busy: Some("followUp".into()),
                    conversation,
                }),
            },
        )?;
        eprintln!(
            "adm lifecycle: agent {} ({}) message {request_id} starts manager bot {} ({}), operation {}",
            agent.name, agent.id, manager.name, manager.id, receipt.operation_id
        );
        let _ = wake.send(receipt.operation_id.clone());
        return Ok((
            202,
            json!({"status":"waiting","operationId":receipt.operation_id}),
        ));
    }
    drop(store);
    let bearer = format!(
        "{AGENT_MESSAGE_DELIVERY_BEARER_PREFIX}{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let digest = TokenDigest::of(&bearer);
    AGENT_MESSAGE_DELIVERIES
        .lock()
        .expect("agent message deliveries lock")
        .insert(
            digest,
            AgentMessageDelivery {
                manager_id: manager.id.clone(),
                agent_id: agent.id.clone(),
                agent_name: agent.name.clone(),
            },
        );
    let _bearer = AgentMessageDeliveryBearer(digest);
    let not_running = |cause: String| {
        anyhow::anyhow!(
            "manager bot {} ({}) is not running: {cause}",
            manager.name,
            manager.id
        )
    };
    let ip = workspace_pod_ip(cli, &manager).map_err(|error| not_running(format!("{error:#}")))?;
    let host = match ip {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    let response = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(AGENT_MESSAGE_FORWARD_TIMEOUT)
        .build()?
        .post(format!(
            "http://{host}:{}/v1/workspaces/{}/agent-messages",
            cli.runtime_status_port, manager.id
        ))
        .bearer_auth(&bearer)
        .json(&json!({"text":text,"requestId":request_id}))
        .send()
        .map_err(|error| not_running(format!("{:#}", anyhow::Error::new(error))))?;
    let status = response.status().as_u16();
    let mut reply = Vec::new();
    response
        .take(MAX_AGENT_MESSAGE_RESPONSE_BYTES)
        .read_to_end(&mut reply)
        .map_err(|error| not_running(format!("read reply: {error}")))?;
    let reply: Value = serde_json::from_slice(&reply)
        .map_err(|_| not_running(format!("HTTP {status} with an invalid reply")))?;
    eprintln!(
        "adm lifecycle: agent {} ({}) message {request_id} to manager bot {} ({}): HTTP {status}",
        agent.name, agent.id, manager.name, manager.id
    );
    if status == 503 {
        return Err(not_running(
            reply["error"]["message"]
                .as_str()
                .unwrap_or("runner unavailable")
                .to_owned(),
        ));
    }
    Ok((status, reply))
}

/// The address of a workspace's one Pod.
pub(crate) fn workspace_pod_ip(
    cli: &crate::Cli,
    workspace: &crate::workspaces::Workspace,
) -> Result<IpAddr> {
    let pods: Value = serde_json::from_slice(&crate::workspaces::kubectl(
        cli,
        &[
            "get",
            "pods",
            "-n",
            &workspace.namespace,
            "-l",
            "app.kubernetes.io/managed-by=adm",
            "-o",
            "json",
        ],
        None,
    )?)
    .context("decode workspace Pod list")?;
    let ips = pods["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|pod| pod["metadata"]["labels"]["adm.dev/workspace-id"] == workspace.id.as_str())
        .filter_map(|pod| pod["status"]["podIP"].as_str()?.parse::<IpAddr>().ok())
        .collect::<Vec<_>>();
    match ips.as_slice() {
        [ip] => Ok(*ip),
        [] => anyhow::bail!("its workspace Pod is missing or has no IP"),
        _ => anyhow::bail!("multiple Pods match its workspace ID"),
    }
}

/// `runtime/authorize` for action `message`: only a delivery bearer the
/// lifecycle handed this bot passes, once. Returns the speaking agent.
/// `None` when the bearer is not a delivery bearer.
pub(crate) fn authorize_agent_message_delivery(
    authorization: &str,
    target_id: &str,
    action: &str,
) -> Option<Result<Value>> {
    let bearer = authorization
        .strip_prefix("Bearer ")
        .filter(|bearer| bearer.starts_with(AGENT_MESSAGE_DELIVERY_BEARER_PREFIX))?;
    let delivery = AGENT_MESSAGE_DELIVERIES
        .lock()
        .expect("agent message deliveries lock")
        .remove(&TokenDigest::of(bearer));
    Some(match delivery {
        Some(delivery) if action == "message" && delivery.manager_id == target_id => {
            Ok(json!({"allowed":true,"agent":{"id":delivery.agent_id,"name":delivery.agent_name}}))
        }
        _ => Err(anyhow::anyhow!(
            "runtime caller is not authorized for workspace {target_id}: unknown or used agent message delivery"
        )),
    })
}

pub(crate) fn is_adopt_agent_route(method: &str, path: &str) -> bool {
    method == "POST" && adopted_agent_id(path).is_some()
}

fn adopted_agent_id(path: &str) -> Option<&str> {
    path.strip_prefix("/v1/workspaces/")?
        .strip_suffix("/runtime/adopt")
        .filter(|id| !id.is_empty() && !id.contains('/'))
}

/// `POST /v1/workspaces/AGENT/runtime/adopt`, from a bot Pod (TASK-161): the
/// bot becomes AGENT's manager if AGENT's manager bot is deleted.
pub(crate) fn adopt_agent(
    cli: &crate::Cli,
    path: &str,
    authorization: &str,
) -> Result<(u16, Value)> {
    let agent_id = adopted_agent_id(path).context("invalid adopt path")?;
    let mut store = cli.store()?;
    let bot = crate::lifecycle::authorize_runtime_caller(cli, &store, authorization)?;
    ensure!(
        bot.role == "bot",
        "runtime caller is not authorized for workspace {agent_id}: only bots adopt agents"
    );
    Ok(match store.adopt_agent(agent_id, &bot.id)? {
        crate::workspaces::AgentAdoption::Adopted(agent) => {
            eprintln!(
                "adm lifecycle: bot {} ({}) manages agent {} ({}); previous managers {:?}",
                bot.name, bot.id, agent.name, agent.id, agent.previous_managers
            );
            (
                200,
                json!({
                    "id": agent.id,
                    "name": agent.name,
                    "manager": agent.manager,
                    "previousManagers": agent.previous_managers,
                }),
            )
        }
        crate::workspaces::AgentAdoption::Refused {
            status,
            code,
            message,
        } => (status, json!({"error":{"code":code,"message":message}})),
    })
}
