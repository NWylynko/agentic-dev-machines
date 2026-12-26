//! Whom the lifecycle tells that provider-auth is back (ADM-195). What the
//! runner does then is in `packages/runner/test/boot-after-provider-auth.test.mjs`.

use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst},
};

const LOGIN: (&str, &str) = ("POST", "/v1/runtime/claude/credentials");
const CONNECTORS: (&str, &str) = ("POST", "/v1/runtime/connectors/catalog");
const NEXT_POD: &str = "0c9f3f5e-52d5-4bb6-8f43-0d2f4c1b7a11";

/// provider-auth, which is up but has no lifecycle owner while `away`.
#[derive(Default)]
struct Authority {
    away: AtomicBool,
    health_checks: AtomicUsize,
}

fn start_authority() -> (String, Arc<Authority>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let authority = Arc::new(Authority::default());
    let served = authority.clone();
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let Some(request) = read_fake_server_request(&mut stream) else {
                continue;
            };
            let asked = request.first_line.trim_end_matches(" HTTP/1.1").to_owned();
            if asked == "GET /health" {
                served.health_checks.fetch_add(1, SeqCst);
            }
            let (status, body) = match asked.as_str() {
                _ if served.away.load(SeqCst) => {
                    ("503 Service Unavailable", json!({"status":"unavailable"}))
                }
                "GET /health" => ("200 OK", json!({"status":"ok"})),
                "GET /v1/connectors" => ("200 OK", json!([])),
                "GET /v1/runtime/repos/token" => (
                    "409 Conflict",
                    json!({"error":{"code":"GITHUB_NOT_LOGGED_IN","message":"not logged in"}}),
                ),
                "POST /v1/runtime/claude/credentials" => (
                    "502 Bad Gateway",
                    json!({"error":{"code":"MADE_UP","message":"the login itself failed"}}),
                ),
                _ => ("404 Not Found", json!({"error":{"code":"NOT_FOUND"}})),
            };
            answer_fake_server_request(&mut stream, status, body.to_string());
        }
    });
    (url, authority)
}

impl MaintenanceFixture {
    /// `workspace`'s Pod, which holds its lease, asks for `route`.
    #[track_caller]
    fn pod_asks(&self, workspace: &Value, (method, path): (&str, &str)) -> (u16, Value) {
        self.as_pod(workspace, "lease/renew", json!({}));
        let token = format!(
            "target-token:{}:{}",
            workspace["namespace"].as_str().unwrap(),
            fs::read_to_string(self.file("expected-pod-uid")).unwrap()
        );
        let answer =
            request_with_token(&self.url, method, path, Some(&json!({})), Some(&token)).unwrap();
        (answer.status().as_u16(), answer.json().unwrap())
    }

    #[track_caller]
    fn turned_away(&self, workspace: &Value, route: (&str, &str)) {
        let (status, answer) = self.pod_asks(workspace, route);
        assert_eq!(status, 503, "{answer}");
        assert_eq!(answer["error"]["code"], "PROVIDER_AUTH_UNAVAILABLE");
    }
}

#[test]
fn only_whom_provider_auth_turned_away_is_told_once_that_it_is_back() {
    let (url, authority) = start_authority();
    let fixture = with_power_runner(start_maintenance_fixture_with_env(
        None,
        &[("ADM_PROVIDER_AUTH_URL", &url)],
    ));
    let [waiting, stopped, destroyed, quiet, pi] =
        ["waiting", "stopped", "destroyed", "quiet", "pi"]
            .map(|name| fixture.ready_workspace(workspace_spec(name)));
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.harness','claude') WHERE name!='pi'",
            [],
        )
        .unwrap();
    let id = |workspace: &Value| workspace["id"].as_str().unwrap().to_owned();
    fixture.as_pod(&quiet, "lease/renew", json!({}));

    // provider-auth is there and the login fails: its own reason, and no list.
    let (status, answer) = fixture.pod_asks(&waiting, LOGIN);
    assert_eq!(status, 502, "{answer}");
    assert_eq!(answer["error"]["message"], "the login itself failed");
    assert_eq!(authority.health_checks.load(SeqCst), 0);

    authority.away.store(true, SeqCst);
    fixture.turned_away(&pi, CONNECTORS);
    assert_eq!(authority.health_checks.load(SeqCst), 0);
    for workspace in [&waiting, &stopped, &destroyed] {
        fixture.turned_away(workspace, CONNECTORS);
        fixture.turned_away(workspace, LOGIN);
    }
    let stop = fixture.admitted("stop", &id(&stopped), json!({"force":true}));
    fixture.operation_reaches(&stop, "completed");
    let destroy = fixture.admitted("delete", &id(&destroyed), json!({}));
    fixture.operation_reaches(&destroy, "completed");
    let seen = authority.health_checks.load(SeqCst);
    wait_for(|| (authority.health_checks.load(SeqCst) > seen + 1).then_some(()));
    assert_eq!(fixture.lines("claude-logins"), [""; 0]);
    authority.away.store(false, SeqCst);
    wait_for(|| (!fixture.lines("claude-logins").is_empty()).then_some(()));

    // `waiting` was replaced since it was turned away: its next Pod boots by
    // itself. `quiet` is told, and by then all the others would have been too.
    authority.away.store(true, SeqCst);
    fixture.turned_away(&waiting, LOGIN);
    let stop = fixture.admitted("stop", &id(&waiting), json!({"force":true}));
    fixture.operation_reaches(&stop, "completed");
    fs::write(fixture.file("next-pod-uid"), NEXT_POD).unwrap();
    // A start asks provider-auth for the image pull login.
    authority.away.store(false, SeqCst);
    let start = fixture.admitted("start", &id(&waiting), json!({}));
    fixture.operation_reaches(&start, "completed");
    fixture.as_pod(&waiting, "lease/renew", json!({}));
    authority.away.store(true, SeqCst);
    fixture.turned_away(&quiet, LOGIN);
    authority.away.store(false, SeqCst);
    wait_for(|| (fixture.lines("claude-logins").len() > 1).then_some(()));
    assert_eq!(
        fixture.lines("claude-logins"),
        [id(&waiting), id(&quiet)],
        "{}",
        service_log(fixture.root.path())
    );

    // The list is empty, so nobody asks about provider-auth any more.
    wait_for(|| {
        let before = authority.health_checks.load(SeqCst);
        thread::sleep(Duration::from_millis(1500));
        (authority.health_checks.load(SeqCst) == before).then_some(())
    });
}
