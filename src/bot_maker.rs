//! A key with which one service makes, lists and deletes bots (ADM-386), such as
//! a website on which the owner makes bots for himself. Each is a bot without
//! control (ADM-378) with a key of its own (ADM-379) and one MCP connector of
//! its own, whose fixed token the service made. It opens four calls and nothing
//! else; `lifecycle_http.rs` refuses it on every other route.
//!
//! What the service doesn't choose, ADM does: role, control, image, size,
//! connectors. The body's fields are all it can say, and an unknown one is
//! refused. It sees only bots that it made: every other ID gets one answer.
//!
//! Of the key only its SHA-256 is stored. The connectors' tokens are in a table
//! of their own, `bot_connectors`, and never in a workspace's record or a
//! stored request, which `adm list`, `adm inspect` and the operations show. A
//! token leaves only to its own bot's Pod (`provider_auth_routes.rs`) and is
//! erased when the bot's deletion is admitted, whoever asked for that.
//!
//! Never log or answer a key, a token, a prompt or a connector's address.

use crate::{
    Cli,
    bot_keys::{BOT_KEY_PREFIX, as_the_bot_reads_it, is_request_id, new_key, runner_request_id},
    claude_agents::CLAUDE_HARNESS,
    lifecycle::{OperationRequest, enrich_runtime_status, request_from_json},
    lifecycle_http::{Answer, Api, BadBody, Call, Refusal, maker_key, operator},
    models::{CLAUDE_ALIASES, CLAUDE_MODEL_PROVIDER},
    token_digest::TokenDigest,
    workspace_power::{self, WaitingPrompt, needs_start},
    workspaces::{
        Workspace, WorkspaceStore, insert_operation, lifecycle_receipt, now, reaccept_operation,
        validate_name,
    },
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use clap::Subcommand;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc};

/// `made_bots` keeps a deleted bot's row, so that its request never makes
/// another one.
pub const BOT_MAKER_TABLES: &str = "CREATE TABLE IF NOT EXISTS bot_makers(name TEXT PRIMARY KEY,key_hash TEXT UNIQUE,connector_url TEXT NOT NULL,max_bots INTEGER NOT NULL,created_at INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS made_bots(seq INTEGER PRIMARY KEY AUTOINCREMENT,maker TEXT NOT NULL,request_id TEXT NOT NULL,request_hash TEXT NOT NULL,bot_id TEXT NOT NULL UNIQUE,operation_id TEXT NOT NULL,UNIQUE(maker,request_id)); CREATE TABLE IF NOT EXISTS bot_connectors(bot_id TEXT PRIMARY KEY,token TEXT NOT NULL);";

pub(crate) const MAKER_KEY_PREFIX: &str = "admmaker_";
const MOST_BOTS: u32 = 100;
const MAX_PROMPT_CHARACTERS: usize = 20_000;
const MAX_CHOICE_LENGTH: usize = 200;
/// Claude's MCP servers that are ADM's own (`image/adm-claude-mcp`).
const TAKEN_CONNECTOR_NAMES: [&str; 3] = ["bot", "manager", "browser"];

/// A bot's one MCP connector, which no other workspace has. Its token isn't here.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OwnConnector {
    pub name: String,
    pub url: String,
}

#[derive(Subcommand, Debug)]
pub enum BotMakerKeyAction {
    /// Make a key and print it, once. Whoever has it can make bots without control, each with one MCP connector under your address, and list and delete those; nothing else.
    Create {
        /// The service's name; its bots' connector has it too.
        name: String,
        /// Where the bots' connectors are: https, and ending in /. The service adds one part for each bot.
        #[arg(long, value_name = "URL")]
        connector_url: String,
        /// The most bots it may have at once.
        #[arg(long, value_name = "N", default_value_t = 10)]
        max_bots: u32,
    },
    /// List the keys, revoked ones too, with how many bots each has. Never a key itself.
    List,
    /// Take a key back. It stops working at once; its bots keep running.
    Revoke { name: String },
}

