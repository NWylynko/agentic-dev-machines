//! ADM-393 (piece 5d): the lifecycle admits only running coding `agy`
//! workspaces through `POST /v1/agy-gateway/admit`, enforces gateway/workspace
//! token separation, keeps the Google access token out of logs/DB/other routes,
//! and rechecks every gateway Pod on logout, login, stop, destroy and update.

use super::*;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

const RELEASE: &str = "v9.9.9";
const GATEWAY_TOKEN: &str = "agy-gateway-token";
const GATEWAY_POD_UID: &str = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const SECRET_ACCESS_TOKEN: &str = "ya29.super-secret-agy-google-access-token-do-not-leak";
const TOKEN_EXPIRES_MS: u64 = 1_893_456_000_000;
const AGY_POD_UID: &str = "5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f";

fn agy_spec(name: &str) -> Value {
    let mut spec = workspace_spec(name);
    spec["harness"] = "agy".into();
    spec
}

#[derive(Default)]
struct ProviderAuthState {
    mode: Mutex<ProviderMode>,
    last_refused_sha256: Mutex<Option<String>>,
    login_complete: Mutex<bool>,
}

#[derive(Clone, Default)]
enum ProviderMode {
    #[default]
    SignedIn,
    SignedOut,
    TransientRenewalTimeout,
    Cooldown,
    Unavailable,
}

fn start_agy_provider_auth(state: Arc<ProviderAuthState>) -> (String, u16, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let Some(req) = read_fake_server_request(&mut stream) else {
                continue;
            };
            let asked = req.first_line.trim_end_matches(" HTTP/1.1");
            if asked == "GET /shutdown" {
                answer_fake_server_request(&mut stream, "200 OK", "{}");
                break;
            }
            let (status, body) = match asked {
                "GET /health" => match *state.mode.lock().unwrap() {
                    ProviderMode::Unavailable => (
                        "503 Service Unavailable",
                        json!({"status": "unavailable"}).to_string(),
                    ),
                    _ => ("200 OK", json!({"status": "ok"}).to_string()),
                },
                "GET /v1/provider-auth/providers" => {
                    let agy_status = match *state.mode.lock().unwrap() {
                        ProviderMode::SignedOut => "unauthenticated",
                        _ => "authenticated",
                    };
                    (
                        "200 OK",
                        json!([
                            {"provider": "claude", "status": "authenticated"},
                            {"provider": "openai", "status": "authenticated"},
                            {"provider": "agy", "status": agy_status, "authTypes": ["oauth"]},
                        ])
                        .to_string(),
                    )
                }
                "POST /v1/agy/access-token" => {
                    let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_default();
                    *state.last_refused_sha256.lock().unwrap() =
                        parsed["refusedSha256"].as_str().map(str::to_owned);
                    match *state.mode.lock().unwrap() {
                        ProviderMode::SignedIn => (
                            "200 OK",
                            json!({
                                "accessToken": SECRET_ACCESS_TOKEN,
                                "expires": TOKEN_EXPIRES_MS,
                            })
                            .to_string(),
                        ),
                        ProviderMode::SignedOut => (
                            "401 Unauthorized",
                            json!({
                                "error": {
                                    "code": "PROVIDER_AUTH_REQUIRED",
                                    "message": "Google Antigravity is not logged in to this installation: run adm login agy",
                                }
                            })
                            .to_string(),
                        ),
                        ProviderMode::TransientRenewalTimeout => (
                            "400 Bad Request",
                            json!({
                                "error": {
                                    "code": "PROVIDER_AUTH_ERROR",
                                    "message": "agy usage timed out after 60 s; run adm login agy",
                                }
                            })
                            .to_string(),
                        ),
                        ProviderMode::Cooldown => (
                            "503 Service Unavailable",
                            json!({
                                "error": {
                                    "code": "AGY_RENEWAL_COOLDOWN",
                                    "message": "Google Antigravity access token was already renewed recently; try again shortly",
                                }
                            })
                            .to_string(),
                        ),
                        ProviderMode::Unavailable => (
                            "503 Service Unavailable",
                            json!({"status": "unavailable"}).to_string(),
                        ),
                    }
                }
                "POST /v1/provider-auth/logout" => {
                    let parsed: Value = serde_json::from_slice(&req.body).unwrap_or_default();
                    if parsed["provider"] == "agy" {
                        *state.mode.lock().unwrap() = ProviderMode::SignedOut;
                    }
                    ("200 OK", "{}".to_owned())
                }
                "POST /v1/provider-auth/login" => (
                    "202 Accepted",
                    json!({"operationId": "11111111-1111-4111-8111-111111111111"}).to_string(),
                ),
                "GET /v1/provider-auth/login/11111111-1111-4111-8111-111111111111/events" => {
                    if *state.login_complete.lock().unwrap() {
                        *state.mode.lock().unwrap() = ProviderMode::SignedIn;
                        (
                            "200 OK",
                            json!({"event": {"type": "complete"}, "done": true}).to_string(),
                        )
                    } else {
                        (
                            "200 OK",
                            json!({"event": {"type": "info", "message": "waiting"}, "done": false})
                                .to_string(),
                        )
                    }
                }
                _ => contract::authority(&req.first_line, &req.body),
            };
            answer_fake_server_request(&mut stream, status, body);
        }
    });
    (format!("http://127.0.0.1:{port}"), port, server)
}

fn agy_pod_token(workspace: &Value, uid: &str) -> String {
    format!(
        "agy-pod-token:{}:{uid}",
        workspace["namespace"].as_str().unwrap()
    )
}

fn admit(fixture: &MaintenanceFixture, token: &str, body: &Value) -> (u16, Value) {
    fixture.with_token(token, "POST", "/v1/agy-gateway/admit", body)
}

