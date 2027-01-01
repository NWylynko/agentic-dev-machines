//! Where each coding agent's time went (ADM-248): `adm timeline`.

use super::*;

/// Stands for anything an agent was told; it may show up nowhere.
const SECRET: &str = "the-prompt-nobody-may-see";

impl MaintenanceFixture {
    #[track_caller]
    fn reports(&self, workspace: &Value, state: &str) {
        let report = json!({"state":state,"reportId":uuid::Uuid::new_v4().to_string(),"agoMs":0});
        self.as_pod(workspace, "activity", report);
    }

    pub(crate) fn timeline(&self, arguments: &[&str]) -> Value {
        let (stdout, _) = self.cli_ok(&[&["timeline", "--json"], arguments].concat());
        assert!(!stdout.contains(SECRET), "{stdout}");
        serde_json::from_str(&stdout).unwrap()
    }

    fn states(&self, name: &str) -> Vec<String> {
        self.timeline(&[name])["agents"][0]["states"]
            .as_array()
            .unwrap()
            .iter()
            .map(|change| change["state"].as_str().unwrap().to_owned())
            .collect()
    }
}

#[test]
fn an_agents_whole_life_is_recorded_and_survives_a_lifecycle_restart() {
    let mut fixture = start_power_fixture();
    fs::write(fixture.file("kueue-installed"), "").unwrap();
    fs::write(fixture.file("kueue-pending"), "").unwrap();
    let agent = fixture.create_queued("worker");
    let id = id_of(&agent).to_owned();
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.prompt',?2) WHERE id=?1",
            [&id, SECRET],
        )
        .unwrap();
    assert_eq!(fixture.states("worker"), ["queued"]);
    fixture.restart();

    fs::remove_file(fixture.file("kueue-pending")).unwrap();
    let agent = fixture.phase_reaches(&id, "ready");
    fixture.reports(&agent, "working");
    fixture.reports(&agent, "idle");
    fixture.restart();
    // Prompted again, and it asks something.
    fixture.reports(&agent, "working");
    fixture.reports(&agent, "waiting");
    let lived = [
        "queued", "starting", "ready", "working", "idle", "working", "waiting",
    ];
    assert_eq!(fixture.states("worker"), lived);

    let stop = fixture.admitted("stop", &id, json!({}));
    fixture.operation_reaches(&stop, "completed");
    let delete = fixture.admitted("delete", &id, json!({}));
    fixture.operation_reaches(&delete, "completed");
    fixture.restart();
    assert_eq!(
        fixture.states("worker"),
        [&lived[..], &["stopped", "destroyed"]].concat()
    );

    let report = fixture.timeline(&[]);
    let listed = &report["agents"][0];
    let ticket = ticket_spec("worker")["ticket"].as_str().unwrap().to_owned();
    let project = ticket.split('-').next().unwrap();
    assert_eq!(
        (&listed["id"], &listed["ticket"], &listed["project"]),
        (&json!(id), &json!(ticket), &json!(project)),
        "{listed}"
    );
    let times: Vec<u64> = listed["states"]
        .as_array()
        .unwrap()
        .iter()
        .map(|change| change["atMs"].as_u64().unwrap())
        .collect();
    assert!(times.is_sorted(), "{listed}");
    assert_eq!(report["projects"][0]["project"], json!(project), "{report}");
    assert_eq!(report["projects"][0]["agents"], 1, "{report}");
    for part in ["queued", "starting", "working", "idle", "stopped", "other"] {
        let typical = &report["projects"][0]["parts"][part];
        assert!(typical["averageSeconds"].is_u64(), "{part}: {report}");
        assert!(typical["medianSeconds"].is_u64(), "{part}: {report}");
    }

    let (table, _) = fixture.cli_ok(&["timeline"]);
    for text in ["worker", &ticket, "destroyed", "Time per agent"] {
        assert!(table.contains(text), "{text}: {table}");
    }
    let (changes, _) = fixture.cli_ok(&["timeline", &id]);
    assert!(changes.contains("waiting for an answer"), "{changes}");
    let answer = fixture.admin("GET", "/v1/agent-states", None).1;
    assert!(!format!("{answer}{table}{changes}").contains(SECRET));

    let database = fixture.database();
    let columns: Vec<String> = database
        .prepare("SELECT name FROM pragma_table_info('agent_states')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        columns,
        ["seq", "workspace_id", "at_ms", "state", "report_id"]
    );
    let known = "'created','queued','provisioning','starting','ready','working','idle','waiting','stopping','stopped','deleting','deleted'";
    let unknown: i64 = database
        .query_row(
            &format!("SELECT COUNT(*) FROM agent_states WHERE state NOT IN ({known})"),
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unknown, 0);

    // Nothing changed in the last 0 s, and nobody has this name.
    assert_eq!(fixture.timeline(&["--since", "0s"])["agents"], json!([]));
    let output = fixture.cli(&["timeline", "nobody"]).output().unwrap();
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr).into_owned();
    assert!(error.contains("no recorded coding agent nobody"), "{error}");
}