pub fn run(cli: &Cli, action: &BotMakerKeyAction) -> Result<()> {
    const PATH: &str = "/v1/bot-maker-keys";
    match action {
        BotMakerKeyAction::Create {
            name,
            connector_url,
            max_bots,
        } => {
            let wanted = json!({"name":name,"connectorUrl":connector_url,"maxBots":max_bots});
            let made = cli.request_lifecycle("POST", PATH, Some(&wanted))?;
            // Alone on stdout, so that a script can store it without showing it.
            println!("{}", made["key"].as_str().context("no key in the answer")?);
            eprintln!(
                "This key makes, lists and deletes bots without control, {max_bots} at most, each with one MCP connector under {connector_url}, and nothing else. ADM can't show it again; adm bot-maker-key revoke {name} takes it back."
            );
            if let Some(bots @ 1..) = made["takesOver"].as_u64() {
                eprintln!("It takes over the {bots} bots of the revoked key {name}.");
            }
        }
        BotMakerKeyAction::List => {
            let keys = cli.request_lifecycle("GET", PATH, None)?;
            let keys = keys.as_array().context("no list in the answer")?;
            if keys.is_empty() {
                println!("No bot maker keys; adm bot-maker-key create NAME --connector-url URL");
            }
            for key in keys {
                println!(
                    "{}: {}, {} of {} bots, made {}, {}",
                    key["name"].as_str().unwrap_or("?"),
                    key["connectorUrl"].as_str().unwrap_or("?"),
                    key["bots"],
                    key["maxBots"],
                    crate::external_mcp::utc(key["createdAt"].as_u64().unwrap_or(0)),
                    if key["active"] == true {
                        "active"
                    } else {
                        "revoked"
                    }
                );
            }
        }
        BotMakerKeyAction::Revoke { name } => {
            crate::connectors::validate_connector_name(name)?;
            let revoked = cli.request_lifecycle("DELETE", &format!("{PATH}/{name}"), None)?;
            let bots = revoked["bots"]
                .as_array()
                .context("no bots in the answer")?;
            println!("Revoked the key {name}.");
            if !bots.is_empty() {
                println!(
                    "Its {} bot{} and their connectors keep running.",
                    bots.len(),
                    if bots.len() == 1 { "" } else { "s" }
                );
            }
            let own_keys: Vec<_> = bots
                .iter()
                .filter(|bot| bot["ownKey"] == true)
                .filter_map(|bot| bot["name"].as_str())
                .collect();
            if !own_keys.is_empty() {
                println!(
                    "The service can still send these messages and read their answers. If it was broken into, also run:"
                );
                for bot in own_keys {
                    println!("  adm bot-key revoke {bot}");
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    let (get, post, delete) = (Method::GET, Method::POST, Method::DELETE);
    Router::new()
        .route(
            "/v1/bot-maker-keys",
            operator(&get, keys).merge(operator(&post, create_key)),
        )
        .route("/v1/bot-maker-keys/{id}", operator(&delete, revoke_key))
        .route("/v1/bot-maker/choices", maker_key(&get, choices))
        .route(
            "/v1/bot-maker/bots",
            maker_key(&get, bots).merge(maker_key(&post, make)),
        )
        .route("/v1/bot-maker/bots/{id}", maker_key(&delete, delete_bot))
}

// --- The owner's side -------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewKey {
    name: String,
    connector_url: String,
    max_bots: u32,
}

/// The one way to write the address that a key allows, so that a bot's can be
/// compared as text.
fn check_connector_prefix(address: &str) -> Result<()> {
    let url = reqwest::Url::parse(address).context("the connector URL is not a URL")?;
    ensure!(url.scheme() == "https", "the connector URL must use https");
    ensure!(
        url.username().is_empty() && url.password().is_none(),
        "the connector URL must name no user"
    );
    ensure!(url.port().is_none(), "the connector URL must name no port");
    ensure!(
        url.query().is_none() && url.fragment().is_none(),
        "the connector URL must have no query or fragment"
    );
    ensure!(
        address.ends_with('/'),
        "the connector URL must end in /, because each bot's address is one part more"
    );
    ensure!(
        url.as_str() == address,
        "write the connector URL as {url}, the form that programs send"
    );
    Ok(())
}

fn create_key(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let NewKey {
        name,
        connector_url,
        max_bots,
    } = call.body()?;
    crate::connectors::validate_connector_name(&name).map_err(BadBody::from)?;
    check_connector_prefix(&connector_url).map_err(BadBody::from)?;
    if TAKEN_CONNECTOR_NAMES.contains(&name.as_str()) {
        return Err(BadBody::from(anyhow::anyhow!(
            "{name} is the name of an MCP server of ADM's own in a bot; take another one"
        ))
        .into());
    }
    if !(1..=MOST_BOTS).contains(&max_bots) {
        return Err(BadBody::from(anyhow::anyhow!("--max-bots must be 1 to {MOST_BOTS}")).into());
    }
    let key = new_key(MAKER_KEY_PREFIX)?;
    let hash = TokenDigest::of(&key).hex();
    let takes_over = cli.store()?.change(|connection, _| {
        let earlier: Option<(bool, String)> = connection
            .query_row(
                "SELECT key_hash IS NOT NULL,connector_url FROM bot_makers WHERE name=?1",
                [&name],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match earlier {
            Some((true, _)) => {
                return Err(Refusal::new(409, "BOT_MAKER_KEY_EXISTS")
                    .because(format!(
                        "{name} has a key already, which can't be shown again. adm bot-maker-key revoke {name} takes it back; then make a new one for the same bots"
                    ))
                    .into());
            }
            Some((false, url)) if url != connector_url => {
                return Err(Refusal::new(409, "BOT_MAKER_URL_FIXED")
                    .because(format!(
                        "a new key of {name} is for the same bots, so it needs the same --connector-url: {url}"
                    ))
                    .into());
            }
            _ => {}
        }
        connection.execute(
            "INSERT INTO bot_makers(name,key_hash,connector_url,max_bots,created_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(name) DO UPDATE SET key_hash=excluded.key_hash,max_bots=excluded.max_bots,created_at=excluded.created_at",
            params![name, hash, connector_url, max_bots, now() as i64],
        )?;
        count_bots(connection, &name)
    })?;
    eprintln!("adm lifecycle: made the bot maker key {name}");
    Ok((201, json!({"key":key,"takesOver":takes_over})))
}

fn keys(call: &Call) -> Answer<Vec<Value>> {
    let store = call.cli().store()?;
    let mut statement = store.connection.prepare(
        "SELECT name,connector_url,max_bots,created_at,key_hash IS NOT NULL FROM bot_makers ORDER BY name",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            json!({
                "name":row.get::<_, String>(0)?,
                "connectorUrl":row.get::<_, String>(1)?,
                "maxBots":row.get::<_, i64>(2)?,
                "createdAt":row.get::<_, i64>(3)?,
                "active":row.get::<_, bool>(4)?,
            }),
        ))
    })?;
    let mut keys = Vec::new();
    for row in rows {
        let (name, mut key) = row?;
        key["bots"] = count_bots(&store.connection, &name)?.into();
        keys.push(key);
    }
    Ok((200, keys))
}

fn revoke_key(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let name = call.id();
    let bots = cli.store()?.change(|connection, _| {
        let revoked = connection.execute(
            "UPDATE bot_makers SET key_hash=NULL WHERE name=?1 AND key_hash IS NOT NULL",
            [name],
        )?;
        if revoked == 0 {
            return Err(Refusal::new(404, "BOT_MAKER_KEY_NOT_FOUND")
                .because("there is no key with this name that still works".into())
                .into());
        }
        made_by(connection, name)?
            .into_iter()
            .map(|made| {
                let own_key: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM bot_keys WHERE bot_id=?1)",
                    [&made.bot.id],
                    |row| row.get(0),
                )?;
                Ok(json!({"id":made.bot.id,"name":made.bot.name,"ownKey":own_key}))
            })
            .collect::<Result<Vec<_>>>()
    })?;
    eprintln!("adm lifecycle: revoked the bot maker key {name}");
    Ok((200, json!({"revoked":true,"bots":bots})))
}

