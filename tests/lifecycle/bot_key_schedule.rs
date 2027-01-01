//! A bot's key on that bot's schedule (ADM-387): which bot it reaches, what it
//! may ask, what of the Pod's answer goes on, and every refusal. The runner is
//! the fake of `start_power_runner`; what a real one does with a schedule, and
//! that a request ID counts once, is in
//! packages/runner/test/owner-schedule.test.mjs.

use super::bot_keys::{PRIVATE, Site, refused};
use super::*;

const SCHEDULE: &str = "/v1/bot-key/schedule";
const LOOP: &str = "5b1b9c1e-0000-4000-8000-000000000001";

fn task() -> Value {
    json!({
        "id":LOOP, "kind":"loop", "prompt":"Find new events.\n\"Post\" them.",
        "daily":"12:00", "everySeconds":null, "newChat":true,
        "state":"active", "lastRunFailed":true,
        "nextAt":1_798_718_400_000_i64, "lastAt":1_798_632_002_326_i64,
    })
}

fn with(mut value: Value, changes: Value) -> Value {
    for (key, change) in changes.as_object().unwrap() {
        value[key] = change.clone();
    }
    value
}

impl Site {
    fn runner_answers(&self, status: u16, answer: &Value) {
        fs::write(
            self.fixture.file("owner-schedule"),
            json!([status, answer]).to_string(),
        )
        .unwrap();
    }

    fn schedule(&self, key: &str) -> (u16, Value) {
        self.call(key, "GET", SCHEDULE, Value::Null)
    }

    fn change(&self, key: &str, task: &str, body: Value) -> (u16, Value) {
        self.call(key, "POST", &format!("{SCHEDULE}/{task}"), body)
    }

    fn delete(&self, key: &str, task: &str) -> (u16, Value) {
        self.call(key, "DELETE", &format!("{SCHEDULE}/{task}"), Value::Null)
    }

    /// What the runners were asked since the last look: bot and body.
    fn asked(&self) -> Vec<(String, Value)> {
        let calls = self.fixture.lines("schedule-calls");
        let _ = fs::remove_file(self.fixture.file("schedule-calls"));
        calls
            .iter()
            .map(|line| {
                let call: Value = serde_json::from_str(line).unwrap();
                (call["id"].as_str().unwrap().into(), call["asked"].clone())
            })
            .collect()
    }
}

fn pause() -> Value {
    json!({"requestId":"r","action":"pause"})
}

