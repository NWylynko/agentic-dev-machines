//! The tokens every agent and bot used (ADM-373): `adm usage --by`.

use super::*;

/// Stands for anything an agent was told; it may show up nowhere.
const SECRET: &str = "the-prompt-nobody-may-see";

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// One model request, as `packages/runner/src/token-use.ts` sends it.
fn used(id: &str, model: &str, counts: [u64; 4]) -> Value {
    let [input, cache_write, cache_read, output] = counts;
    json!({"id":id,"at":now_ms() - 60_000,"model":model,"kind":"main",
        "input":input,"cacheWrite":cache_write,"cacheRead":cache_read,"output":output})
}

impl MaintenanceFixture {
    #[track_caller]
    fn uses(&self, workspace: &Value, requests: Value) -> Value {
        self.as_pod(workspace, "token-use", json!({"requests":requests}))
    }

    fn usage(&self, arguments: &[&str]) -> Value {
        let (stdout, _) = self.cli_ok(&[&["usage", "--json", "--by"], arguments].concat());
        assert!(!stdout.contains(SECRET), "{stdout}");
        serde_json::from_str(&stdout).unwrap()
    }
}

/// requests, input, cache write, cache read, output
fn counts(row: &Value) -> [u64; 5] {
    ["requests", "input", "cacheWrite", "cacheRead", "output"]
        .map(|field| row[field].as_u64().unwrap_or_else(|| panic!("{row}")))
}

#[test]
fn tokens_are_kept_per_request_once_and_outlive_their_agent() {
    let mut fixture = start_power_fixture();
    let worker = fixture.ready_workspace(ticket_spec("worker"));
    let other = fixture.ready_workspace(workspace_spec("other"));
    let mut bot = workspace_spec("helper");
    bot["role"] = json!("bot");
    let bot = fixture.ready_workspace(bot);
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.prompt',?1)",
            [SECRET],
        )
        .unwrap();
    let ticket = ticket_spec("worker")["ticket"].as_str().unwrap().to_owned();

    let first = json!([
        used("req_1", "claude-opus-5-6", [2, 900, 10_000, 40]),
        used("req_2", "claude-opus-5-6", [3, 100, 11_000, 9]),
        used("req_3", "claude-haiku-5-5", [500, 0, 0, 20]),
    ]);
    assert_eq!(
        fixture.uses(&worker, first.clone()),
        json!({"recorded":3,"refused":0})
    );
    // Its answer was lost, so it is sent again; and the interrupted req_2 had
    // more output than its transcript says. A lower count changes nothing.
    fixture.uses(&worker, first.clone());
    fixture.uses(
        &worker,
        json!([used("req_2", "claude-opus-5-6", [3, 100, 11_000, 1_107])]),
    );
    fixture.uses(&worker, first);
    // Another workspace's request of the same ID is another request.
    fixture.uses(&other, json!([used("req_1", "faux/faux-1", [1, 0, 0, 2])]));
    let mut old = used("req_old", "claude-opus-5-6", [7, 0, 0, 5_000]);
    old["at"] = json!(now_ms() - 20 * 86_400_000);
    fixture.uses(
        &bot,
        json!([old, used("req_4", "claude-opus-5-6", [1, 0, 0, 3])]),
    );

    let delete = fixture.admitted("delete", id_of(&worker), json!({}));
    fixture.operation_reaches(&delete, "completed");
    fixture.restart();

    let agents = fixture.usage(&["agent"]);
    let row = &agents["rows"][0];
    assert_eq!(counts(row), [3, 505, 1_000, 21_000, 1_167], "{agents}");
    assert_eq!(
        (&row["id"], &row["name"], &row["ticket"], &row["destroyed"]),
        (
            &worker["id"],
            &json!("worker"),
            &json!(ticket),
            &json!(true)
        )
    );
    assert_eq!(agents["rows"].as_array().unwrap().len(), 3, "{agents}");
    assert_eq!(counts(&agents["total"]), [5, 507, 1_000, 21_000, 1_172]);

    let tickets = fixture.usage(&["ticket"]);
    let rows = tickets["rows"].as_array().unwrap();
    assert_eq!(rows[0]["ticket"], json!(ticket), "{tickets}");
    assert_eq!(rows[1]["role"], "bot", "{tickets}");
    assert_eq!(rows[2]["role"], "coding", "{tickets}");
    assert_eq!(tickets["total"], agents["total"]);

    let models = fixture.usage(&["model", "--since", "30d"]);
    let opus = &models["rows"][0];
    assert_eq!(opus["model"], "claude-opus-5-6", "{models}");
    assert_eq!(counts(opus), [4, 13, 1_000, 21_000, 6_150], "{models}");

    for (by, texts) in [
        ("ticket", vec![ticket.as_str(), "no ticket (bots)"]),
        ("agent", vec!["worker", "destroyed", "helper"]),
        ("model", vec!["claude-haiku-5-5", "CACHE WRITE"]),
    ] {
        let (table, _) = fixture.cli_ok(&["usage", "--by", by]);
        assert!(!table.contains(SECRET), "{table}");
        for text in texts.iter().chain(&["21,000", "TOTAL"]) {
            assert!(table.contains(text), "{text}: {table}");
        }
    }
    let answer = fixture.admin("GET", "/v1/token-use", None).1;
    assert!(!answer.to_string().contains(SECRET));

    // Plain `adm usage` still shows the limits.
    let (limits, _) = fixture.cli_ok(&["usage"]);
    assert!(limits.contains("No numbers yet"), "{limits}");
    let output = fixture.cli(&["usage", "--since", "1d"]).output().unwrap();
    assert!(!output.status.success(), "--since is about --by");
}