// --- The key's side ---------------------------------------------------------------

struct Maker {
    name: String,
    connector_url: String,
    max_bots: i64,
}

/// Whose key the caller has, now: looked up for each call, and again in the
/// transaction that saves a bot.
fn maker_of(call: &Call, connection: &Connection) -> Result<Maker> {
    let digest = call
        .authorization()
        .strip_prefix("Bearer ")
        .map(|key| TokenDigest::of(key).hex());
    connection
        .query_row(
            "SELECT name,connector_url,max_bots FROM bot_makers WHERE key_hash=?1",
            [digest],
            |row| {
                Ok(Maker {
                    name: row.get(0)?,
                    connector_url: row.get(1)?,
                    max_bots: row.get(2)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| {
            Refusal::new(401, "UNAUTHORIZED")
                .because("valid lifecycle bearer token required".into())
                .into()
        })
}

/// The models that each harness can run now, by its working logins.
fn choices(call: &Call) -> Answer<Value> {
    call.cli().check_lifecycle_fence()?;
    maker_of(call, &call.cli().store()?.connection)?;
    let harness = |id: &str, models: Vec<String>| {
        let models: Vec<_> = models.iter().map(|model| json!({"id":model})).collect();
        (!models.is_empty()).then(|| json!({"id":id,"models":models}))
    };
    let logins = logins()?;
    let harnesses: Vec<_> = [
        harness(CLAUDE_HARNESS, claude_models(&logins)),
        harness("pi", pi_models(&logins)?),
    ]
    .into_iter()
    .flatten()
    .collect();
    Ok((200, json!({ "harnesses": harnesses })))
}

/// The providers whose login works.
fn logins() -> Result<Vec<String>> {
    let (status, providers) = crate::provider_auth_routes::proxy_provider_auth(
        &Method::GET,
        "/v1/provider-auth/providers",
        b"",
    )?;
    let providers = providers
        .as_array()
        .filter(|_| status == 200)
        .ok_or_else(|| logins_unknown(status))?;
    Ok(providers
        .iter()
        .filter(|login| login["status"] == "authenticated")
        .filter_map(|login| login["provider"].as_str().map(str::to_owned))
        .collect())
}

fn logins_unknown(status: u16) -> Refusal {
    eprintln!("adm lifecycle: provider-auth told no logins or models: HTTP {status}");
    Refusal::new(503, "CHOICES_UNAVAILABLE")
        .because("the model logins can't be read now; try again".into())
}

fn claude_models(logins: &[String]) -> Vec<String> {
    if logins.iter().any(|login| login == CLAUDE_MODEL_PROVIDER) {
        CLAUDE_ALIASES.map(str::to_owned).into()
    } else {
        Vec::new()
    }
}

fn pi_models(logins: &[String]) -> Result<Vec<String>> {
    let (status, catalog) = crate::provider_auth_routes::proxy_provider_auth(
        &Method::POST,
        "/v1/provider-auth/catalog",
        b"{}",
    )?;
    if status != 200 {
        return Err(logins_unknown(status).into());
    }
    Ok(logins
        .iter()
        .filter(|login| {
            *login != CLAUDE_MODEL_PROVIDER && *login != crate::claude_agents::AGY_HARNESS
        })
        .flat_map(|provider| {
            catalog[provider]["models"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(move |model| format!("{provider}/{model}"))
        })
        .filter(|model| model.len() <= MAX_CHOICE_LENGTH)
        .collect())
}

/// The model as a workspace's record has it, if it is among the choices now.
fn chosen_model(harness: &str, model: &str) -> Result<Value> {
    let logins = logins()?;
    let models = match harness {
        CLAUDE_HARNESS => claude_models(&logins),
        "pi" => pi_models(&logins)?,
        _ => Vec::new(),
    };
    if !models.iter().any(|choice| choice == model) {
        return Err(Refusal::new(409, "CHOICE_UNAVAILABLE")
            .because("this harness and model aren't in the choices now".into())
            .into());
    }
    Ok(match model.split_once('/') {
        Some((provider, id)) => json!({"provider":provider,"id":id}),
        None => json!({"provider":CLAUDE_MODEL_PROVIDER,"id":model}),
    })
}

/// All that a service can say about a new bot. Serialized, in this order, it
/// is what a repeat is compared by.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewBot {
    request_id: String,
    name: String,
    harness: String,
    model: String,
    timezone: String,
    prompt: String,
    bot_key: String,
    connector: NewConnector,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct NewConnector {
    url: String,
    token: String,
}

fn invalid(what: String) -> anyhow::Error {
    BadBody::from(anyhow::anyhow!(what)).into()
}

impl NewBot {
    fn read(call: &Call) -> Result<Self> {
        let not_an_object = || {
            invalid("the body must be a JSON object with the strings requestId, name, harness, model, timezone, prompt and botKey, and connector, an object with the strings url and token; nothing else".into())
        };
        // serde's own words can quote a secret, and it would also take an
        // array for the connector's fields.
        let body: Value = call.body().map_err(|_| not_an_object())?;
        if !body["connector"].is_object() {
            return Err(not_an_object());
        }
        let bot: Self = serde_json::from_value(body).map_err(|_| not_an_object())?;
        if !is_request_id(&bot.request_id) {
            return Err(invalid(
                "requestId must be 1 to 64 characters out of A-Z a-z 0-9 . _ -".into(),
            ));
        }
        Ok(bot)
    }

    fn hash(&self) -> Result<String> {
        Ok(TokenDigest::of(&serde_json::to_string(self)?).hex())
    }

    /// Every rule that needs nothing but the request and the key.
    fn check(&self, maker: &Maker) -> Result<()> {
        let hyphen_at_an_end = self.name.starts_with('-') || self.name.ends_with('-');
        if !(1..=48).contains(&self.name.len())
            || hyphen_at_an_end
            || !self
                .name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(invalid(
                "name must be 1 to 48 characters out of a-z 0-9 -, and not start or end with -"
                    .into(),
            ));
        }
        if self.prompt.trim().is_empty() || self.prompt.chars().count() > MAX_PROMPT_CHARACTERS {
            return Err(invalid(format!(
                "prompt must be 1 to {MAX_PROMPT_CHARACTERS} characters, and not only white space"
            )));
        }
        let is_bot_key = self
            .bot_key
            .strip_prefix(BOT_KEY_PREFIX)
            .is_some_and(|hex| {
                hex.len() == 64
                    && hex
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            });
        if !is_bot_key {
            return Err(invalid(
                "botKey must be a bot key's prefix and 64 lowercase hex characters".into(),
            ));
        }
        let token = &self.connector.token;
        if !(32..=512).contains(&token.len())
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~+/=".contains(&b))
        {
            return Err(invalid(
                "connector.token must be 32 to 512 characters out of A-Z a-z 0-9 - . _ ~ + / ="
                    .into(),
            ));
        }
        crate::setup::validate_timezone(&self.timezone).map_err(|_| {
            Refusal::new(400, "UNKNOWN_TIMEZONE")
                .because("ADM knows no such timezone: give a name such as America/Toronto".into())
        })?;
        let allowed = self
            .connector
            .url
            .strip_prefix(&maker.connector_url)
            .is_some_and(|part| {
                (1..=128).contains(&part.len())
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            });
        if !allowed {
            return Err(Refusal::new(400, "CONNECTOR_NOT_ALLOWED")
                .because("connector.url must be the address that this key allows, and one part of 1 to 128 characters out of A-Z a-z 0-9 _ -".into())
                .into());
        }
        // What is left of ADM's own rules: the name of one of its commands.
        validate_name(&self.name).map_err(|_| name_taken())?;
        Ok(())
    }

    /// What is asked of ADM: the request's few values, and ADM's for all else.
    fn operation(&self, store: &WorkspaceStore, maker: &Maker, model: Value) -> Result<Operation> {
        let (cpu, memory) = crate::workspaces::default_size("bot");
        let images = crate::client_release::release_bot_images()?;
        let mut request = json!({
            "operationId":uuid::Uuid::new_v4().to_string(),
            "kind":"create",
            "spec":{
                "name":self.name,"role":"bot","no_control":true,"browser":true,
                "image":images.bot,"workspace_image":images.workspace,"repositories_image":images.repositories,
                "storage_class":"adm-replicated","storage_size":"8Gi","cpu":cpu,"memory":memory,
                "agent_enabled":true,"repositories":false,
                "harness":self.harness,"model":model,"timezone":self.timezone,
            },
        });
        crate::models::admit_create_effort(store, &mut request)?;
        let mut request = request_from_json(&request)?;
        let OperationRequest::Create { operation_id, spec } = &mut request else {
            anyhow::bail!("a bot's create is a create");
        };
        crate::client_release::apply_browser_image(spec)?;
        // None of the installation's.
        spec.admitted_connectors = Some(Vec::new());
        spec.own_connector = Some(OwnConnector {
            name: maker.name.clone(),
            url: self.connector.url.clone(),
        });
        let workspace = spec.clone().allocate(operation_id)?;
        Ok(Operation { request, workspace })
    }
}

struct Operation {
    request: OperationRequest,
    workspace: Workspace,
}

fn name_taken() -> Refusal {
    Refusal::new(409, "NAME_TAKEN").because("this name is in use or reserved; take another".into())
}

/// What an earlier create with this request ID made.
struct Repeat {
    bot_id: String,
    /// A create that failed and now runs again.
    again: Option<String>,
}

fn repeat(
    connection: &Connection,
    fence: i64,
    maker: &Maker,
    bot: &NewBot,
) -> Result<Option<Repeat>> {
    let Some((hash, bot_id, operation_id)) = connection
        .query_row(
            "SELECT request_hash,bot_id,operation_id FROM made_bots WHERE maker=?1 AND request_id=?2",
            [&maker.name, &bot.request_id],
            |row| {
 Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
},
        )
        .optional()?
    else {
        return Ok(None);
    };
    if hash != bot.hash()? {
        return Err(Refusal::new(409, "REQUEST_ID_REUSED")
            .because("this requestId was sent with another body".into())
            .into());
    }
    let made = workspace_power::load(connection, &bot_id)?;
    if matches!(made.phase.as_str(), "deleting" | "deleted") {
        return Err(Refusal::new(410, "BOT_DELETED")
            .because("the bot that this requestId made is deleted".into())
            .into());
    }
    let failed = matches!(made.phase.as_str(), "failed" | "provisioning")
        && lifecycle_receipt(connection, &operation_id)?.status == "failed";
    if failed {
        reaccept_operation(connection, fence, &operation_id, &bot_id)?;
    }
    Ok(Some(Repeat {
        bot_id,
        again: failed.then_some(operation_id),
    }))
}

/// `POST /v1/bot-maker/bots`
fn make(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let mut store = cli.store()?;
    let maker = maker_of(call, &store.connection)?;
    let bot = NewBot::read(call)?;
    let accepted = |id: &str| {
        Ok((
            202,
            json!({"id":id,"name":bot.name,"requestId":bot.request_id}),
        ))
    };
    let answer_repeat = |repeat: Repeat| {
        if let Some(operation_id) = &repeat.again {
            eprintln!(
                "adm lifecycle: bot maker {} has bot {} ({}) made again",
                maker.name, bot.name, repeat.bot_id
            );
            call.wake(operation_id);
        }
        accepted(&repeat.bot_id)
    };
    // Before every other check: whatever has changed since, and its own bot
    // counting against the limit, a repeat is that bot.
    if let Some(earlier) =
        store.change(|connection, fence| repeat(connection, fence, &maker, &bot))?
    {
        return answer_repeat(earlier);
    }
    bot.check(&maker)?;
    let model = chosen_model(&bot.harness, &bot.model)?;
    let Operation { request, workspace } = bot.operation(&store, &maker, model)?;
    let earlier = store.change(|connection, fence| {
        // Again, now that nothing else can come between: the key may have been
        // taken back since, and the same request may have come twice.
        let maker = maker_of(call, connection)?;
        if let Some(earlier) = repeat(connection, fence, &maker, &bot)? {
            return Ok(Some(earlier));
        }
        if count_bots(connection, &maker.name)? >= maker.max_bots {
            return Err(Refusal::new(409, "BOT_LIMIT")
                .because(format!(
                    "this key has all of its {} bots; delete one first",
                    maker.max_bots
                ))
                .into());
        }
        let exists = |query: &str, value: &str| -> Result<bool> {
            Ok(connection.query_row(query, [value], |row| row.get(0))?)
        };
        if exists(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE name=?1 AND phase!='deleted')",
            &workspace.name,
        )? {
            return Err(name_taken().into());
        }
        let key_hash = TokenDigest::of(&bot.bot_key).hex();
        if exists(
            "SELECT EXISTS(SELECT 1 FROM bot_keys WHERE key_hash=?1)",
            &key_hash,
        )? {
            return Err(Refusal::new(409, "BOT_KEY_IN_USE")
                .because("another bot has this botKey; make a new one".into())
                .into());
        }
        save(
            connection, fence, &maker, &bot, &key_hash, &request, &workspace,
        )?;
        Ok(None)
    })?;
    if let Some(earlier) = earlier {
        return answer_repeat(earlier);
    }
    eprintln!(
        "adm lifecycle: bot maker {} made bot {} ({}), operation {}",
        maker.name,
        workspace.name,
        workspace.id,
        request.operation_id()
    );
    call.wake(request.operation_id());
    accepted(&workspace.id)
}

/// The bot, its key, its connector's token and its first message: all or none.
fn save(
    connection: &Connection,
    fence: i64,
    maker: &Maker,
    bot: &NewBot,
    key_hash: &str,
    request: &OperationRequest,
    workspace: &Workspace,
) -> Result<()> {
    let id = &workspace.id;
    let made_at = now() as i64;
    connection.execute(
        "INSERT INTO workspaces(id,name,phase,spec,fencing_token) VALUES(?1,?2,?3,?4,?5)",
        params![
            id,
            workspace.name,
            workspace.phase,
            serde_json::to_string(workspace)?,
            fence
        ],
    )?;
    insert_operation(connection, fence, request, id)?;
    connection.execute(
        "INSERT INTO bot_keys(bot_id,key_hash,created_at) VALUES(?1,?2,?3)",
        params![id, key_hash, made_at],
    )?;
    connection.execute(
        "INSERT INTO bot_connectors(bot_id,token) VALUES(?1,?2)",
        [id, &bot.connector.token],
    )?;
    connection.execute(
        "INSERT INTO bot_key_messages(bot_id,request_id,text_hash,sent_at) VALUES(?1,?2,?3,?4)",
        params![
            id,
            bot.request_id,
            TokenDigest::of(&bot.prompt).hex(),
            made_at
        ],
    )?;
    workspace_power::keep_prompt(
        connection,
        id,
        request.operation_id(),
        &owner_prompt(workspace, &bot.request_id, &bot.prompt),
    )?;
    connection.execute(
        "INSERT INTO made_bots(maker,request_id,request_hash,bot_id,operation_id) VALUES(?1,?2,?3,?4,?5)",
        params![
            maker.name,
            bot.request_id,
            bot.hash()?,
            id,
            request.operation_id()
        ],
    )?;
    Ok(())
}

/// An owner's message to a bot that is being made; its chat is new.
pub(crate) fn owner_prompt(bot: &Workspace, request_id: &str, text: &str) -> WaitingPrompt {
    WaitingPrompt {
        message: as_the_bot_reads_it(request_id, text),
        request_id: runner_request_id(request_id),
        when_busy: Some("followUp".into()),
        conversation: (bot.harness.as_deref() == Some(CLAUDE_HARNESS)).then(|| "continue".into()),
    }
}

struct MadeBot {
    request_id: String,
    bot: Workspace,
    /// Making it failed, and nothing tries again by itself.
    failed: bool,
}

/// The bots of this key that aren't gone, oldest first.
fn made_by(connection: &Connection, maker: &str) -> Result<Vec<MadeBot>> {
    let mut statement = connection.prepare(
        "SELECT made.request_id,bot.spec,making.status='failed' FROM made_bots AS made JOIN workspaces AS bot ON bot.id=made.bot_id JOIN lifecycle_operations AS making ON making.operation_id=made.operation_id WHERE made.maker=?1 AND bot.phase!='deleted' ORDER BY made.seq",
    )?;
    let rows = statement.query_map([maker], |row| {
        Ok((row.get(0)?, row.get::<_, String>(1)?, row.get(2)?))
    })?;
    rows.map(|row| {
        let (request_id, bot, failed) = row?;
        Ok(MadeBot {
            request_id,
            bot: serde_json::from_str(&bot)?,
            failed,
        })
    })
    .collect()
}

/// Every one of its bots that isn't gone, whatever state it is in.
fn count_bots(connection: &Connection, maker: &str) -> Result<i64> {
    Ok(connection.query_row(
        "SELECT COUNT(*) FROM made_bots AS made JOIN workspaces AS bot ON bot.id=made.bot_id WHERE made.maker=?1 AND bot.phase!='deleted'",
        [maker],
        |row| row.get(0),
    )?)
}

/// `GET /v1/bot-maker/bots`
fn bots(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let (maker, made) = {
        let store = cli.store()?;
        let maker = maker_of(call, &store.connection)?;
        let made = made_by(&store.connection, &maker.name)?;
        (maker, made)
    };
    let mut running: Vec<Workspace> = made.iter().map(|made| made.bot.clone()).collect();
    enrich_runtime_status(cli, &mut running)?;
    let running: BTreeMap<_, _> = running
        .into_iter()
        .map(|bot| (bot.id, bot.runtime_status))
        .collect();
    let bots: Vec<_> = made
        .iter()
        .map(
            |MadeBot {
                 request_id,
                 bot,
                 failed,
             }| {
                let is_claude = bot.harness.as_deref() == Some(CLAUDE_HARNESS);
                let part = |name: &str| {
                    let model = bot.model.as_ref()?;
                    model[name].as_str().map(str::to_owned)
                };
                let model = part("id").map(|id| match part("provider") {
                    Some(provider) if !is_claude => format!("{provider}/{id}"),
                    _ => id,
                });
                json!({
                    "id":bot.id,
                    "name":bot.name,
                    "requestId":request_id,
                    "harness":if is_claude { CLAUDE_HARNESS } else { "pi" },
                    "model":model,
                    "timezone":bot.timezone,
                    "status":status_of(bot, *failed, running[&bot.id].as_ref()),
                    "createdAt":bot.created_at,
                })
            },
        )
        .collect();
    Ok((200, json!({"limit":maker.max_bots,"bots":bots})))
}

fn status_of(bot: &Workspace, failed: bool, runtime: Option<&Value>) -> &'static str {
    match bot.phase.as_str() {
        "ready" => match runtime.and_then(|status| status["activity"]["status"].as_str()) {
            Some("idle") => "idle",
            Some("running") => "working",
            Some("waiting") => "waiting",
            Some("starting") => "starting",
            Some("needs_model" | "error") => "error",
            _ => "unreachable",
        },
        workspace_power::STOPPING => "stopping",
        workspace_power::STARTING => "starting",
        "deleting" => "deleting",
        _ if needs_start(bot) => "stopped",
        // Its create is recorded as failed a moment after it is.
        "failed" if failed => "failed",
        _ => "starting",
    }
}

/// `DELETE /v1/bot-maker/bots/ID`
fn delete_bot(call: &Call) -> Answer<Value> {
    let cli = call.cli();
    cli.check_lifecycle_fence()?;
    let id = call.id();
    let mut store = cli.store()?;
    // One that is under way goes on; one that got stuck runs again.
    let (phase, again) = store.change(|connection, fence| {
        let maker = maker_of(call, connection)?;
        let made: bool = connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM made_bots WHERE maker=?1 AND bot_id=?2)",
            [&maker.name, id],
            |row| row.get(0),
        )?;
        if !made {
            return Err(Refusal::new(404, "BOT_NOT_FOUND")
                .because("this key made no bot with this ID".into())
                .into());
        }
        let bot = workspace_power::load(connection, id)?;
        let stuck: Option<String> = connection
            .query_row(
                "SELECT operation_id FROM lifecycle_operations WHERE workspace_id=?1 AND kind='delete' AND status='failed' AND NOT EXISTS(SELECT 1 FROM lifecycle_operations WHERE workspace_id=?1 AND kind='delete' AND status IN ('accepted','running')) ORDER BY rowid DESC LIMIT 1",
                [id],
                |row| row.get(0),
            )
            .optional()?
            .filter(|_| bot.phase == "deleting");
        if let Some(operation_id) = &stuck {
            reaccept_operation(connection, fence, operation_id, id)?;
        }
        Ok((bot.phase, stuck))
    })?;
    if phase == "deleted" {
        return Ok((200, json!({"id":id,"status":"deleted"})));
    }
    let operation_id = if phase == "deleting" {
        again
    } else {
        let request = OperationRequest::Delete {
            operation_id: uuid::Uuid::new_v4().to_string(),
            workspace_id: id.to_owned(),
        };
        let receipt = crate::lifecycle::admit(&mut store, &request)?;
        workspace_power::end_superseded_drain(&store, id)?;
        eprintln!(
            "adm lifecycle: bot {id} is deleted with a bot maker key, operation {}",
            receipt.operation_id
        );
        Some(receipt.operation_id)
    };
    if let Some(operation_id) = operation_id {
        call.wake(&operation_id);
    }
    Ok((202, json!({"id":id,"status":"deleting"})))
}

// --- The bot's connector ----------------------------------------------------------

/// The token of the connector that only this bot has.
pub(crate) fn connector_token(store: &WorkspaceStore, bot_id: &str) -> Result<Option<String>> {
    Ok(store
        .connection
        .query_row(
            "SELECT token FROM bot_connectors WHERE bot_id=?1",
            [bot_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// Part of every admitted deletion. With `secure_delete` SQLite overwrites it.
pub(crate) fn erase_connector_token(connection: &Connection, bot_id: &str) -> Result<()> {
    connection.execute("DELETE FROM bot_connectors WHERE bot_id=?1", [bot_id])?;
    Ok(())
}
