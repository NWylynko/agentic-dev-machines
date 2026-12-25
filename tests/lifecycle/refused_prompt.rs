//! A prompt that started an agent and was refused by it (ADM-322).

use super::*;

const SUMMARY: &str = "The last prompt to picky was not taken: ";

impl MaintenanceFixture {
    /// Starts the stopped `id` with a prompt that its runner refuses.
    #[track_caller]
    fn refused_start(&self, id: &str, message: &str, reason: &str) {
        fs::write(self.file("refuse-input"), reason).unwrap();
        let start = self.prompted_start(id, message);
        let failed = self.operation_reaches(&start, "failed");
        assert!(
            failed["lastError"].as_str().unwrap().contains(reason),
            "whoever sent it is told: {failed}"
        );
        fs::remove_file(self.file("refuse-input")).unwrap();
    }

    /// A stop or update ends the Pod's lease for good.
    fn next_pod(&self) {
        let uid = uuid::Uuid::new_v4().to_string();
        fs::write(self.file("next-pod-uid"), uid).unwrap();
    }

    fn prompted_start(&self, id: &str, message: &str) -> String {
        self.next_pod();
        let prompt = json!({"message":message,"requestId":message,"whenBusy":"steer"});
        self.admitted("start", id, json!({"prompt":prompt}))
    }

    /// What the check before a prompt tells `workspace`'s runner.
    #[track_caller]
    fn refusal_before_a_prompt(&self, workspace: &Value) -> Value {
        self.as_pod(workspace, "lease/renew", json!({}));
        let (status, answer) = self.authorize(workspace, "prompt");
        assert_eq!(status, 200, "{answer}");
        answer["refusedPrompt"].clone()
    }

    #[track_caller]
    fn prompt_taken(&self, workspace: &Value, refusal: &Value) -> Value {
        self.as_pod(workspace, "prompt-taken", json!({"refusedPrompt":refusal}))["cleared"].clone()
    }
}

#[test]
fn a_refused_prompt_is_shown_until_the_agent_takes_a_later_one() {
    let mut fixture = start_power_fixture();
    let (workspace, id) = fixture.stopped_workspace("picky");
    let listed = |fixture: &MaintenanceFixture| {
        let (list, _) = fixture.cli_ok(&["list"]);
        assert!(!list.contains("Workspace failure"), "{list}");
        list
    };
    let shows = |fixture: &MaintenanceFixture, reason: &str| {
        let line = format!("{SUMMARY}{reason}; send it again");
        let list = listed(fixture);
        assert!(list.contains(&line), "{list}");
    };

    fixture.refused_start(&id, "first", "Select a model.");
    shows(&fixture, "Select a model");
    let (status, _) = fixture.cli_ok(&["status", "picky"]);
    assert!(status.contains(SUMMARY), "{status}");

    // Still true: it was stopped and started, the lifecycle was restarted, and
    // the check before a prompt says nothing about whether that is taken.
    fixture.stop_directly(&id);
    fixture.cli_ok(&["start", "picky"]);
    fixture.next_pod();
    fixture.restart();
    let first = fixture.refusal_before_a_prompt(&workspace);
    assert!(first.is_i64(), "{first}");
    shows(&fixture, "Select a model");

    // Another refusal, before the report of a prompt taken earlier arrives.
    fixture.stop_directly(&id);
    fixture.refused_start(&id, "second", "Choose its conversation");
    assert_eq!(fixture.prompt_taken(&workspace, &first), false);
    shows(&fixture, "Choose its conversation");

    // The running agent takes the next prompt.
    let second = fixture.refusal_before_a_prompt(&workspace);
    assert_ne!(second, first);
    assert_eq!(fixture.prompt_taken(&workspace, &second), true);
    let list = listed(&fixture);
    assert!(!list.contains(SUMMARY), "{list}");
    assert_eq!(fixture.refusal_before_a_prompt(&workspace), Value::Null);
    assert_eq!(fixture.prompt_taken(&workspace, &second), false);

    // So does a stopped one whose start brings the prompt.
    fixture.stop_directly(&id);
    fixture.refused_start(&id, "third", "Select a model");
    shows(&fixture, "Select a model");
    fixture.stop_directly(&id);
    let start = fixture.prompted_start(&id, "fourth");
    fixture.operation_reaches(&start, "completed");
    let list = listed(&fixture);
    assert!(!list.contains(SUMMARY), "{list}");
}

#[test]
fn a_taken_prompt_clears_no_real_failure_and_nothing_of_another_workspace() {
    let fixture = start_power_fixture();
    let other = fixture.ready_workspace(workspace_spec("other"));
    let (workspace, id) = fixture.stopped_workspace("picky");
    fixture.refused_start(&id, "first", "Select a model");
    let refusal = fixture.refusal_before_a_prompt(&workspace);

    let lease = fixture.as_pod(&other, "lease/renew", json!({}));
    let token = format!(
        "target-token:{}:{}",
        other["namespace"].as_str().unwrap(),
        lease["holder"].as_str().unwrap()
    );
    let report = json!({"holder":lease["holder"],"fencingToken":lease["fencingToken"],"refusedPrompt":refusal});
    let path = format!("/v1/workspaces/{id}/runtime/prompt-taken");
    let answer =
        request_with_token(&fixture.url, "POST", &path, Some(&report), Some(&token)).unwrap();
    assert_eq!(answer.status(), 403, "{}", answer.text().unwrap());

    // An update fails while the agent runs on.
    let database = fixture.database();
    fs::write(fixture.file("fail-wait"), "").unwrap();
    let update = fixture.admitted(
        "update",
        &id,
        json!({"image":"example.test/adm-code:next","workspaceImage":"example.test/adm-workspace:next","repositoriesImage":"example.test/adm-repositories:next"}),
    );
    fixture.operation_reaches(&update, "failed");
    fixture.next_pod();
    let failure = fixture.record(&id)["last_error"].clone();
    assert!(failure.is_string(), "{failure}");
    let (list, _) = fixture.cli_ok(&["list"]);
    assert!(
        list.contains(SUMMARY) && list.contains("Workspace failure for picky"),
        "{list}"
    );

    assert_eq!(fixture.refusal_before_a_prompt(&workspace), refusal);
    assert_eq!(fixture.prompt_taken(&workspace, &refusal), true);
    let (list, _) = fixture.cli_ok(&["list"]);
    assert!(
        !list.contains(SUMMARY) && list.contains("Workspace failure for picky"),
        "{list}"
    );
    assert_eq!(fixture.record(&id)["last_error"], failure);

    // A record from before has no such field, and reads as before.
    let stored: String = database
        .query_row("SELECT spec FROM workspaces WHERE id=?1", [&id], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(!stored.contains("refused_prompt"), "{stored}");
}