#[test]
fn a_key_reads_and_changes_its_own_bots_schedule_and_cant_write_one() {
    let site = Site::start();
    let bot = site.fixture.bot("reader");
    let other = site.fixture.bot("other");
    let [id, other_id] = [&bot, &other].map(|bot| bot["id"].as_str().unwrap().to_owned());
    let (key, other_key) = (site.key("reader"), site.key("other"));

    // Only the fields of the wire go on, and of a run's failure only that.
    let wakeup = json!({
        "id":"w-1", "kind":"wakeup", "prompt":"look again",
        "daily":null, "everySeconds":null, "newChat":false,
        "state":"active", "lastRunFailed":false, "nextAt":1_798_718_400_000_i64, "lastAt":null,
    });
    let paused = with(
        task(),
        json!({"id":"l-2","daily":null,"everySeconds":5,"state":"paused","nextAt":null}),
    );
    let extra = json!({"error":PRIVATE,"reason":PRIVATE,"waitingFor":PRIVATE});
    site.runner_answers(
        200,
        &json!({
            "timezone":"America/Toronto","error":PRIVATE,
            "tasks":[with(task(), extra.clone()), with(paused.clone(), extra.clone()), with(wakeup.clone(), extra.clone())],
        }),
    );
    assert_eq!(
        site.schedule(&key),
        (
            200,
            json!({"timezone":"America/Toronto","tasks":[task(), paused, wakeup]})
        )
    );
    assert_eq!(site.asked(), [(id.clone(), json!({}))]);

    // Each change, as the runner gets it: the bot is the key's.
    site.runner_answers(200, &json!({"task":with(task(), extra),"error":PRIVATE}));
    for (more, passed_on) in [
        (json!({"action":"pause"}), json!({"action":"pause"})),
        (json!({"action":"resume"}), json!({"action":"resume"})),
        (json!({"action":"run"}), json!({"action":"run"})),
        (
            json!({"action":"retime","daily":"23:59"}),
            json!({"action":"retime","daily":"23:59"}),
        ),
        (
            json!({"action":"retime","everySeconds":300}),
            json!({"action":"retime","everySeconds":300}),
        ),
    ] {
        let named = json!({"requestId":"r-1"});
        assert_eq!(
            site.change(&key, LOOP, with(named.clone(), more)),
            (200, task())
        );
        let passed_on = with(with(named, passed_on), json!({"id":LOOP}));
        assert_eq!(site.asked(), [(id.clone(), passed_on)]);
    }
    site.runner_answers(200, &json!({"deleted":true,"error":PRIVATE}));
    assert_eq!(site.delete(&key, LOOP), (200, json!({"deleted":true})));
    assert_eq!(
        site.asked(),
        [(id.clone(), json!({"id":LOOP,"action":"delete"}))]
    );
    site.delete(&other_key, LOOP);
    assert_eq!(site.asked()[0].0, other_id);

    // Nothing else can be asked: no loop made, no prompt changed, no bot named.
    for more in [
        json!({"prompt":PRIVATE}),
        json!({"prompt":null}),
        json!({"id":"another"}),
        json!({"bot":other_id}),
        json!({"newChat":false}),
        json!({"nextAt":1}),
        json!({"intervalMs":300_000}),
        json!({"status":"active"}),
        json!({"daily":"12:00"}),
        json!({"everySeconds":3600}),
        json!({"action":"delete"}),
        json!({"action":"set"}),
        json!({"action":PRIVATE}),
        json!({"action":"retime"}),
        json!({"action":"retime","daily":"12:00","everySeconds":3600}),
        json!({"action":"retime","daily":"24:00"}),
        json!({"action":"retime","daily":"7:00"}),
        json!({"action":"retime","daily":"07:60"}),
        json!({"action":"retime","everySeconds":299}),
        json!({"action":"retime","everySeconds":31_622_401}),
        json!({"action":"retime","everySeconds":-300}),
        json!({"action":"retime","everySeconds":300.5}),
        json!({"action":"retime","daily":"12:00","prompt":PRIVATE}),
        json!({"requestId":""}),
        json!({"requestId":"a b"}),
        json!({"requestId":"x".repeat(65)}),
        json!({"requestId":7}),
    ] {
        let sent = site.change(&key, LOOP, with(pause(), more));
        refused(sent, 400, "INVALID_REQUEST");
    }
    for body in [json!({}), json!([PRIVATE]), json!({"action":"pause"})] {
        refused(site.change(&key, LOOP, body), 400, "INVALID_REQUEST");
    }
    // Nor any other way in.
    for (method, path) in [
        ("POST", SCHEDULE.to_owned()),
        ("PUT", format!("{SCHEDULE}/{LOOP}")),
        ("GET", format!("{SCHEDULE}/{LOOP}")),
        ("DELETE", SCHEDULE.to_owned()),
        ("POST", format!("{SCHEDULE}/{LOOP}?bot={other_id}")),
        ("POST", format!("/v1/workspaces/{id}/loops")),
    ] {
        refused(site.call(&key, method, &path, pause()), 401, "UNAUTHORIZED");
    }
    for caller in [
        "synthetic-lifecycle-token",
        &site.fixture.leased_pod_token(&bot),
        &site.fixture.leased_pod_token(&other),
    ] {
        refused(site.schedule(caller), 401, "UNAUTHORIZED");
        refused(site.change(caller, LOOP, pause()), 401, "UNAUTHORIZED");
        refused(site.delete(caller, LOOP), 401, "UNAUTHORIZED");
    }
    assert_eq!(site.asked(), [], "no runner was asked any of it");

    assert!(
        site.adm(&["bot-key", "revoke", "reader"]).status.success(),
        "revoked"
    );
    refused(site.schedule(&key), 401, "UNAUTHORIZED");
    refused(site.change(&key, LOOP, pause()), 401, "UNAUTHORIZED");
    refused(site.delete(&key, LOOP), 401, "UNAUTHORIZED");
    let destroyed = site.fixture.admitted("delete", &other_id, json!({}));
    site.fixture.operation_reaches(&destroyed, "completed");
    refused(site.schedule(&other_key), 410, "BOT_DELETED");
    assert_eq!(site.asked(), []);
    let log = service_log(site.fixture.root.path());
    assert!(!log.contains(PRIVATE), "{log}");
    assert!(!log.contains("Find new events"), "{log}");
}