#[test]
fn a_pod_reports_only_known_states_and_only_for_its_own_workspace() {
    let fixture = start_power_fixture();
    let own = fixture.ready_workspace(ticket_spec("own"));
    let other = fixture.ready_workspace(ticket_spec("other"));
    let lease = fixture.as_pod(&own, "lease/renew", json!({}));
    let send = |workspace: &Value, change: Value| {
        let mut report = json!({"holder":lease["holder"],"fencingToken":lease["fencingToken"],
            "reportId":"3b0c8f56-8f0e-4b2f-9a53-0f6b3f1f2a11","state":"working","agoMs":5000});
        for (key, value) in change.as_object().unwrap() {
            report[key] = value.clone();
        }
        let token = format!(
            "target-token:{}:{}",
            own["namespace"].as_str().unwrap(),
            lease["holder"].as_str().unwrap()
        );
        let path = format!("/v1/workspaces/{}/runtime/activity", id_of(workspace));
        request_with_token(&fixture.url, "POST", &path, Some(&report), Some(&token))
            .unwrap()
            .status()
            .as_u16()
    };
    let recorded = |name: &str| -> Vec<Value> {
        fixture.timeline(&[name])["agents"][0]["states"]
            .as_array()
            .unwrap()
            .clone()
    };
    let before = recorded("own");
    assert_eq!(send(&other, json!({})), 403);
    assert_eq!(send(&own, json!({"state":SECRET})), 400);
    assert_eq!(send(&own, json!({"state":"destroyed"})), 400);
    assert_eq!(send(&own, json!({"reportId":SECRET})), 400);
    assert_ne!(send(&own, json!({"fencingToken":99})), 200);
    assert_eq!(recorded("own"), before);
    assert_eq!(recorded("other").len(), 2, "starting, ready");

    // Its answer was lost, so it is sent again.
    let count = || -> i64 {
        fixture
            .database()
            .query_row(
                "SELECT COUNT(*) FROM agent_states WHERE state='working'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    };
    // A later runner may send more than this lifecycle reads.
    assert_eq!(send(&own, json!({"later":"field"})), 200);
    assert_eq!(send(&own, json!({})), 200);
    assert_eq!(count(), 1);
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let at: i64 = fixture
        .database()
        .query_row(
            "SELECT at_ms FROM agent_states WHERE state='working'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!((5_000..60_000).contains(&(now - at)), "{}", now - at);
}

/// An installation from before ADM-248 has workspaces, but no table.
#[test]
fn an_older_installation_starts_recording_when_its_lifecycle_is_updated() {
    let mut fixture = start_power_fixture();
    let old = fixture.ready_workspace(ticket_spec("old"));
    fixture
        .database()
        .execute_batch(
            "DROP TRIGGER agent_state_of_new_workspace; DROP TRIGGER agent_state_of_changed_phase; DROP TABLE agent_states;",
        )
        .unwrap();
    fixture.restart();
    assert_eq!(fixture.timeline(&[])["agents"], json!([]));
    fixture.reports(&old, "idle");
    let delete = fixture.admitted("delete", id_of(&old), json!({}));
    fixture.operation_reaches(&delete, "completed");
    fixture.ready_workspace(ticket_spec("new"));
    assert_eq!(fixture.states("old"), ["idle", "destroyed"]);
    assert_eq!(fixture.states("new"), ["starting", "ready"]);
    let report = fixture.timeline(&[]);
    assert_eq!(
        report["leftOut"],
        json!({"notDestroyed":1,"createdBeforeRecording":1,"activityNotReported":0}),
        "{report}"
    );
    assert_eq!(
        report["projects"],
        json!([]),
        "half a history has no averages"
    );
}