fn assert_plain_403(label: &str, (status, answer): (u16, Value), forbidden_words: &[&str]) {
    assert_eq!(status, 403, "{label}: expected 403, got {status}: {answer}");
    let text = answer.to_string();
    assert!(
        !text.contains(SECRET_ACCESS_TOKEN),
        "{label}: leaked access token: {text}"
    );
    for word in forbidden_words {
        assert!(
            !text.contains(word),
            "{label}: 403 message must not mention {word:?}: {text}"
        );
    }
}

#[test]
fn agy_gateway_admits_running_agy_coding_workspace_and_checks_every_condition() {
    let provider_state = Arc::new(ProviderAuthState::default());
    let (authority, authority_port, authority_server) =
        start_agy_provider_auth(Arc::clone(&provider_state));
    let fixture = start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
        ],
    );

    let agy_ws = fixture.ready_workspace(agy_spec("agy-worker"));
    let agy_id = agy_ws["id"].as_str().unwrap().to_owned();
    let agy_ns = agy_ws["namespace"].as_str().unwrap().to_owned();
    let agy_lifecycle_token = fixture.leased_pod_token(&agy_ws);
    let agy_gw_pod_token = agy_pod_token(&agy_ws, AGY_POD_UID);

    let pi_ws = fixture.ready_workspace(workspace_spec("pi-worker"));
    let pi_ns = pi_ws["namespace"].as_str().unwrap().to_owned();
    let _pi_lifecycle_token = fixture.leased_pod_token(&pi_ws);

    let mut claude_spec = workspace_spec("claude-worker");
    claude_spec["harness"] = "claude".into();
    let claude_ws = fixture.ready_workspace(claude_spec);
    let _claude_lifecycle_token = fixture.leased_pod_token(&claude_ws);

    let bot_ws = fixture.bot("boss-bot");
    let bot_id = bot_ws["id"].as_str().unwrap().to_owned();
    let _bot_lifecycle_token = fixture.leased_pod_token(&bot_ws);

    let other_names = [
        "pi-worker",
        pi_ns.as_str(),
        "claude-worker",
        "boss-bot",
        bot_id.as_str(),
    ];

    // 1. Happy path: running coding agy workspace is admitted and gets the token.
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 200, "happy path: {answer}");
    assert_eq!(
        answer,
        json!({
            "workspace": agy_id,
            "accessToken": SECRET_ACCESS_TOKEN,
            "expires": TOKEN_EXPIRES_MS,
        })
    );

    // refusedSha256 is passed on to provider-auth.
    let refused_hash = "a".repeat(64);
    let (status, answer) = admit(
        &fixture,
        GATEWAY_TOKEN,
        &json!({"token": agy_gw_pod_token, "refusedSha256": refused_hash}),
    );
    assert_eq!(status, 200, "refusedSha256: {answer}");
    assert_eq!(
        provider_state
            .last_refused_sha256
            .lock()
            .unwrap()
            .as_deref(),
        Some(refused_hash.as_str())
    );

    // 2. Provider-auth states: 401 -> 403 AGY_NOT_SIGNED_IN; 400 timeout/cooldown/away -> 503.
    *provider_state.mode.lock().unwrap() = ProviderMode::SignedOut;
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 403, "not signed in: {answer}");
    assert_eq!(answer["error"]["code"], "AGY_NOT_SIGNED_IN", "{answer}");
    assert_eq!(
        answer["error"]["message"], "ADM is not signed in to Google: run adm login agy",
        "{answer}"
    );

    *provider_state.mode.lock().unwrap() = ProviderMode::TransientRenewalTimeout;
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 503, "transient renewal timeout (400): {answer}");

    *provider_state.mode.lock().unwrap() = ProviderMode::Cooldown;
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 503, "renewal pause: {answer}");

    *provider_state.mode.lock().unwrap() = ProviderMode::Unavailable;
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 503, "provider-auth away: {answer}");

    *provider_state.mode.lock().unwrap() = ProviderMode::SignedIn;

    // 3. Each condition in #3 on its own.
    // 3a. Another harness (pi, claude).
    assert_plain_403(
        "pi harness",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": agy_pod_token(&pi_ws, AGY_POD_UID)}),
        ),
        &other_names,
    );
    assert_plain_403(
        "claude harness",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": agy_pod_token(&claude_ws, AGY_POD_UID)}),
        ),
        &other_names,
    );

    // 3b. A bot (even if its harness in DB were agy, role != coding still refuses it).
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.harness','agy') WHERE id=?1",
            [&bot_id],
        )
        .unwrap();
    assert_plain_403(
        "bot role",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": agy_pod_token(&bot_ws, AGY_POD_UID)}),
        ),
        &other_names,
    );

    // 3c. Wrong ServiceAccount in the agy workspace's own namespace.
    assert_plain_403(
        "wrong service account",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": format!("agy-pod-token:{agy_ns}:default:{AGY_POD_UID}")}),
        ),
        &other_names,
    );

    // 3d. Another workspace's namespace / foreign namespace.
    assert_plain_403(
        "another workspace's namespace",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": format!("agy-pod-token:{pi_ns}:{AGY_POD_UID}")}),
        ),
        &other_names,
    );
    assert_plain_403(
        "foreign namespace",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": format!("agy-pod-token:adm-foreign:{AGY_POD_UID}")}),
        ),
        &other_names,
    );

    // 3e. A Pod that isn't the current one (different UID in agy workspace's namespace).
    assert_plain_403(
        "not current pod UID",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": agy_pod_token(&agy_ws, "00000000-0000-4000-8000-000000000099")}),
        ),
        &other_names,
    );

    // 3f. Current Pod is being deleted (deletionTimestamp set), even though the token was cached!
    fs::write(fixture.file(&format!("pod-ending-{agy_ns}")), "1").unwrap();
    assert_plain_403(
        "pod being deleted",
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token})),
        &other_names,
    );
    fs::remove_file(fixture.file(&format!("pod-ending-{agy_ns}"))).unwrap();

    // 3g. Wrong audience: workspace's own adm-lifecycle token (already cached by leased_pod_token + a pod route!).
    let (status, _) = fixture.with_token(
        &agy_lifecycle_token,
        "GET",
        "/v1/runtime/agents-file",
        &Value::Null,
    );
    assert_eq!(status, 200, "warm adm-lifecycle token cache");
    assert_plain_403(
        "wrong audience (adm-lifecycle token in admit body)",
        admit(
            &fixture,
            GATEWAY_TOKEN,
            &json!({"token": agy_lifecycle_token}),
        ),
        &other_names,
    );

    // 3h. Workspace phase: stopping without stop_scaling is still admitted while
    // draining a turn; stopping with stop_scaling, stopped, deleting, and failed are refused.
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET phase='stopping', spec=json_set(spec,'$.phase','stopping','$.stop_scaling',json('false')) WHERE id=?1",
            [&agy_id],
        )
        .unwrap();
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 200, "stopping while draining: {answer}");

    fixture
        .database()
        .execute(
            "UPDATE workspaces SET phase='stopping', spec=json_set(spec,'$.phase','stopping','$.stop_scaling',json('true')) WHERE id=?1",
            [&agy_id],
        )
        .unwrap();
    assert_plain_403(
        "stopping with stop_scaling",
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token})),
        &other_names,
    );

    for phase in ["stopped", "deleting", "failed"] {
        fixture
            .database()
            .execute(
                "UPDATE workspaces SET phase=?1, spec=json_set(spec,'$.phase',?1,'$.stop_scaling',json('false')) WHERE id=?2",
                rusqlite::params![phase, agy_id],
            )
            .unwrap();
        assert_plain_403(
            &format!("phase {phase}"),
            admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token})),
            &other_names,
        );
    }
    // Restore ready phase and confirm admission works again.
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET phase='ready', spec=json_set(spec,'$.phase','ready','$.stop_scaling',json('false')) WHERE id=?1",
            [&agy_id],
        )
        .unwrap();
    let (status, _) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 200, "restored to ready");

    // 4. Access token secrecy: check log, database, and answers to every other route.
    let log = service_log(fixture.root.path());
    assert!(
        !log.contains(SECRET_ACCESS_TOKEN),
        "access token appeared in lifecycle log"
    );
    for db_name in [
        "state/workspaces.sqlite",
        "state/workspaces.sqlite-wal",
        "state/workspaces.sqlite-shm",
    ] {
        if let Ok(bytes) = fs::read(fixture.root.path().join(db_name)) {
            assert!(
                !String::from_utf8_lossy(&bytes).contains(SECRET_ACCESS_TOKEN),
                "access token appeared in {db_name}"
            );
        }
    }
    for (method, path, body) in contract::ROUTES {
        if *path == "/v1/agy-gateway/admit" {
            continue;
        }
        let filled = path
            .replace("{alpha}", &agy_id)
            .replace("{boss}", &bot_id)
            .replace("{nowhere}", "00000000-0000-4000-8000-000000000001");
        let body = if body.is_empty() {
            None
        } else {
            Some(serde_json::from_str::<Value>(body).unwrap())
        };
        let (_, op_ans) = fixture.admin(method, &filled, body.as_ref());
        assert!(
            !op_ans.to_string().contains(SECRET_ACCESS_TOKEN),
            "access token leaked on operator {method} {filled}: {op_ans}"
        );
        let (_, pod_ans) = fixture.with_token(
            &agy_lifecycle_token,
            method,
            &filled,
            body.as_ref().unwrap_or(&Value::Null),
        );
        assert!(
            !pod_ans.to_string().contains(SECRET_ACCESS_TOKEN),
            "access token leaked on pod {method} {filled}: {pod_ans}"
        );
    }

    // 3i. Lost lifecycle fence (both store fence and Kubernetes Lease).
    fixture
        .database()
        .execute(
            "UPDATE lifecycle_owner SET fencing_token=fencing_token+1 WHERE singleton=1",
            [],
        )
        .unwrap();
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 503, "stale store fence: {answer}");
    assert_eq!(answer["error"]["code"], "LIFECYCLE_UNAVAILABLE", "{answer}");
    fixture
        .database()
        .execute(
            "UPDATE lifecycle_owner SET fencing_token=fencing_token-1 WHERE singleton=1",
            [],
        )
        .unwrap();

    let lease_path = fixture.root.path().join("lease.json");
    let mut taken: Value = serde_json::from_slice(&fs::read(&lease_path).unwrap()).unwrap();
    taken["spec"]["holderIdentity"] = "another-owner".into();
    fs::write(&lease_path, serde_json::to_vec(&taken).unwrap()).unwrap();
    wait_for(|| {
        (request(&fixture.url, "GET", "/health", None).ok()?.status() == 503).then_some(())
    });
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": agy_gw_pod_token}));
    assert_eq!(status, 503, "lost Kubernetes Lease: {answer}");
    assert_eq!(answer["error"]["code"], "LIFECYCLE_UNAVAILABLE", "{answer}");

    stop_http_stub(authority_port, authority_server);
}

