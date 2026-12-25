//! A bot messages another bot (ADM-185), over the route and delivery that
//! agents' reports use (`manager_messages.rs`). What is a bot's own is here:
//! which bots there are, how a message reads, and how many a pair may send.
//!
//! The sender is the Pod that calls, never what the request says. Two bots
//! that answer each other would never sleep again, so a pair has
//! `BOT_MESSAGE_LIMIT` messages in 24 hours, both ways together. The sender of
//! the next one is told that it was not delivered, and nobody is woken.

use crate::{
    lifecycle::{PODS_NOT_LISTED, authorize_runtime_caller},
    lifecycle_http::{Answer, Call, Refusal},
    workspaces::{Workspace, WorkspaceStore, ensure_store_fence, now},
};
use anyhow::{Result, ensure};
use rusqlite::{TransactionBehavior, params};
use serde::Serialize;

pub const BOT_MESSAGE_TABLES: &str = "CREATE TABLE IF NOT EXISTS bot_messages(sender TEXT NOT NULL,receiver TEXT NOT NULL,request_id TEXT NOT NULL,sent_at INTEGER NOT NULL,PRIMARY KEY(sender,receiver,request_id));";
const BOT_MESSAGE_LIMIT: i64 = 20;
const BOT_MESSAGE_LIMIT_SECONDS: u64 = 24 * 60 * 60;
const MAX_BOT_MESSAGE_CHARACTERS: usize = 20_000;

fn is_live_bot(workspace: &Workspace) -> bool {
    workspace.role == "bot" && workspace.phase != "deleting" && workspace.phase != "deleted"
}

/// The bot that `sender` names, by name or ID.
pub(crate) fn receiver(
    store: &WorkspaceStore,
    sender: &Workspace,
    target: &str,
) -> Result<Workspace> {
    let bot = store
        .list(true)?
        .into_iter()
        .find(|bot| is_live_bot(bot) && (bot.id == target || bot.name == target))
        .ok_or_else(|| {
            Refusal::new(404, "BOT_NOT_FOUND").because(format!(
                "there is no bot {target}; listBots shows the bots you can message"
            ))
        })?;
    ensure!(
        bot.id != sender.id,
        "runtime caller is not authorized for workspace {target}: a bot can't message itself"
    );
    Ok(bot)
}

/// What the receiver reads. Every line of the text is quoted, so none can pass
/// for a marker like the one in front.
pub(crate) fn as_the_receiver_reads_it(sender: &Workspace, text: &str) -> Result<String> {
    ensure!(
        text.chars().count() <= MAX_BOT_MESSAGE_CHARACTERS,
        "a message to a bot takes at most {MAX_BOT_MESSAGE_CHARACTERS} characters"
    );
    let mut message = format!(
        "[bot {} {}] From another bot, not from the user:",
        sender.name, sender.id
    );
    // Everything that Unicode calls a line break.
    for line in text.replace("\r\n", "\n").split([
        '\n', '\r', '\u{b}', '\u{c}', '\u{85}', '\u{2028}', '\u{2029}',
    ]) {
        message.push_str("\n> ");
        message.push_str(line);
    }
    Ok(message)
}

impl WorkspaceStore {
    /// Counts a message before it is delivered. A repeated request ID is the
    /// same message.
    pub(crate) fn count_bot_message(
        &mut self,
        sender: &Workspace,
        receiver: &Workspace,
        request_id: &str,
    ) -> Result<()> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_store_fence(&transaction, self.fencing_token)?;
        transaction.execute(
            "DELETE FROM bot_messages WHERE sent_at<=?1",
            [now().saturating_sub(BOT_MESSAGE_LIMIT_SECONDS) as i64],
        )?;
        transaction.execute(
            "INSERT INTO bot_messages(sender,receiver,request_id,sent_at) VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING",
            params![sender.id, receiver.id, request_id, now() as i64],
        )?;
        let sent: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM bot_messages WHERE (sender=?1 AND receiver=?2) OR (sender=?2 AND receiver=?1)",
            [&sender.id, &receiver.id],
            |row| row.get(0),
        )?;
        if sent > BOT_MESSAGE_LIMIT {
            let message = format!(
                "not delivered: {} and {} have sent each other {BOT_MESSAGE_LIMIT} messages in 24 hours, the most that two bots may. Tell the user if this can't wait",
                sender.name, receiver.name
            );
            eprintln!("adm lifecycle: message {request_id} {message}");
            return Err(Refusal::new(429, "BOT_MESSAGE_LIMIT")
                .because(message)
                .into());
        }
        transaction.commit()?;
        Ok(())
    }

    /// The message never reached its receiver.
    pub(crate) fn uncount_bot_message(
        &mut self,
        sender: &Workspace,
        receiver: &Workspace,
        request_id: &str,
    ) -> Result<()> {
        self.connection.execute(
            "DELETE FROM bot_messages WHERE sender=?1 AND receiver=?2 AND request_id=?3",
            [&sender.id, &receiver.id, request_id],
        )?;
        Ok(())
    }
}

/// All that one bot sees of another.
#[derive(Serialize)]
pub(crate) struct BotEntry {
    id: String,
    name: String,
    harness: String,
    status: String,
    /// Only that Kubernetes didn't list the Pods (ADM-317), in ADM's own words:
    /// Kubernetes' can name cluster addresses, and a bot's own error stays its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn pods_not_listed(bot: &Workspace) -> bool {
    bot.phase == "ready"
        && bot
            .runtime_status
            .as_ref()
            .and_then(|status| status["error"].as_str())
            .is_some_and(|error| error.starts_with(PODS_NOT_LISTED))
}

/// `GET /v1/runtime/bots`, from a bot Pod: the other bots.
pub(crate) fn list_bots(call: &Call) -> Answer<Vec<BotEntry>> {
    call.cli().check_lifecycle_fence()?;
    let store = call.cli().store()?;
    let caller = authorize_runtime_caller(call.cli(), &store, call.authorization())?;
    ensure!(
        caller.role == "bot",
        "runtime caller is not authorized for workspace {}: only bots see other bots",
        caller.id
    );
    let mut bots = store.list(true)?;
    bots.retain(|bot| is_live_bot(bot) && bot.id != caller.id);
    crate::lifecycle::enrich_runtime_status(call.cli(), &mut bots)?;
    let bots = bots
        .into_iter()
        .map(|bot| BotEntry {
            error: pods_not_listed(&bot).then(|| {
                format!("{PODS_NOT_LISTED}, so this bot was not asked for its status and may be working. Listing the bots again is safe.")
            }),
            status: bot
                .runtime_status
                .as_ref()
                .filter(|_| bot.phase == "ready")
                .and_then(|status| status["activity"]["status"].as_str())
                .unwrap_or(&bot.phase)
                .to_owned(),
            harness: bot.harness.unwrap_or_else(|| "pi".into()),
            id: bot.id,
            name: bot.name,
        })
        .collect();
    Ok((200, bots))
}
