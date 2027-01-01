//! A key with which one service passes the owner's messages to one bot (ADM-379),
//! such as a website the owner chats on. Three calls are here: send the bot a
//! message, ask whether it works, read what it answered. Those for the bot's
//! schedule are in `bot_key_schedule.rs`, and it opens nothing else.
//!
//! The key names the bot, by its immutable ID, so no call does. Only its
//! SHA-256 is stored, and it is looked up on every call, so a revoke works at
//! once. `lifecycle_http.rs` refuses it on every other route.
//!
//! Delivery is that of agents' and bots' messages (`manager_messages.rs`). What
//! is new is the ledger: a request ID that the bot took is never delivered
//! again, however much later it comes. For one whose answer was lost the bot's
//! runner knows (packages/runner/src/owner-messages.ts).
//!
//! What the runner says comes from the bot's own Pod, so of it only known
//! fields go on, and none of its error texts. Never log the key or a text.

use crate::{
    lifecycle_http::{Answer, Api, BadBody, Call, Refusal, bot_key, operator},
    lifecycle_routes::Speaker,
    manager_messages::{Sender, hand_over},
    token_digest::TokenDigest,
    workspaces::{Workspace, WorkspaceStore, now},
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use clap::Subcommand;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub const BOT_KEY_TABLES: &str = "CREATE TABLE IF NOT EXISTS bot_keys(bot_id TEXT PRIMARY KEY,key_hash TEXT NOT NULL UNIQUE,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS bot_key_messages(bot_id TEXT NOT NULL,request_id TEXT NOT NULL,text_hash TEXT NOT NULL,sent_at INTEGER NOT NULL,taken INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(bot_id,request_id));";

pub(crate) const BOT_KEY_PREFIX: &str = "admbot_";
/// In front of the site's request ID, in the runner and in `waiting_prompts`.
const REQUEST_ID_PREFIX: &str = "owner-message:";
const MAX_MESSAGE_CHARACTERS: usize = 20_000;
/// Under the 15 s that the site waits for a read, the list of Pods included.
const RUNNER_ANSWERS_WITHIN: Duration = Duration::from_secs(5);
/// Every line break Unicode knows: a reader may show any of them as one.
const LINE_BREAKS: [char; 7] = [
    '\n', '\r', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}',
];

#[derive(Subcommand, Debug)]
pub enum BotKeyAction {
    /// Make a key for one bot and print it, once. Whoever has it can send this bot messages that it reads as yours, read its answers, and see and change when its scheduled tasks run; nothing else.
    Create {
        #[arg(value_name = "BOT|ID")]
        bot: String,
    },
    /// Take the bot's key back. It stops working at once.
    Revoke {
        #[arg(value_name = "BOT|ID")]
        bot: String,
    },
}

pub fn run(cli: &crate::Cli, action: &BotKeyAction) -> Result<()> {
    let (BotKeyAction::Create { bot } | BotKeyAction::Revoke { bot }) = action;
    let bot = cli.workspace(bot, false)?;
    let path = format!("/v1/workspaces/{}/bot-key", bot.id);
    match action {
        BotKeyAction::Create { .. } => {
            let made = cli.request_lifecycle("POST", &path, Some(&json!({})))?;
            // Alone on stdout, so that a script can store it without showing it.
            println!("{}", made["key"].as_str().context("no key in the answer")?);
            eprintln!(
                "This is the key of bot {} ({}). ADM can't show it again; adm bot-key revoke {} takes it back.",
                bot.name, bot.id, bot.name
            );
        }
        BotKeyAction::Revoke { .. } => {
            cli.request_lifecycle("DELETE", &path, None)?;
            println!("Revoked the key of bot {} ({})", bot.name, bot.id);
        }
    }
    Ok(())
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    let (get, post, delete) = (Method::GET, Method::POST, Method::DELETE);
    Router::new()
        .route(
            "/v1/workspaces/{id}/bot-key",
            operator(&post, create).merge(operator(&delete, revoke)),
        )
        .route("/v1/bot-key/messages", bot_key(&post, send))
        .route("/v1/bot-key/messages/{id}", bot_key(&get, message))
        .route("/v1/bot-key/status", bot_key(&get, status))
}

