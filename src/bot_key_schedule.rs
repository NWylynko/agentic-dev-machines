//! What a bot's key (`bot_keys.rs`) opens of that bot's schedule (ADM-387):
//! list its loops and its pending wakeup, and pause, resume, run, retime or
//! delete one. It can't make a loop or change a prompt.
//!
//! The schedule is on the bot's volume, so its runner does all of it
//! (packages/runner/src/owner-schedule.ts), also that a `requestId` never does
//! a change twice. A bot that isn't running is never started for it.
//!
//! What the runner says comes from the bot's own Pod. `Task` reads the fields
//! that go on; of a refusal only its code counts, and the words are ADM's.

use crate::{
    bot_keys::{bot_of, is_request_id, release_too_old},
    lifecycle_http::{Answer, Api, BadBody, Call, Refusal, bot_key},
    workspace_power::{NotAsked, STARTING, STOPPED, STOPPING},
    workspaces::Workspace,
};
use anyhow::{Context, Result, ensure};
use axum::{Router, http::Method};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

/// With the list of Pods under the 15 s that the service waits.
const RUNNER_ANSWERS_WITHIN: Duration = Duration::from_secs(10);
/// Shortest and longest time between two runs that the key can set.
const EVERY_SECONDS: std::ops::RangeInclusive<u64> = 300..=366 * 24 * 60 * 60;
/// The largest whole number that every JSON reader takes as it is.
const MAX_MILLISECONDS: i64 = (1 << 53) - 1;

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new()
        .route("/v1/bot-key/schedule", bot_key(&Method::GET, list))
        .route(
            "/v1/bot-key/schedule/{id}",
            bot_key(&Method::POST, change).merge(bot_key(&Method::DELETE, delete)),
        )
}

#[derive(Deserialize, Serialize)]
struct Schedule {
    timezone: String,
    tasks: Vec<Task>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Loop,
    Wakeup,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum State {
    Active,
    Paused,
}

/// Every field that goes on, and no other.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    id: String,
    kind: Kind,
    /// The only text of the bot's.
    prompt: String,
    daily: Option<String>,
    every_seconds: Option<u64>,
    new_chat: bool,
    state: State,
    last_run_failed: bool,
    next_at: Option<i64>,
    last_at: Option<i64>,
}

impl Task {
    fn check(&self) -> Result<()> {
        let times = [self.next_at, self.last_at];
        ensure!(is_request_id(&self.id), "a task's id has another shape");
        ensure!(
            match self.kind {
                Kind::Loop => self.daily.is_some() != self.every_seconds.is_some(),
                Kind::Wakeup => self.daily.is_none() && self.every_seconds.is_none(),
            },
            "a task doesn't say when it runs"
        );
        ensure!(
            self.daily.as_deref().is_none_or(is_time_of_day)
                && times
                    .iter()
                    .flatten()
                    .all(|at| at.unsigned_abs() <= MAX_MILLISECONDS.unsigned_abs()),
            "a task has a time of another shape"
        );
        ensure!(
            (self.state == State::Active) == self.next_at.is_some(),
            "a task's state and its next run don't agree"
        );
        Ok(())
    }
}

/// `00:00` to `23:59`.
fn is_time_of_day(time: &str) -> bool {
    let [h, hh, b':', m, mm] = time.as_bytes() else {
        return false;
    };
    [h, hh, m, mm].iter().all(|digit| digit.is_ascii_digit())
        && (*h < b'2' || *h == b'2' && *hh < b'4')
        && *m < b'6'
}

/// `GET /v1/bot-key/schedule`
fn list(call: &Call) -> Answer<Schedule> {
    let bot = running_bot(call)?;
    let answer = ask(call, &bot, &json!({})).map_err(|failed| match failed {
        Failed::Refused(refusal) => refusal,
        Failed::NotAsked | Failed::Declined | Failed::Unclear => unavailable(&bot),
    })?;
    let schedule = read_schedule(answer).map_err(|error| {
        eprintln!(
            "adm lifecycle: bot {} ({}) told its schedule wrongly: {error:#}",
            bot.name, bot.id
        );
        unavailable(&bot)
    })?;
    Ok((200, schedule))
}

fn read_schedule(answer: Value) -> Result<Schedule> {
    // Not serde's own words, which can quote the bot.
    let schedule: Schedule = serde_json::from_value(answer)
        .ok()
        .context("it has another shape")?;
    crate::setup::validate_timezone(&schedule.timezone)
        .ok()
        .context("its timezone is unknown")?;
    schedule.tasks.iter().try_for_each(Task::check)?;
    Ok(schedule)
}

/// An unknown field is refused: nothing asked for may be passed over, least of
/// all a `prompt`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    request_id: String,
    action: String,
    daily: Option<String>,
    every_seconds: Option<u64>,
}

/// `POST /v1/bot-key/schedule/TASK_ID`
fn change(call: &Call) -> Answer<Task> {
    let (bot, asked) = running_bot_after(call, || {
        let change: Change = call.body().map_err(|_| {
            bad_body("the body must be a JSON object with requestId, action and, for retime, daily or everySeconds, and nothing else")
        })?;
        if !is_request_id(&change.request_id) {
            return Err(bad_body(
                "requestId must be 1 to 64 characters out of A-Z a-z 0-9 . _ -",
            ));
        }
        let mut asked =
            json!({"id":call.id(),"requestId":change.request_id,"action":change.action});
        match (change.action.as_str(), &change.daily, change.every_seconds) {
            ("pause" | "resume" | "run", None, None) => {}
            ("retime", Some(daily), None) if is_time_of_day(daily) => {
                asked["daily"] = json!(daily);
            }
            ("retime", None, Some(seconds)) if EVERY_SECONDS.contains(&seconds) => {
                asked["everySeconds"] = json!(seconds);
            }
            _ => {
                return Err(bad_body(
                    "action must be pause, resume or run, or retime with either daily, a time as HH:MM, or everySeconds, 300 to 31622400",
                ));
            }
        }
        Ok(asked)
    })?;
    let answer = do_change(call, &bot, &asked)?;
    let task = serde_json::from_value::<Task>(answer["task"].clone())
        .ok()
        .filter(|task| task.id == call.id() && task.kind == Kind::Loop && task.check().is_ok())
        .ok_or_else(|| {
            eprintln!(
                "adm lifecycle: bot {} ({}) answered a change to its schedule wrongly",
                bot.name, bot.id
            );
            unconfirmed(&bot)
        })?;
    Ok((200, task))
}

