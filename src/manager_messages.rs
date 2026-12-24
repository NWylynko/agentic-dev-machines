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
//! action `message` to learn which agent is speaking. Its answer is passed on:
//! `waiting` when it keeps the text for a Claude that is starting (ADM-260,
//! packages/runner/src/kept-messages.ts), as this file answers for a stopped bot.
//!
//! A bot adopts an agent whose manager bot was deleted (TASK-161,
//! `adopt_agent`): `POST /v1/workspaces/AGENT/runtime/adopt` with the bot's
//! Pod token. The store keeps the old manager in `previous_managers`. The
//! agent's Pod keeps the manager it started with in its messageManager path,
//! so a message naming the current manager or a previous one is delivered to
//! the current manager.
//!
//! A bot messages another bot over the same route and delivery (ADM-185);
//! `bot_messages.rs` has what is different.

use crate::{
    lifecycle::PODS_NOT_LISTED,
    lifecycle_http::{Answer, Call, Refusal},
    lifecycle_routes::{Authorized, Speaker},
    token_digest::TokenDigest,
    workspaces::{Workspace, WorkspaceStore},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::Read,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};

/// Prefix of the bearer a bot runner receives with one agent message.
const AGENT_MESSAGE_DELIVERY_BEARER_PREFIX: &str = "adm-agent-message-delivery.";
/// Under the 30 s that the sender waits, the list of the receiver's Pods
/// included. A receiver may first start a new conversation.
const AGENT_MESSAGE_FORWARD_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_AGENT_MESSAGE_RESPONSE_BYTES: u64 = 64 * 1024;

struct AgentMessageDelivery {
    receiver_id: String,
    sender_id: String,
    sender_name: String,
    from_bot: bool,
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

/// Unknown fields are let through: a workspace keeps the runner it was made
/// with, which may send one a later release has dropped.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentMessage {
    text: Option<String>,
    request_id: Option<String>,
}