#[test]
fn a_pod_reports_only_its_own_tokens_and_one_bad_request_costs_no_other() {
    let fixture = start_power_fixture();
    let own = fixture.ready_workspace(ticket_spec("own"));
    let other = fixture.ready_workspace(ticket_spec("other"));
    let lease = fixture.as_pod(&own, "lease/renew", json!({}));
    let send = |workspace: &Value, change: Value| {
        let mut report = json!({"holder":lease["holder"],"fencingToken":lease["fencingToken"],
            "requests":[used("req_1", "claude-opus-5-6", [1, 2, 3, 4])]});
        for (key, value) in change.as_object().unwrap() {
            report[key] = value.clone();
        }
        let token = format!(
            "target-token:{}:{}",
            own["namespace"].as_str().unwrap(),
            lease["holder"].as_str().unwrap()
        );
        let path = format!("/v1/workspaces/{}/runtime/token-use", id_of(workspace));
        request_with_token(&fixture.url, "POST", &path, Some(&report), Some(&token))
            .unwrap()
            .status()
            .as_u16()
    };
    assert_eq!(send(&other, json!({})), 403);
    assert_ne!(send(&own, json!({"fencingToken":99})), 200);
    assert_eq!(send(&own, json!({"requests":SECRET})), 400);
    let many = vec![used("req_1", "claude-opus-5-6", [1, 2, 3, 4]); 1001];
    assert_eq!(send(&own, json!({"requests":many})), 400);
    assert_eq!(fixture.usage(&["agent"])["rows"], json!([]));

    let with = |field: &str, value: Value| {
        let mut request = used("req_bad", "claude-opus-5-6", [1, 2, 3, 4]);
        request[field] = value;
        request
    };
    let mut later = used("req_good", "claude-opus-5-6", [1, 2, 3, 4]);
    // A later runner may send more than this lifecycle reads.
    later["prompt"] = json!(SECRET);
    // Its clock is ahead.
    later["at"] = json!(now_ms() + 86_400_000);
    let answer = fixture.uses(
        &own,
        json!([
            with("model", json!(format!("{SECRET} with spaces"))),
            with("id", json!("")),
            with("kind", json!(SECRET)),
            with("output", json!(-1)),
            with("output", json!(2_000_000_000)),
            with("at", json!(SECRET)),
            SECRET,
            later,
        ]),
    );
    assert_eq!(answer, json!({"recorded":1,"refused":7}));
    let agents = fixture.usage(&["agent"]);
    assert_eq!(counts(&agents["total"]), [1, 1, 2, 3, 4], "{agents}");
    let rows: Vec<String> = fixture
        .database()
        .prepare("SELECT json_array(request_id,model,kind,at_ms<=?1) FROM token_use")
        .unwrap()
        .query_map([now_ms() as i64], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(rows, [r#"["req_good","claude-opus-5-6","main",1]"#]);
}

/// An installation from before ADM-373 has workspaces, but no table.
#[test]
fn an_older_installation_keeps_its_data_and_starts_recording() {
    let mut fixture = start_power_fixture();
    let old = fixture.ready_workspace(ticket_spec("old"));
    fixture
        .database()
        .execute_batch("DROP TABLE token_use;")
        .unwrap();
    fixture.restart();
    assert_eq!(fixture.usage(&["ticket"])["rows"], json!([]));
    let (nothing, _) = fixture.cli_ok(&["usage", "--by", "ticket"]);
    assert!(nothing.contains("No tokens recorded"), "{nothing}");
    fixture.uses(
        &old,
        json!([used("req_1", "claude-opus-5-6", [1, 2, 3, 4])]),
    );
    fixture.restart();
    let agents = fixture.usage(&["agent"]);
    assert_eq!(agents["rows"][0]["name"], "old", "{agents}");
    assert_eq!(agents["rows"][0]["destroyed"], false, "{agents}");
    assert_eq!(
        fixture.timeline(&["old"])["agents"][0]["states"][0]["state"],
        "starting"
    );
}