/// `DELETE /v1/bot-key/schedule/TASK_ID`
fn delete(call: &Call) -> Answer<Value> {
    let bot = running_bot(call)?;
    let answer = do_change(call, &bot, &json!({"id":call.id(),"action":"delete"}))?;
    if answer["deleted"] != true {
        return Err(unconfirmed(&bot).into());
    }
    Ok((200, json!({"deleted":true})))
}

fn do_change(call: &Call, bot: &Workspace, asked: &Value) -> Result<Value> {
    let answer = ask(call, bot, asked).map_err(|failed| match failed {
        Failed::Refused(refusal) => refusal,
        Failed::NotAsked | Failed::Declined => unavailable(bot),
        Failed::Unclear => unconfirmed(bot),
    })?;
    eprintln!(
        "adm lifecycle: the key of bot {} ({}) changed its schedule: {} {}",
        bot.name,
        bot.id,
        asked["action"].as_str().unwrap_or_default(),
        call.id()
    );
    Ok(answer)
}

fn bad_body(why: &str) -> anyhow::Error {
    BadBody(why.to_owned()).into()
}

fn running_bot(call: &Call) -> Result<Workspace> {
    Ok(running_bot_after(call, || Ok(()))?.0)
}

/// The key's bot, if its runner can be asked. `read` is what the request says:
/// a wrong one is refused whatever the bot does, but only to who has a key.
fn running_bot_after<T>(call: &Call, read: impl FnOnce() -> Result<T>) -> Result<(Workspace, T)> {
    call.cli().check_lifecycle_fence()?;
    let bot = bot_of(call, &call.cli().store()?)?;
    let request = read()?;
    match bot.phase.as_str() {
        "ready" => Ok((bot, request)),
        STOPPED | STOPPING | STARTING | crate::agent_queue::QUEUED | "provisioning" => {
            Err(stopped(&bot).into())
        }
        _ if crate::workspace_power::needs_start(&bot) => Err(stopped(&bot).into()),
        _ => Err(unavailable(&bot).into()),
    }
}

enum Failed {
    /// The runner said no: nothing was changed.
    Refused(Refusal),
    /// The runner didn't get the request.
    NotAsked,
    /// The runner said no for a reason of its own.
    Declined,
    /// It may have.
    Unclear,
}

fn ask(call: &Call, bot: &Workspace, asked: &Value) -> std::result::Result<Value, Failed> {
    let (status, answer) = crate::workspace_power::call_runner_within(
        call.cli(),
        bot,
        "owner-schedule",
        asked,
        RUNNER_ANSWERS_WITHIN,
        crate::cluster::LIST_READ_LIMIT,
    )
    .map_err(|error| {
        eprintln!(
            "adm lifecycle: bot {} ({}) can't be asked for its schedule: {error:#}",
            bot.name, bot.id
        );
        if error.is::<NotAsked>() {
            Failed::NotAsked
        } else {
            Failed::Unclear
        }
    })?;
    if status == 200 {
        return Ok(answer);
    }
    let refusal = match (status, answer["error"]["code"].as_str().unwrap_or_default()) {
        (403, _) | (404, "NOT_FOUND") => release_too_old(bot),
        (404, "LOOP_NOT_FOUND") => Refusal::new(404, "LOOP_NOT_FOUND")
            .because(format!("bot {} has no such task", bot.name)),
        (409, "LOOP_STOPPED") => Refusal::new(409, "LOOP_STOPPED")
            .because("the loop is paused: resume it before you run it".into()),
        (409, "TASK_IS_WAKEUP") => Refusal::new(409, "TASK_IS_WAKEUP")
            .because("this is a wakeup: it can only be deleted, which stops it".into()),
        (409, "REQUEST_ID_REUSED") => Refusal::new(409, "REQUEST_ID_REUSED")
            .because("nothing was changed: this requestId was sent with another change".into()),
        _ => {
            eprintln!(
                "adm lifecycle: bot {} ({}) did not answer for its schedule: HTTP {status}",
                bot.name, bot.id
            );
            return Err(if (400..500).contains(&status) {
                Failed::Declined
            } else {
                Failed::Unclear
            });
        }
    };
    Err(Failed::Refused(refusal))
}

fn stopped(bot: &Workspace) -> Refusal {
    Refusal::new(409, "BOT_STOPPED").because(format!(
        "bot {} isn't running. Its schedule is kept with it, so it can only be read or changed while it runs",
        bot.name
    ))
}

fn unavailable(bot: &Workspace) -> Refusal {
    Refusal::new(503, "BOT_UNAVAILABLE").because(format!(
        "bot {} can't be reached now. Nothing was changed",
        bot.name
    ))
}

fn unconfirmed(bot: &Workspace) -> Refusal {
    Refusal::new(504, "CHANGE_UNCONFIRMED").because(format!(
        "bot {} did not confirm the change, which may have been made. Read its schedule again",
        bot.name
    ))
}