/// The bot an agent's report goes to: its current manager.
fn manager_of(store: &WorkspaceStore, agent: &Workspace, named: &str) -> Result<Workspace> {
    ensure!(
        agent.role == "coding"
            && (agent.manager.as_deref() == Some(named)
                || agent.previous_managers.iter().any(|id| id == named)),
        "runtime caller is not authorized for workspace {named}: it is not this agent's manager"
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
    Ok(manager)
}

/// `POST /v1/workspaces/BOT/runtime/message`: a coding agent reports to its
/// manager, or a bot messages another bot. The answer is the receiver's
/// runner's, unless the message has to start the receiver first.
pub(crate) fn deliver_message(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let request: AgentMessage = call.body()?;
    let text = request
        .text
        .as_deref()
        .filter(|text| !text.trim().is_empty())
        .context("agent message needs text")?;
    let request_id = request
        .request_id
        .as_deref()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("agent message needs a requestId of 1-128 characters")?;
    let mut store = cli.store()?;
    let sender = crate::lifecycle::authorize_runtime_caller(cli, &store, call.authorization())?;
    if sender.role != "bot" {
        let manager = manager_of(&store, &sender, call.id())?;
        return hand_over(call, store, &sender, &manager, text, request_id);
    }
    let receiver = crate::bot_messages::receiver(&store, &sender, call.id())?;
    let text = crate::bot_messages::as_the_receiver_reads_it(&sender, text)?;
    store.count_bot_message(&sender, &receiver, request_id)?;
    let answer = hand_over(call, store, &sender, &receiver, &text, request_id);
    let may_have_arrived = match &answer {
        Ok((status, _)) => !(400..500).contains(status),
        Err(error) => error
            .downcast_ref::<Refusal>()
            .is_some_and(|refusal| refusal.status() == MESSAGE_UNCONFIRMED),
    };
    if !may_have_arrived {
        cli.store()?
            .uncount_bot_message(&sender, &receiver, request_id)?;
    }
    answer
}

/// The receiver was reached, but hasn't said whether it took the message.
const MESSAGE_UNCONFIRMED: u16 = 504;

fn hand_over(
    call: &Call,
    mut store: WorkspaceStore,
    sender: &Workspace,
    receiver: &Workspace,
    text: &str,
    request_id: &str,
) -> Answer<Value> {
    let cli = call.cli();
    let from_bot = sender.role == "bot";
    let (speaker, called) = if from_bot {
        ("bot", "bot")
    } else {
        ("agent", "manager bot")
    };
    ensure!(
        receiver.phase != crate::workspace_power::STOPPING,
        "{called} {} is stopping and takes no new work; send this again in a while (once it has stopped, a message starts it)",
        receiver.name
    );
    // The message starts a stopped bot and waits for it (ADM-68).
    if crate::workspace_power::needs_start(receiver) {
        let conversation = (receiver.harness.as_deref()
            == Some(crate::claude_agents::CLAUDE_HARNESS))
        .then(|| {
            // Its cache is cold after a stop, and nobody could answer the
            // question what to do about that: a new conversation, as for a
            // bot's wakeup. Later messages join it.
            if store.waiting_prompts(&receiver.id)? == 0 {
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
                workspace_id: receiver.id.clone(),
                prompt: Some(crate::workspace_power::WaitingPrompt {
                    message: if from_bot {
                        text.to_owned()
                    } else {
                        format!("[agent {} {}] {text}", sender.name, sender.id)
                    },
                    request_id: format!("{speaker}-message:{}:{request_id}", sender.id),
                    when_busy: Some("followUp".into()),
                    conversation,
                }),
            },
        )?;
        eprintln!(
            "adm lifecycle: {speaker} {} ({}) message {request_id} starts {called} {} ({}), operation {}",
            sender.name, sender.id, receiver.name, receiver.id, receipt.operation_id
        );
        call.wake(&receipt.operation_id);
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
                receiver_id: receiver.id.clone(),
                sender_id: sender.id.clone(),
                sender_name: sender.name.clone(),
                from_bot,
            },
        );
    let _bearer = AgentMessageDeliveryBearer(digest);
    let not_running = |cause: String| {
        Refusal::new(410, "WORKSPACE_UNAVAILABLE").because(format!(
            "{called} {} ({}) is not running: {cause}",
            receiver.name, receiver.id
        ))
    };
    let unconfirmed = |cause: String| {
        Refusal::new(MESSAGE_UNCONFIRMED, "MESSAGE_UNCONFIRMED").because(format!(
            "{called} {} ({}) did not confirm the message ({cause}); it may still have arrived",
            receiver.name, receiver.id
        ))
    };
    let asked_at = Instant::now();
    let pods = workspace_pods(cli, receiver, crate::workspaces::kubectl_for_list).map_err(|error| {
        // kubectl's own words can name cluster addresses: only for the log.
        eprintln!(
            "adm lifecycle: {speaker} {} ({}) message {request_id} not delivered to {called} {} ({}): its Pods were not listed: {error:#}",
            sender.name, sender.id, receiver.name, receiver.id
        );
        Refusal::new(410, "WORKSPACE_UNAVAILABLE").because(format!(
            "{PODS_NOT_LISTED}, so this message was not delivered to {called} {} ({}), which may be running. If an earlier try got no answer, that one may still have arrived.",
            receiver.name, receiver.id
        ))
    })?;
    let ip = one_pod_ip(&pods, receiver).map_err(|error| not_running(format!("{error:#}")))?;
    let host = match ip {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => format!("[{ip}]"),
    };
    let response = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(AGENT_MESSAGE_FORWARD_TIMEOUT.saturating_sub(asked_at.elapsed()))
        .build()?
        .post(format!(
            "http://{host}:{}/v1/workspaces/{}/agent-messages",
            cli.runtime_status_port, receiver.id
        ))
        .bearer_auth(&bearer)
        .json(&json!({"text":text,"requestId":request_id}))
        .send()
        .map_err(|error| {
            let reached = !error.is_connect();
            let cause = format!("{:#}", anyhow::Error::new(error));
            if reached {
                unconfirmed(cause)
            } else {
                not_running(cause)
            }
        })?;
    let status = response.status().as_u16();
    let mut reply = Vec::new();
    response
        .take(MAX_AGENT_MESSAGE_RESPONSE_BYTES)
        .read_to_end(&mut reply)
        .map_err(|error| unconfirmed(format!("read reply: {error}")))?;
    let reply: Value = serde_json::from_slice(&reply)
        .map_err(|_| unconfirmed(format!("HTTP {status} with an invalid reply")))?;
    eprintln!(
        "adm lifecycle: {speaker} {} ({}) message {request_id} to {called} {} ({}): HTTP {status}",
        sender.name, sender.id, receiver.name, receiver.id
    );
    if status == 503 {
        return Err(not_running(
            reply["error"]["message"]
                .as_str()
                .unwrap_or("runner unavailable")
                .to_owned(),
        )
        .into());
    }
    // A runner from before ADM-185 takes messages only from agents.
    if from_bot && status == 403 && reply["error"]["code"] == "AGENT_MESSAGE_FORBIDDEN" {
        return Err(Refusal::new(409, "BOT_RELEASE_TOO_OLD")
            .because(format!(
                "bot {} runs an older ADM release that takes no messages from bots; ask the user to run adm update-workspace {}",
                receiver.name, receiver.name
            ))
            .into());
    }
    Ok((status, reply))
}

/// The address of a workspace's one Pod. The list has no time limit: a stop
/// takes a failed one for a runner that can't be asked, and `adm stop --force`
/// then goes on without waiting for the agent's work.
pub(crate) fn workspace_pod_ip(cli: &crate::Cli, workspace: &Workspace) -> Result<IpAddr> {
    let pods = workspace_pods(cli, workspace, crate::workspaces::kubectl)?;
    one_pod_ip(&pods, workspace)
}

fn workspace_pods(
    cli: &crate::Cli,
    workspace: &Workspace,
    kubectl: impl Fn(&crate::Cli, &[&str], Option<&[u8]>) -> Result<Vec<u8>>,
) -> Result<Value> {
    serde_json::from_slice(&kubectl(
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
    .context("decode workspace Pod list")
}

fn one_pod_ip(pods: &Value, workspace: &Workspace) -> Result<IpAddr> {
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
/// lifecycle handed this bot passes, once. Returns the speaking agent or bot.
/// `None` when the bearer is not a delivery bearer.
pub(crate) fn authorize_agent_message_delivery(
    authorization: &str,
    target_id: &str,
    action: &str,
) -> Option<Result<Authorized>> {
    let bearer = authorization
        .strip_prefix("Bearer ")
        .filter(|bearer| bearer.starts_with(AGENT_MESSAGE_DELIVERY_BEARER_PREFIX))?;
    let delivery = AGENT_MESSAGE_DELIVERIES
        .lock()
        .expect("agent message deliveries lock")
        .remove(&TokenDigest::of(bearer));
    Some(match delivery {
        Some(delivery) if action == "message" && delivery.receiver_id == target_id => {
            let speaker = Speaker {
                id: delivery.sender_id,
                name: delivery.sender_name,
            };
            Ok(if delivery.from_bot {
                Authorized::message_from_bot(speaker)
            } else {
                Authorized::message_from_agent(speaker)
            })
        }
        _ => Err(anyhow::anyhow!(
            "runtime caller is not authorized for workspace {target_id}: unknown or used agent message delivery"
        )),
    })
}

/// `POST /v1/workspaces/AGENT/runtime/adopt`, from a bot Pod (TASK-161): the
/// bot becomes AGENT's manager if AGENT's manager bot is deleted.
pub(crate) fn adopt_agent(call: &Call) -> Answer<AdoptedAgent> {
    call.cli().check_lifecycle_fence()?;
    let agent_id = call.id();
    let mut store = call.cli().store()?;
    let bot = crate::lifecycle::authorize_runtime_caller(call.cli(), &store, call.authorization())?;
    ensure!(
        bot.role == "bot",
        "runtime caller is not authorized for workspace {agent_id}: only bots adopt agents"
    );
    match store.adopt_agent(agent_id, &bot.id)? {
        crate::workspaces::AgentAdoption::Adopted(agent) => {
            eprintln!(
                "adm lifecycle: bot {} ({}) manages agent {} ({}); previous managers {:?}",
                bot.name, bot.id, agent.name, agent.id, agent.previous_managers
            );
            Ok((
                200,
                AdoptedAgent {
                    id: agent.id,
                    name: agent.name,
                    manager: agent.manager,
                    previous_managers: agent.previous_managers,
                },
            ))
        }
        crate::workspaces::AgentAdoption::Refused {
            status,
            code,
            message,
        } => Err(Refusal::new(status, code).because(message).into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdoptedAgent {
    id: String,
    name: String,
    manager: Option<String>,
    previous_managers: Vec<String>,
}