#[test]
fn agy_gateway_and_workspace_tokens_open_only_their_own_routes() {
    let provider_state = Arc::new(ProviderAuthState::default());
    let (authority, authority_port, authority_server) =
        start_agy_provider_auth(Arc::clone(&provider_state));
    let fixture = start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
        ],
    );

    let agy_ws = fixture.ready_workspace(agy_spec("agy-only"));
    let agy_id = agy_ws["id"].as_str().unwrap().to_owned();
    let agy_lifecycle_token = fixture.leased_pod_token(&agy_ws);
    let agy_gw_pod_token = agy_pod_token(&agy_ws, AGY_POD_UID);

    let bot_ws = fixture.bot("bot-only");
    let bot_id = bot_ws["id"].as_str().unwrap().to_owned();
    let _bot_token = fixture.leased_pod_token(&bot_ws);

    // Mint a real bot key and maker key so we test them against /v1/agy-gateway/admit.
    let (status, bot_key_resp) = fixture.admin(
        "POST",
        &format!("/v1/workspaces/{bot_id}/bot-key"),
        Some(&json!({})),
    );
    assert_eq!(status, 201, "{bot_key_resp}");
    let bot_key = bot_key_resp["key"].as_str().unwrap().to_owned();

    let (status, maker_key_resp) = fixture.admin(
        "POST",
        "/v1/bot-maker-keys",
        Some(&json!({
            "name": "test-maker",
            "connectorUrl": "https://maker.example/mcp/",
            "maxBots": 5,
        })),
    );
    assert_eq!(status, 201, "{maker_key_resp}");
    let maker_key = maker_key_resp["key"].as_str().unwrap().to_owned();

    // Warm up the cache for BOTH the gateway token and the agy-pod token.
    let valid_body = json!({"token": agy_gw_pod_token});
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &valid_body);
    assert_eq!(status, 200, "warm gateway & agy-pod cache: {answer}");

    // 1. Wrong callers on POST /v1/agy-gateway/admit.
    let (status, answer) = fixture.admin("POST", "/v1/agy-gateway/admit", Some(&valid_body));
    assert_eq!(status, 401, "operator on admit: {answer}");

    for (label, key) in [("bot key", &bot_key), ("maker key", &maker_key)] {
        let (status, answer) = admit(&fixture, key, &valid_body);
        assert_eq!(status, 401, "{label} on admit: {answer}");
    }

    for (label, wrong_bearer) in [
        (
            "workspace adm-lifecycle token",
            agy_lifecycle_token.as_str(),
        ),
        ("workspace adm-agy-gateway token", agy_gw_pod_token.as_str()),
        (
            "gateway SA in wrong namespace",
            "agy-gateway-token:other-ns:adm-agy-gateway:adm-lifecycle:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        ),
        (
            "wrong SA in adm-system",
            "agy-gateway-token:adm-system:adm-lifecycle:adm-lifecycle:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        ),
        (
            "gateway token with wrong audience",
            "agy-gateway-token:adm-system:adm-agy-gateway:adm-agy-gateway:9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
        ),
        (
            "gateway token not bound to a Pod",
            "agy-gateway-token:adm-system:adm-agy-gateway:adm-lifecycle:",
        ),
    ] {
        let (status, answer) = admit(&fixture, wrong_bearer, &valid_body);
        assert_eq!(status, 403, "{label} on admit: {answer}");
    }

    // 2. Neither the gateway token nor the workspace's adm-agy-gateway token opens ANY other route.
    for (token_label, token) in [
        ("gateway token", GATEWAY_TOKEN),
        ("workspace adm-agy-gateway token", agy_gw_pod_token.as_str()),
    ] {
        // Every `pod` / `pod_without_control` / `pod_as_sent` route, called with a valid
        // payload so none stops early at 400 body validation before hitting auth.
        let holder_uid = if token == GATEWAY_TOKEN {
            GATEWAY_POD_UID
        } else {
            AGY_POD_UID
        };
        let pod_calls: Vec<(&str, &str, String, Value)> = vec![
            (
                "POST",
                "/v1/provider-auth/resolve",
                "/v1/provider-auth/resolve".into(),
                json!({"provider": "openai"}),
            ),
            (
                "POST",
                "/v1/provider-auth/catalog",
                "/v1/provider-auth/catalog".into(),
                json!({}),
            ),
            (
                "POST",
                "/v1/runtime/claude/credentials",
                "/v1/runtime/claude/credentials".into(),
                json!({}),
            ),
            (
                "POST",
                "/v1/runtime/connectors/catalog",
                "/v1/runtime/connectors/catalog".into(),
                json!({}),
            ),
            (
                "POST",
                "/v1/runtime/connectors/token",
                "/v1/runtime/connectors/token".into(),
                json!({"name": "linear"}),
            ),
            (
                "GET",
                "/v1/runtime/agents-file",
                "/v1/runtime/agents-file".into(),
                Value::Null,
            ),
            (
                "GET",
                "/v1/runtime/infisical/token",
                "/v1/runtime/infisical/token".into(),
                Value::Null,
            ),
            (
                "GET",
                "/v1/runtime/repos/token",
                "/v1/runtime/repos/token".into(),
                Value::Null,
            ),
            (
                "POST",
                "/v1/runtime/repos/rejected",
                "/v1/runtime/repos/rejected".into(),
                json!({}),
            ),
            (
                "GET",
                "/v1/runtime/repos/registry",
                "/v1/runtime/repos/registry".into(),
                Value::Null,
            ),
            (
                "POST",
                "/v1/runtime/repos/opened/example/app",
                "/v1/runtime/repos/opened/example/app".into(),
                json!({}),
            ),
            (
                "GET",
                "/v1/runtime/workspaces",
                "/v1/runtime/workspaces".into(),
                Value::Null,
            ),
            (
                "GET",
                "/v1/runtime/bots",
                "/v1/runtime/bots".into(),
                Value::Null,
            ),
            (
                "POST",
                "/v1/runtime/operations",
                "/v1/runtime/operations".into(),
                json!({
                    "operationId": uuid::Uuid::new_v4().to_string(),
                    "kind": "delete",
                    "workspaceId": agy_id,
                }),
            ),
            (
                "GET",
                "/v1/runtime/operations/{nowhere}",
                "/v1/runtime/operations/00000000-0000-4000-8000-000000000001".into(),
                Value::Null,
            ),
            (
                "POST",
                "/v1/workspaces/{boss}/runtime/message",
                format!("/v1/workspaces/{bot_id}/runtime/message"),
                json!({"text": "hi", "requestId": "req-1"}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/adopt",
                format!("/v1/workspaces/{agy_id}/runtime/adopt"),
                json!({}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/authorize",
                format!("/v1/workspaces/{agy_id}/runtime/authorize"),
                json!({"action": "read"}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/lease",
                format!("/v1/workspaces/{agy_id}/runtime/lease"),
                json!({"holder": holder_uid}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/lease/renew",
                format!("/v1/workspaces/{agy_id}/runtime/lease/renew"),
                json!({"holder": holder_uid, "fencingToken": 1}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/lease/ack",
                format!("/v1/workspaces/{agy_id}/runtime/lease/ack"),
                json!({
                    "holder": holder_uid,
                    "fencingToken": 1,
                    "maintenanceId": "00000000-0000-4000-8000-000000000001",
                    "expiresAt": 1,
                }),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/check",
                format!("/v1/workspaces/{agy_id}/runtime/check"),
                json!({"holder": holder_uid, "fencingToken": 1}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/idle-stop",
                format!("/v1/workspaces/{agy_id}/runtime/idle-stop"),
                json!({"holder": holder_uid, "fencingToken": 1, "idleSeconds": 1}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/activity",
                format!("/v1/workspaces/{agy_id}/runtime/activity"),
                json!({
                    "holder": holder_uid,
                    "fencingToken": 1,
                    "reportId": "00000000-0000-4000-8000-000000000001",
                    "state": "idle",
                    "agoMs": 0,
                }),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/token-use",
                format!("/v1/workspaces/{agy_id}/runtime/token-use"),
                json!({"holder": holder_uid, "fencingToken": 1, "requests": []}),
            ),
            (
                "POST",
                "/v1/workspaces/{alpha}/runtime/prompt-taken",
                format!("/v1/workspaces/{agy_id}/runtime/prompt-taken"),
                json!({"holder": holder_uid, "fencingToken": 1, "refusedPrompt": 1}),
            ),
        ];
        for (method, _, path, body) in &pod_calls {
            let (status, answer) = fixture.with_token(token, method, path, body);
            assert_eq!(
                status, 403,
                "{token_label} must get 403 on pod route {method} {path}, got {status}: {answer}"
            );
        }
        // Every remaining route in contract::ROUTES (operator, bot-key, maker-key) must answer 401.
        for (method, path, body) in contract::ROUTES {
            if *path == "/health"
                || *path == "/v1/agy-gateway/admit"
                || pod_calls
                    .iter()
                    .any(|(m, template, _, _)| m == method && template == path)
            {
                continue;
            }
            let filled = path
                .replace("{alpha}", &agy_id)
                .replace("{boss}", &bot_id)
                .replace("{nowhere}", "00000000-0000-4000-8000-000000000001");
            let body = if body.is_empty() {
                Value::Null
            } else {
                serde_json::from_str(body).unwrap()
            };
            let (status, answer) = fixture.with_token(token, method, &filled, &body);
            assert_eq!(
                status, 401,
                "{token_label} must get 401 on non-pod route {method} {filled}, got {status}: {answer}"
            );
        }
    }

    stop_http_stub(authority_port, authority_server);
}

#[derive(Clone)]
enum GatewayMode {
    Ok,
    FailOnceThenOk(Arc<AtomicUsize>),
    Hang,
}

fn bind_gateway_pair() -> (TcpListener, TcpListener, u16) {
    loop {
        let a = TcpListener::bind("127.0.0.2:0").unwrap();
        let port = a.local_addr().unwrap().port();
        if let Ok(b) = TcpListener::bind(("127.0.0.3", port)) {
            return (a, b, port);
        }
    }
}

fn start_fake_gateway(
    listener: TcpListener,
    mode: Arc<Mutex<GatewayMode>>,
    hits: Arc<AtomicUsize>,
    admit_on_recheck: Arc<Mutex<Option<(String, String)>>>,
    admit_statuses: Arc<Mutex<Vec<u16>>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let Some(req) = read_fake_server_request(&mut stream) else {
                continue;
            };
            if req.first_line.starts_with("GET /shutdown ") {
                answer_fake_server_request(&mut stream, "200 OK", "{}");
                break;
            }
            assert!(
                req.first_line.starts_with("POST /v1/recheck "),
                "unexpected gateway control request: {}",
                req.first_line
            );
            let current_mode = mode.lock().unwrap().clone();
            match current_mode {
                GatewayMode::Hang => {
                    hits.fetch_add(1, Ordering::SeqCst);
                    // Hold connection open without answering until client gives up.
                    thread::spawn(move || {
                        use std::io::Read;
                        let mut buf = [0u8; 64];
                        while stream.read(&mut buf).is_ok_and(|n| n > 0) {}
                    });
                }
                GatewayMode::FailOnceThenOk(attempts) => {
                    let n = attempts.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        answer_fake_server_request(
                            &mut stream,
                            "503 Service Unavailable",
                            r#"{"error":{"code":"AGY_LIFECYCLE_UNAVAILABLE"}}"#,
                        );
                    } else {
                        answer_fake_server_request(&mut stream, "200 OK", "{}");
                    }
                    hits.fetch_add(1, Ordering::SeqCst);
                }
                GatewayMode::Ok => {
                    if let Some((lifecycle_url, pod_token)) =
                        admit_on_recheck.lock().unwrap().clone()
                    {
                        let resp = request_with_token(
                            &lifecycle_url,
                            "POST",
                            "/v1/agy-gateway/admit",
                            Some(&json!({"token": pod_token})),
                            Some(GATEWAY_TOKEN),
                        )
                        .unwrap();
                        admit_statuses.lock().unwrap().push(resp.status().as_u16());
                    }
                    answer_fake_server_request(&mut stream, "200 OK", "{}");
                    hits.fetch_add(1, Ordering::SeqCst);
                }
            }
        }
    })
}

#[test]
fn agy_gateway_rechecks_all_gateway_pods_on_logout_login_stop_destroy_and_update() {
    let provider_state = Arc::new(ProviderAuthState::default());
    let (authority, authority_port, authority_server) =
        start_agy_provider_auth(Arc::clone(&provider_state));

    let (listener_live, listener_deleting, gw_port) = bind_gateway_pair();
    let gw_port_str = gw_port.to_string();

    let live_mode = Arc::new(Mutex::new(GatewayMode::Ok));
    let deleting_mode = Arc::new(Mutex::new(GatewayMode::Ok));
    let live_hits = Arc::new(AtomicUsize::new(0));
    let deleting_hits = Arc::new(AtomicUsize::new(0));
    let admit_on_recheck = Arc::new(Mutex::new(None));
    let admit_statuses = Arc::new(Mutex::new(Vec::new()));

    let live_server = start_fake_gateway(
        listener_live,
        Arc::clone(&live_mode),
        Arc::clone(&live_hits),
        Arc::clone(&admit_on_recheck),
        Arc::clone(&admit_statuses),
    );
    let deleting_server = start_fake_gateway(
        listener_deleting,
        Arc::clone(&deleting_mode),
        Arc::clone(&deleting_hits),
        Arc::clone(&admit_on_recheck),
        Arc::clone(&admit_statuses),
    );

    let fixture = with_power_runner(start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
            ("ADM_AGY_GATEWAY_CONTROL_PORT", &gw_port_str),
        ],
    ));

    // Two gateway Pods in adm-system: one live (127.0.0.2), one being deleted (127.0.0.3).
    fs::write(
        fixture.file("gateway-pods.json"),
        json!([
            {
                "kind": "Pod",
                "metadata": {
                    "name": "adm-agy-gateway-live",
                    "namespace": "adm-system",
                    "uid": "11111111-1111-4111-8111-111111111101",
                    "labels": {"app.kubernetes.io/name": "adm-agy-gateway"}
                },
                "status": {"phase": "Running", "podIP": "127.0.0.2"}
            },
            {
                "kind": "Pod",
                "metadata": {
                    "name": "adm-agy-gateway-terminating",
                    "namespace": "adm-system",
                    "uid": "11111111-1111-4111-8111-111111111102",
                    "deletionTimestamp": "2026-12-31T00:00:00Z",
                    "labels": {"app.kubernetes.io/name": "adm-agy-gateway"}
                },
                "status": {"phase": "Running", "podIP": "127.0.0.3"}
            }
        ])
        .to_string(),
    )
    .unwrap();

    let wait_hits = |min_live: usize, min_deleting: usize| {
        wait_for(|| {
            (live_hits.load(Ordering::SeqCst) >= min_live
                && deleting_hits.load(Ordering::SeqCst) >= min_deleting)
                .then_some(())
        });
    };

    // 1. Recheck on `adm logout agy` (with 503 retry on the deleting Pod!).
    *deleting_mode.lock().unwrap() = GatewayMode::FailOnceThenOk(Arc::new(AtomicUsize::new(0)));
    let (status, answer) = fixture.admin(
        "POST",
        "/v1/provider-auth/logout",
        Some(&json!({"provider": "agy"})),
    );
    assert_eq!(status, 200, "logout agy: {answer}");
    // Live Pod gets 1 hit, deleting Pod gets 2 hits (503 then 1 s retry -> 200).
    wait_hits(1, 2);
    *deleting_mode.lock().unwrap() = GatewayMode::Ok;

    // 2. Recheck on new `adm login agy`.
    let before_live = live_hits.load(Ordering::SeqCst);
    let before_del = deleting_hits.load(Ordering::SeqCst);
    let (status, started) = fixture.admin(
        "POST",
        "/v1/provider-auth/login",
        Some(&json!({"provider": "agy", "type": "oauth"})),
    );
    assert_eq!(status, 202, "login start: {started}");
    let op = started["operationId"].as_str().unwrap();
    // Non-terminal event does not recheck yet.
    let (status, _) = fixture.admin("GET", &format!("/v1/provider-auth/login/{op}/events"), None);
    assert_eq!(status, 200);
    assert_eq!(live_hits.load(Ordering::SeqCst), before_live);
    // Complete event triggers recheck on both Pods.
    *provider_state.login_complete.lock().unwrap() = true;
    let (status, _) = fixture.admin("GET", &format!("/v1/provider-auth/login/{op}/events"), None);
    assert_eq!(status, 200);
    wait_hits(before_live + 1, before_del + 1);

    // 3. Recheck on `stop` of an agy workspace: workspace must ALREADY count as not running!
    let ws_stop = fixture.ready_workspace(agy_spec("agy-to-stop"));
    let ws_stop_id = ws_stop["id"].as_str().unwrap().to_owned();
    let _ = fixture.leased_pod_token(&ws_stop);
    let ws_stop_token = agy_pod_token(&ws_stop, AGY_POD_UID);
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_stop_token})).0,
        200
    );

    *admit_on_recheck.lock().unwrap() = Some((fixture.url.clone(), ws_stop_token.clone()));
    admit_statuses.lock().unwrap().clear();
    let before_live = live_hits.load(Ordering::SeqCst);
    let before_del = deleting_hits.load(Ordering::SeqCst);
    let stop_op = fixture.admitted("stop", &ws_stop_id, json!({"force": true}));
    fixture.operation_reaches(&stop_op, "completed");
    wait_hits(before_live + 1, before_del + 1);
    let seen_statuses = admit_statuses.lock().unwrap().clone();
    assert!(
        seen_statuses.len() >= 2 && seen_statuses.iter().all(|&s| s == 403),
        "when stop recheck arrives, workspace must already be refused (403), got {seen_statuses:?}"
    );
    *admit_on_recheck.lock().unwrap() = None;

    // 4. Recheck when an agy workspace loses its Pod to an update:
    // its old Pod is already refused when the recheck arrives!
    let ws_update = fixture.ready_workspace(agy_spec("agy-to-update"));
    let ws_update_id = ws_update["id"].as_str().unwrap().to_owned();
    let _ = fixture.leased_pod_token(&ws_update);
    let ws_update_token = agy_pod_token(&ws_update, AGY_POD_UID);
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_update_token})).0,
        200
    );

    *admit_on_recheck.lock().unwrap() = Some((fixture.url.clone(), ws_update_token.clone()));
    admit_statuses.lock().unwrap().clear();
    let before_live = live_hits.load(Ordering::SeqCst);
    let before_del = deleting_hits.load(Ordering::SeqCst);
    fs::write(fixture.file("hold-apply"), "yes").unwrap();
    let _update_op = fixture.admitted(
        "update",
        &ws_update_id,
        json!({"image": "ghcr.io/example/adm-code:v9.9.10"}),
    );
    wait_hits(before_live + 1, before_del + 1);
    let seen_statuses = admit_statuses.lock().unwrap().clone();
    assert!(
        seen_statuses.len() >= 2 && seen_statuses.iter().all(|&s| s == 403),
        "when update recheck arrives, old Pod must already be refused (403), got {seen_statuses:?}"
    );
    fs::write(fixture.file("apply-release"), "yes").unwrap();
    fs::remove_file(fixture.file("hold-apply")).unwrap();
    *admit_on_recheck.lock().unwrap() = None;

    // 5. Recheck on `destroy` of an agy workspace, with one gateway Pod hanging forever:
    // destroy must NOT be delayed, and the answering Pod still gets rechecked with 403!
    let ws_destroy = fixture.ready_workspace(agy_spec("agy-to-destroy"));
    let ws_destroy_id = ws_destroy["id"].as_str().unwrap().to_owned();
    let _ = fixture.leased_pod_token(&ws_destroy);
    let ws_destroy_token = agy_pod_token(&ws_destroy, AGY_POD_UID);
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_destroy_token})).0,
        200
    );

    *deleting_mode.lock().unwrap() = GatewayMode::Hang;
    *admit_on_recheck.lock().unwrap() = Some((fixture.url.clone(), ws_destroy_token.clone()));
    admit_statuses.lock().unwrap().clear();
    let before_live = live_hits.load(Ordering::SeqCst);
    let before_del = deleting_hits.load(Ordering::SeqCst);

    let destroy_started = Instant::now();
    let del_op = fixture.admitted("delete", &ws_destroy_id, json!({}));
    fixture.operation_reaches(&del_op, "completed");
    let destroy_elapsed = destroy_started.elapsed();
    assert!(
        destroy_elapsed < Duration::from_secs(5),
        "hanging gateway Pod delayed destroy: {destroy_elapsed:?}"
    );

    // Both Pods received the attempt; the answering Pod saw 403 immediately.
    wait_hits(before_live + 1, before_del + 1);
    let seen_statuses = admit_statuses.lock().unwrap().clone();
    assert!(
        !seen_statuses.is_empty() && seen_statuses.iter().all(|&s| s == 403),
        "when destroy recheck arrives, workspace must already be refused (403), got {seen_statuses:?}"
    );

    // Shut down fake servers cleanly.
    let _ = reqwest::blocking::get(format!("http://127.0.0.2:{gw_port}/shutdown"));
    let _ = reqwest::blocking::get(format!("http://127.0.0.3:{gw_port}/shutdown"));
    live_server.join().unwrap();
    deleting_server.join().unwrap();
    stop_http_stub(authority_port, authority_server);
}