#[test]
fn every_refusal_is_in_adms_words_and_a_bot_is_never_started() {
    let site = Site::start();
    let bot = site.fixture.bot("reader");
    let id = bot["id"].as_str().unwrap().to_owned();
    let key = site.key("reader");
    let error = |code: &str| json!({"error":{"code":code,"message":PRIVATE}});

    // The runner's own refusals of a change.
    for (status, code) in [
        (404, "LOOP_NOT_FOUND"),
        (409, "LOOP_STOPPED"),
        (409, "TASK_IS_WAKEUP"),
        (409, "REQUEST_ID_REUSED"),
    ] {
        site.runner_answers(status, &error(code));
        refused(site.change(&key, LOOP, pause()), status, code);
    }
    // A runner from before this, which has no such endpoint.
    for (status, code) in [(404, "NOT_FOUND"), (403, "RUNTIME_FORBIDDEN")] {
        site.runner_answers(status, &error(code));
        refused(site.schedule(&key), 409, "BOT_RELEASE_TOO_OLD");
        refused(site.change(&key, LOOP, pause()), 409, "BOT_RELEASE_TOO_OLD");
        refused(site.delete(&key, LOOP), 409, "BOT_RELEASE_TOO_OLD");
    }
    // It says no for a reason of its own, or breaks on the way.
    site.runner_answers(409, &error(PRIVATE));
    refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
    refused(site.change(&key, LOOP, pause()), 503, "BOT_UNAVAILABLE");
    site.runner_answers(500, &error(PRIVATE));
    refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
    refused(site.change(&key, LOOP, pause()), 504, "CHANGE_UNCONFIRMED");
    refused(site.delete(&key, LOOP), 504, "CHANGE_UNCONFIRMED");
    for asks in [0, 1, 2] {
        fs::write(site.fixture.file("lose-schedule-answer"), "").unwrap();
        match asks {
            0 => refused(site.schedule(&key), 503, "BOT_UNAVAILABLE"),
            1 => refused(site.change(&key, LOOP, pause()), 504, "CHANGE_UNCONFIRMED"),
            _ => refused(site.delete(&key, LOOP), 504, "CHANGE_UNCONFIRMED"),
        }
    }

    // Answers of another shape: nothing of them goes on.
    for wrong in [
        json!({"id":"../x"}),
        json!({"id":7}),
        json!({"kind":"goal"}),
        json!({"prompt":null}),
        json!({"daily":PRIVATE}),
        json!({"daily":null}),
        json!({"everySeconds":300}),
        json!({"daily":null,"everySeconds":-1}),
        json!({"kind":"wakeup"}),
        json!({"newChat":PRIVATE}),
        json!({"state":PRIVATE}),
        json!({"state":"paused"}),
        json!({"nextAt":null}),
        json!({"nextAt":PRIVATE}),
        json!({"lastAt":1_i64 << 60}),
        json!({"lastRunFailed":PRIVATE}),
    ] {
        let wrong = with(task(), wrong);
        site.runner_answers(200, &json!({"timezone":"Etc/UTC","tasks":[task(), wrong]}));
        refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
        site.runner_answers(200, &json!({"task":wrong}));
        refused(site.change(&key, LOOP, pause()), 504, "CHANGE_UNCONFIRMED");
    }
    for wrong in [
        json!({"timezone":PRIVATE,"tasks":[]}),
        json!({"timezone":"Etc/UTC"}),
        json!([PRIVATE]),
    ] {
        site.runner_answers(200, &wrong);
        refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
        refused(site.delete(&key, LOOP), 504, "CHANGE_UNCONFIRMED");
    }
    let another = with(task(), json!({"id":"another"}));
    site.runner_answers(200, &json!({"task":another}));
    refused(site.change(&key, LOOP, pause()), 504, "CHANGE_UNCONFIRMED");

    // It sends the lifecycle elsewhere, with and without a JSON body: nobody
    // goes there, and the runner did get the request.
    let elsewhere = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    elsewhere.set_nonblocking(true).unwrap();
    let redirect = site.fixture.file("redirect-schedule");
    for body in [error("LOOP_NOT_FOUND").to_string(), String::new()] {
        let location = format!("http://{}/x", elsewhere.local_addr().unwrap());
        fs::write(&redirect, format!("{location}\n{body}")).unwrap();
        refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
        refused(site.change(&key, LOOP, pause()), 504, "CHANGE_UNCONFIRMED");
        refused(site.delete(&key, LOOP), 504, "CHANGE_UNCONFIRMED");
    }
    assert_eq!(
        elsewhere.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "the redirect was followed"
    );
    fs::remove_file(&redirect).unwrap();

    // Its runner can't have got the request: nothing was changed.
    site.asked();
    let fixture = &site.fixture;
    let not_reached = || {
        refused(site.schedule(&key), 503, "BOT_UNAVAILABLE");
        refused(site.change(&key, LOOP, pause()), 503, "BOT_UNAVAILABLE");
        refused(site.delete(&key, LOOP), 503, "BOT_UNAVAILABLE");
    };
    // Nothing listens at its address, and then Kubernetes doesn't say it.
    fs::write(fixture.file("runtime-ip"), "127.0.0.2").unwrap();
    not_reached();
    fs::write(fixture.file("runtime-ip"), "127.0.0.1").unwrap();
    let namespace = bot["namespace"].as_str().unwrap();
    let unlisted = fixture.file(&format!("failing-pod-list-{namespace}"));
    fs::write(&unlisted, "dial tcp 10.0.0.9:6443: i/o timeout").unwrap();
    not_reached();
    fs::remove_file(&unlisted).unwrap();
    assert_eq!(site.asked(), []);

    // Stopped: said so, and it stays stopped.
    site.fixture.stop_directly(&id);
    refused(site.schedule(&key), 409, "BOT_STOPPED");
    refused(site.change(&key, LOOP, pause()), 409, "BOT_STOPPED");
    refused(site.delete(&key, LOOP), 409, "BOT_STOPPED");
    let wrong = with(pause(), json!({"prompt":PRIVATE}));
    refused(site.change(&key, LOOP, wrong), 400, "INVALID_REQUEST");
    site.fixture.phase_reaches(&id, "stopped");
    assert_eq!(site.asked(), []);
    let log = service_log(site.fixture.root.path());
    assert!(!log.contains(PRIVATE), "{log}");
}