// --- The owner's side -------------------------------------------------------------

fn create(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    let mut store = call.cli().store()?;
    let bot = store.active(call.id())?;
    ensure!(bot.id == call.id(), "workspace not found: {}", call.id());
    if bot.role != "bot" {
        return Err(Refusal::new(400, "NOT_A_BOT")
            .because(format!(
                "{} is a coding workspace: only a bot can have a key",
                bot.name
            ))
            .into());
    }
    let key = new_key(BOT_KEY_PREFIX)?;
    if !store.keep_bot_key(&bot.id, &TokenDigest::of(&key))? {
        return Err(Refusal::new(409, "BOT_KEY_EXISTS")
            .because(format!(
                "bot {} has a key already, which can't be shown again. adm bot-key revoke {} takes it back; then make a new one",
                bot.name, bot.name
            ))
            .into());
    }
    eprintln!(
        "adm lifecycle: made a key for bot {} ({})",
        bot.name, bot.id
    );
    Ok((201, json!({ "key": key })))
}

fn revoke(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    if !call.cli().store()?.drop_bot_key(call.id())? {
        return Err(Refusal::new(404, "BOT_KEY_NOT_FOUND")
            .because("this bot has no key".into())
            .into());
    }
    eprintln!("adm lifecycle: revoked the key of bot {}", call.id());
    Ok((200, json!({"revoked":true})))
}

pub(crate) fn new_key(prefix: &str) -> Result<String> {
    let mut bytes = [0u8; 32];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes)
        .map_err(|_| anyhow::anyhow!("the system gave no random bytes"))?;
    Ok(format!("{prefix}{}", crate::token_digest::hex(&bytes)))
}

// --- The key's side ---------------------------------------------------------------