#[test]
fn agy_gateway_keeps_admitting_while_stop_drains_and_on_cancelled_idle_stop() {
    let provider_state = Arc::new(ProviderAuthState::default());
    let (authority, authority_port, authority_server) =
        start_agy_provider_auth(Arc::clone(&provider_state));

    let (listener_live, listener_deleting, gw_port) = bind_gateway_pair();
    let gw_port_str = gw_port.to_string();

    let live_mode = Arc::new(Mutex::new(GatewayMode::Ok));
    let deleting_mode = Arc::new(Mutex::new(GatewayMode::Ok));
    let live_hits = Arc::new(AtomicUsize::new(0));
    let deleting_hits = Arc::new(AtomicUsize::new(0));
    let admit_on_recheck = Arc::new(Mutex::new(None));
    let admit_statuses = Arc::new(Mutex::new(Vec::new()));

    let live_server = start_fake_gateway(
        listener_live,
        Arc::clone(&live_mode),
        Arc::clone(&live_hits),
        Arc::clone(&admit_on_recheck),
        Arc::clone(&admit_statuses),
    );
    let deleting_server = start_fake_gateway(
        listener_deleting,
        Arc::clone(&deleting_mode),
        Arc::clone(&deleting_hits),
        Arc::clone(&admit_on_recheck),
        Arc::clone(&admit_statuses),
    );

    let fixture = with_power_runner(start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
            ("ADM_AGY_GATEWAY_CONTROL_PORT", &gw_port_str),
        ],
    ));

    fs::write(
        fixture.file("gateway-pods.json"),
        json!([
            {
                "kind": "Pod",
                "metadata": {
                    "name": "adm-agy-gateway-live",
                    "namespace": "adm-system",
                    "uid": "22222222-2222-4222-8222-222222222201",
                    "labels": {"app.kubernetes.io/name": "adm-agy-gateway"}
                },
                "status": {"phase": "Running", "podIP": "127.0.0.2"}
            },
            {
                "kind": "Pod",
                "metadata": {
                    "name": "adm-agy-gateway-terminating",
                    "namespace": "adm-system",
                    "uid": "22222222-2222-4222-8222-222222222202",
                    "deletionTimestamp": "2026-12-31T00:00:00Z",
                    "labels": {"app.kubernetes.io/name": "adm-agy-gateway"}
                },
                "status": {"phase": "Running", "podIP": "127.0.0.3"}
            }
        ])
        .to_string(),
    )
    .unwrap();

    // 1. Normal stop during a turn: admission keeps saying 200 and no recheck goes out
    // while draining; once scaling down starts, recheck goes out and admission says 403.
    let ws = fixture.ready_workspace(agy_spec("agy-draining"));
    let ws_id = ws["id"].as_str().unwrap().to_owned();
    let _ws_lifecycle_token = fixture.leased_pod_token(&ws);
    let ws_gw_token = agy_pod_token(&ws, AGY_POD_UID);
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_gw_token})).0,
        200
    );

    fs::write(fixture.file(&format!("busy-{ws_id}")), "running turn").unwrap();
    let stop_op = fixture.admitted("stop", &ws_id, json!({"force": false}));
    wait_for(|| {
        fixture
            .lines("drains")
            .iter()
            .any(|line| line == &format!("{ws_id} begin"))
            .then_some(())
    });

    // While draining: workspace is in phase `stopping`, no recheck has fired, and calls still succeed.
    assert_eq!(fixture.record(&ws_id)["phase"], "stopping");
    assert_eq!(
        live_hits.load(Ordering::SeqCst),
        0,
        "stop must not recheck gateway while a turn is draining"
    );
    assert_eq!(
        deleting_hits.load(Ordering::SeqCst),
        0,
        "stop must not recheck deleting gateway while a turn is draining"
    );
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_gw_token}));
    assert_eq!(
        status, 200,
        "gateway must keep admitting while stop drains a turn: {answer}"
    );

    // Finish the turn: stop enters scaling down, sends recheck, and refuses new/rechecked calls.
    *admit_on_recheck.lock().unwrap() = Some((fixture.url.clone(), ws_gw_token.clone()));
    admit_statuses.lock().unwrap().clear();
    fs::remove_file(fixture.file(&format!("busy-{ws_id}"))).unwrap();
    fixture.operation_reaches(&stop_op, "completed");
    wait_for(|| {
        (live_hits.load(Ordering::SeqCst) >= 1 && deleting_hits.load(Ordering::SeqCst) >= 1)
            .then_some(())
    });
    let seen = admit_statuses.lock().unwrap().clone();
    assert!(
        seen.len() >= 2 && seen.iter().all(|&s| s == 403),
        "when stop enters scaling down, recheck must see 403, got {seen:?}"
    );
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_gw_token})).0,
        403
    );
    *admit_on_recheck.lock().unwrap() = None;

    // 2. Idle stop that is called off because the agent turns out to be busy:
    // no recheck goes out and admission stays 200 throughout.
    let ws_idle = fixture.ready_workspace(agy_spec("agy-idle-busy"));
    let ws_idle_id = ws_idle["id"].as_str().unwrap().to_owned();
    let ws_idle_lifecycle_token = fixture.leased_pod_token(&ws_idle);
    let ws_idle_gw_token = agy_pod_token(&ws_idle, AGY_POD_UID);
    assert_eq!(
        admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_idle_gw_token})).0,
        200
    );

    let before_live = live_hits.load(Ordering::SeqCst);
    let before_del = deleting_hits.load(Ordering::SeqCst);
    fs::write(fixture.file(&format!("busy-{ws_idle_id}")), "new turn").unwrap();
    fs::write(fixture.file("hold-idle-drain"), "1").unwrap();

    let (status, idle_resp) = fixture.with_token(
        &ws_idle_lifecycle_token,
        "POST",
        &format!("/v1/workspaces/{ws_idle_id}/runtime/idle-stop"),
        &json!({"holder": AGY_POD_UID, "fencingToken": 1, "idleSeconds": 7200}),
    );
    assert_eq!(status, 200, "idle-stop: {idle_resp}");
    let idle_op = idle_resp["operationId"]
        .as_str()
        .expect("idle-stop admitted an operation")
        .to_owned();
    wait_for(|| {
        fixture
            .lines("idle-drains")
            .iter()
            .any(|line| line.starts_with(&format!("{ws_idle_id} ")))
            .then_some(())
    });

    // During idle drain: phase is `stopping`, no recheck fired, and calls still succeed.
    assert_eq!(fixture.record(&ws_idle_id)["phase"], "stopping");
    assert_eq!(live_hits.load(Ordering::SeqCst), before_live);
    assert_eq!(deleting_hits.load(Ordering::SeqCst), before_del);
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_idle_gw_token}));
    assert_eq!(
        status, 200,
        "gateway must keep admitting during idle-stop check: {answer}"
    );

    // Runner reports `notIdle`: idle stop is called off, workspace returns to `ready`, no recheck!
    fs::remove_file(fixture.file("hold-idle-drain")).unwrap();
    fixture.operation_reaches(&idle_op, "completed");
    assert_eq!(fixture.record(&ws_idle_id)["phase"], "ready");
    assert_eq!(
        live_hits.load(Ordering::SeqCst),
        before_live,
        "cancelled idle stop must not trigger a gateway recheck"
    );
    assert_eq!(
        deleting_hits.load(Ordering::SeqCst),
        before_del,
        "cancelled idle stop must not trigger a gateway recheck"
    );
    let (status, answer) = admit(&fixture, GATEWAY_TOKEN, &json!({"token": ws_idle_gw_token}));
    assert_eq!(
        status, 200,
        "gateway must keep admitting after cancelled idle stop: {answer}"
    );

    let _ = reqwest::blocking::get(format!("http://127.0.0.2:{gw_port}/shutdown"));
    let _ = reqwest::blocking::get(format!("http://127.0.0.3:{gw_port}/shutdown"));
    live_server.join().unwrap();
    deleting_server.join().unwrap();
    stop_http_stub(authority_port, authority_server);
}