/// The bot whose key the caller has.
pub(crate) fn bot_of(call: &Call, store: &WorkspaceStore) -> Result<Workspace> {
    let digest = call
        .authorization()
        .strip_prefix("Bearer ")
        .map(TokenDigest::of);
    let id = digest
        .map(|digest| store.bot_of_key(&digest))
        .transpose()?
        .flatten()
        .ok_or_else(|| {
            Refusal::new(401, "UNAUTHORIZED")
                .because("valid lifecycle bearer token required".into())
        })?;
    let bot = store.find(&id)?;
    if bot.id != id || matches!(bot.phase.as_str(), "deleting" | "deleted") {
        return Err(Refusal::new(410, "BOT_DELETED")
            .because("the bot this key was made for is deleted".into())
            .into());
    }
    Ok(bot)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnerMessage {
    request_id: String,
    text: String,
}

pub(crate) fn is_request_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

/// What every owner's message starts with. The runners read the ID back from
/// it (packages/runner/src/owner-messages.ts).
pub(crate) fn as_the_bot_reads_it(request_id: &str, text: &str) -> String {
    format!("[owner {request_id}] From the user, through their website:\n\n{text}")
}

/// An agent's own words, in which no line can pass for the start of an owner's
/// message. A bot's words are quoted whole (`bot_messages.rs`).
pub(crate) fn without_owner_marker(text: &str) -> String {
    let mut quoted = String::with_capacity(text.len());
    for line in text.split_inclusive(LINE_BREAKS) {
        if line.trim_start().to_ascii_lowercase().starts_with("[owner") {
            quoted.push_str("> ");
        }
        quoted.push_str(line);
    }
    quoted
}

/// `POST /v1/bot-key/messages`
fn send(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let mut store = cli.store()?;
    let bot = bot_of(call, &store)?;
    // Not serde's own words: they can quote the text.
    let OwnerMessage { request_id, text } = call.body().map_err(|_| {
        BadBody::from(anyhow::anyhow!(
            "the body must be a JSON object with the strings requestId and text"
        ))
    })?;
    if !is_request_id(&request_id) {
        return Err(BadBody::from(anyhow::anyhow!(
            "requestId must be 1 to 64 characters out of A-Z a-z 0-9 . _ -"
        ))
        .into());
    }
    if text.trim().is_empty() || text.chars().count() > MAX_MESSAGE_CHARACTERS {
        return Err(BadBody::from(anyhow::anyhow!(
            "text must be 1 to {MAX_MESSAGE_CHARACTERS} characters, and not only white space"
        ))
        .into());
    }
    let accepted = json!({"requestId":request_id,"status":"accepted"});
    if store.note_owner_message(&bot.id, &request_id, &TokenDigest::of(&text))? {
        return Ok((202, accepted));
    }
    if store.keep_for_a_bot_being_made(&bot.id, &request_id, &text)? {
        return Ok((202, accepted));
    }
    // It may have become ready since.
    let bot = store.find(&bot.id)?;
    let sender = Sender {
        speaker: Speaker {
            id: "owner".into(),
            name: "owner".into(),
        },
        kind: "owner",
    };
    let (status, reply) = hand_over(
        call,
        store,
        &sender,
        &bot,
        &as_the_bot_reads_it(&request_id, &text),
        &request_id,
    )
    .map_err(|error| in_our_words(error, &bot))?;
    match status {
        // The start that it caused marks it once it is delivered.
        200..=299 if reply.get("operationId").is_some() => {}
        200..=299 => cli.store()?.owner_message_taken(&bot.id, &request_id)?,
        // Its words can be about the message, or the bot's own.
        400..=499 if reply["error"]["code"] == "AGENT_MESSAGE_FORBIDDEN" => {
            return Err(release_too_old(&bot).into());
        }
        400..=499 if status != 410 => {
            return Err(Refusal::new(409, "BOT_MESSAGE_REFUSED")
                .because(format!(
                    "not delivered: bot {} takes no message now. Send it again later, with the same requestId",
                    bot.name
                ))
                .into());
        }
        410 | 503 => return Err(unavailable(&bot).into()),
        _ => return Err(unconfirmed(&bot).into()),
    }
    Ok((202, accepted))
}

/// What a delivery that failed on the way says, without an address or a
/// runner's words.
fn in_our_words(error: anyhow::Error, bot: &Workspace) -> anyhow::Error {
    match error.downcast_ref::<Refusal>().map(Refusal::status) {
        Some(504) => unconfirmed(bot).into(),
        Some(_) => unavailable(bot).into(),
        None => error,
    }
}

fn unavailable(bot: &Workspace) -> Refusal {
    Refusal::new(503, "BOT_UNAVAILABLE").because(format!(
        "not delivered: bot {} can't be reached now. Send it again, with the same requestId",
        bot.name
    ))
}

fn unconfirmed(bot: &Workspace) -> Refusal {
    Refusal::new(504, "MESSAGE_UNCONFIRMED").because(format!(
        "bot {} did not confirm the message, which may have arrived. Send it again, with the same requestId",
        bot.name
    ))
}

pub(crate) fn release_too_old(bot: &Workspace) -> Refusal {
    Refusal::new(409, "BOT_RELEASE_TOO_OLD").because(format!(
        "bot {} runs an older ADM release that can't do this; run adm update-workspace {}",
        bot.name, bot.name
    ))
}

/// `GET /v1/bot-key/status`
fn status(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let bot = bot_of(call, &cli.store()?)?;
    let look = look_at(cli, &bot, None)?;
    Ok((
        200,
        json!({
            "bot":{"id":bot.id,"name":bot.name},
            "status":look.status,
            "lastTurn":look.turn,
        }),
    ))
}

/// `GET /v1/bot-key/messages/REQUEST_ID`
fn message(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let request_id = call.id();
    let bot = bot_of(call, &cli.store()?)?;
    let not_found = || {
        Refusal::new(404, "MESSAGE_NOT_FOUND")
            .because("the bot took no message with this requestId".into())
    };
    if cli
        .store()?
        .is_owner_message_taken(&bot.id, request_id)?
        .is_none()
    {
        return Err(not_found().into());
    }
    let look = look_at(cli, &bot, Some(request_id))?;
    if look.unknown {
        // Asked after the runner: it may have been delivered just now.
        return Err(
            match cli.store()?.is_owner_message_taken(&bot.id, request_id)? {
                Some(true) => Refusal::new(410, "TURN_NOT_KEPT").because(
                    "the message was delivered, but its turn can't be found any more".into(),
                ),
                _ => not_found(),
            }
            .into(),
        );
    }
    Ok((
        200,
        json!({"requestId":request_id,"status":look.status,"turn":look.turn}),
    ))
}

struct Look {
    status: String,
    turn: Value,
    /// The runner answered, and doesn't know the message.
    unknown: bool,
}

/// What the bot does now, and its last turn or the one that read `request_id`.
fn look_at(cli: &crate::Cli, bot: &Workspace, request_id: Option<&str>) -> Result<Look> {
    let without_runner = |status: &str| Look {
        status: status.into(),
        turn: Value::Null,
        unknown: false,
    };
    match bot.phase.as_str() {
        "ready" => {}
        crate::workspace_power::STOPPING => return Ok(without_runner("stopping")),
        crate::workspace_power::STOPPED => return Ok(without_runner("stopped")),
        crate::workspace_power::STARTING | crate::agent_queue::QUEUED | "provisioning" => {
            return Ok(without_runner("starting"));
        }
        _ if crate::workspace_power::needs_start(bot) => return Ok(without_runner("stopped")),
        _ => return Ok(without_runner("unreachable")),
    }
    let asked = crate::workspace_power::call_runner_within(
        cli,
        bot,
        "owner-turn",
        &json!({ "requestId": request_id }),
        RUNNER_ANSWERS_WITHIN,
        crate::cluster::LIST_READ_LIMIT,
    );
    let (status, answer) = match asked {
        Ok(answered) => answered,
        Err(error) => {
            eprintln!(
                "adm lifecycle: bot {} ({}) can't be asked for its turn: {error:#}",
                bot.name, bot.id
            );
            return Ok(without_runner("unreachable"));
        }
    };
    if status == 403 || status == 404 && answer["error"]["code"] == "NOT_FOUND" {
        return Err(release_too_old(bot).into());
    }
    if status != 200 {
        eprintln!(
            "adm lifecycle: bot {} ({}) did not tell its turn: HTTP {status}",
            bot.name, bot.id
        );
        return Ok(without_runner("unreachable"));
    }
    let known = ["idle", "working", "waiting", "error", "starting"];
    let Some(status) = answer["status"]
        .as_str()
        .filter(|status| known.contains(status))
    else {
        return Ok(without_runner("unreachable"));
    };
    Ok(Look {
        status: status.into(),
        turn: turn_of(&answer["turn"]),
        unknown: request_id.is_some() && answer["known"] == false,
    })
}

/// The fields of a turn, and nothing else the bot's Pod may have put there.
fn turn_of(told: &Value) -> Value {
    let state = told["state"].as_str().unwrap_or_default();
    let (Some(id), true) = (
        told["id"].as_str().filter(|id| id.len() <= 200),
        ["working", "finished", "failed"].contains(&state),
    ) else {
        return Value::Null;
    };
    let request_ids: Vec<&str> = told["requestIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| is_request_id(id))
        .collect();
    json!({
        "id":id,
        "requestIds":request_ids,
        "state":state,
        "text":told["text"].as_str().filter(|_| state != "working"),
    })
}

// --- Store ------------------------------------------------------------------------

/// A waiting prompt was delivered: if it was the owner's, never again.
pub(crate) fn waiting_message_taken(
    connection: &Connection,
    bot_id: &str,
    prompt_request_id: &str,
) -> Result<()> {
    if let Some(request_id) = prompt_request_id.strip_prefix(REQUEST_ID_PREFIX) {
        connection.execute(
            "UPDATE bot_key_messages SET taken=1 WHERE bot_id=?1 AND request_id=?2",
            [bot_id, request_id],
        )?;
    }
    Ok(())
}

pub(crate) fn runner_request_id(request_id: &str) -> String {
    format!("{REQUEST_ID_PREFIX}{request_id}")
}

impl WorkspaceStore {
    fn bot_key_change<T>(&mut self, change: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        self.change(|connection, _| change(connection))
    }

    /// Before a bot is ready for the first time, its create delivers what was
    /// sent to it, in order (ADM-386). `false`: it isn't being made.
    fn keep_for_a_bot_being_made(
        &mut self,
        bot_id: &str,
        request_id: &str,
        text: &str,
    ) -> Result<bool> {
        self.bot_key_change(|connection| {
            let bot = crate::workspace_power::load(connection, bot_id)?;
            let Some(operation_id) = bot
                .creation_operation_id
                .as_deref()
                .filter(|_| bot.phase == "provisioning")
            else {
                return Ok(false);
            };
            crate::workspace_power::keep_prompt(
                connection,
                bot_id,
                operation_id,
                &crate::bot_maker::owner_prompt(&bot, request_id, text),
            )?;
            Ok(true)
        })
    }

    /// `false`: the bot has a key already.
    fn keep_bot_key(&mut self, bot_id: &str, key: &TokenDigest) -> Result<bool> {
        self.bot_key_change(|transaction| {
            Ok(transaction.execute(
                "INSERT INTO bot_keys(bot_id,key_hash,created_at) VALUES(?1,?2,?3) ON CONFLICT(bot_id) DO NOTHING",
                params![bot_id, key.hex(), now() as i64],
            )? == 1)
        })
    }

    fn drop_bot_key(&mut self, bot_id: &str) -> Result<bool> {
        self.bot_key_change(|transaction| {
            Ok(transaction.execute("DELETE FROM bot_keys WHERE bot_id=?1", [bot_id])? == 1)
        })
    }

    fn bot_of_key(&self, key: &TokenDigest) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT bot_id FROM bot_keys WHERE key_hash=?1",
                [key.hex()],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// Notes a message before it is delivered. `true`: the bot has it already.
    fn note_owner_message(
        &mut self,
        bot_id: &str,
        request_id: &str,
        text: &TokenDigest,
    ) -> Result<bool> {
        let (noted, taken) = self.bot_key_change(|transaction| {
            transaction.execute(
                "INSERT INTO bot_key_messages(bot_id,request_id,text_hash,sent_at) VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING",
                params![bot_id, request_id, text.hex(), now() as i64],
            )?;
            Ok(transaction.query_row(
                "SELECT text_hash,taken FROM bot_key_messages WHERE bot_id=?1 AND request_id=?2",
                [bot_id, request_id],
                |row| Ok((row.get::<_, String>(0)?, row.get(1)?)),
            )?)
        })?;
        if noted != text.hex() {
            return Err(Refusal::new(409, "REQUEST_ID_REUSED")
                .because("not delivered: this requestId was sent with another text".into())
                .into());
        }
        Ok(taken)
    }

    fn owner_message_taken(&mut self, bot_id: &str, request_id: &str) -> Result<()> {
        self.bot_key_change(|transaction| {
            waiting_message_taken(transaction, bot_id, &runner_request_id(request_id))
        })
    }

    fn is_owner_message_taken(&self, bot_id: &str, request_id: &str) -> Result<Option<bool>> {
        Ok(self
            .connection
            .query_row(
                "SELECT taken FROM bot_key_messages WHERE bot_id=?1 AND request_id=?2",
                [bot_id, request_id],
                |row| row.get(0),
            )
            .optional()?)
    }
}
