//! What the lifecycle API answers, to whom (ADM-166).
//!
//! `contract.txt` lists requests (method, path, body) and, under each, the
//! status and JSON every caller got back. It covers every route,
//! asked by every kind of caller, and the near misses around them (another
//! method, a trailing slash, a query, an encoded or unknown path). A change to
//! the server that changes an answer shows up in that file's diff.
//!
//! After a change that is meant to alter an answer:
//! `ADM_RECORD_CONTRACT=1 cargo test --test lifecycle the_api_answers`
//!
//! Requests go out over a raw socket, because an HTTP client would tidy up the
//! paths under test. Everything in the file is made up; IDs, times and ports
//! are replaced by placeholders.

use super::*;
use std::io::{Read, Write};

const RECORDED: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/lifecycle/contract.txt");
const RELEASE: &str = "v9.9.9";
const CODING_POD: &str = "5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f";
const BOT_POD: &str = "7a2b3c4d-1e2f-4a5b-8c6d-9e0f1a2b3c4d";
const NOWHERE: &str = "00000000-0000-4000-8000-000000000001";

const CALLERS: [&str; 8] = [
    "nobody",
    "wrong-token",
    "unknown-pod",
    "old-client",
    "operator",
    "coding",
    "bot",
    // A bot created with --no-control (ADM-378).
    "bot-without-control",
];

/// Every route, with a body it reads (or none).
pub(super) const ROUTES: &[(&str, &str, &str)] = &[
    ("GET", "/health", ""),
    ("POST", "/v1/operations", "{}"),
    ("GET", "/v1/operations/{nowhere}", ""),
    ("GET", "/v1/workspaces", ""),
    ("GET", "/v1/workspaces/{alpha}", ""),
    ("POST", "/v1/workspaces/{alpha}/resize", "{}"),
    ("POST", "/v1/workspaces/{alpha}/rename", "{}"),
    ("PUT", "/v1/workspaces/{alpha}/herdr", "{}"),
    ("GET", "/v1/agent-states", ""),
    ("GET", "/v1/token-use", ""),
    ("GET", "/v1/settings", ""),
    ("PUT", "/v1/settings/default-harness", "{}"),
    ("GET", "/v1/templates", ""),
    ("PUT", "/v1/templates/coding", "{}"),
    ("DELETE", "/v1/templates/coding", "{}"),
    ("POST", "/v1/workspace-egress/apply", ""),
    ("POST", "/v1/update-check", "{}"),
    ("POST", "/v1/image-builds/latest", "{}"),
    ("POST", "/v1/dev-image-update", "{}"),
    ("POST", "/v1/runtime/maintenance/extend", "{}"),
    ("POST", "/v1/runtime/maintenance/await", "{}"),
    ("POST", "/v1/runtime/maintenance/complete", "{}"),
    ("POST", "/v1/runtime/maintenance/cancel", "{}"),
    ("GET", "/v1/repos/registry", ""),
    ("POST", "/v1/repos/registry", "{}"),
    ("DELETE", "/v1/repos/registry/example/app", ""),
    ("PUT", "/v1/repos/dev-image/example/app", "{}"),
    ("DELETE", "/v1/repos/dev-image/example/app", ""),
    ("POST", "/v1/external-mcp/clients", "{}"),
    ("GET", "/v1/external-mcp/clients/{nowhere}", ""),
    ("POST", "/v1/external-mcp/approvals", "{}"),
    ("POST", "/v1/external-mcp/approvals/approve", "{}"),
    (
        "GET",
        "/v1/external-mcp/approvals/{nowhere}/wait?seconds=0",
        "",
    ),
    ("POST", "/v1/external-mcp/approvals/{nowhere}/code", "{}"),
    ("POST", "/v1/external-mcp/token", "{}"),
    ("POST", "/v1/external-mcp/verify", "{}"),
    ("GET", "/v1/external-mcp/grants", ""),
    ("DELETE", "/v1/external-mcp/grants/{nowhere}", ""),
    ("GET", "/v1/provider-auth/providers", ""),
    ("POST", "/v1/provider-auth/login", "{}"),
    ("POST", "/v1/provider-auth/logout", "{}"),
    ("DELETE", "/v1/provider-auth/login/{nowhere}", ""),
    ("GET", "/v1/provider-auth/login/{nowhere}/events", ""),
    ("POST", "/v1/provider-auth/login/{nowhere}/reply", "{}"),
    ("GET", "/v1/repos/status", ""),
    ("POST", "/v1/repos/login", "{}"),
    ("POST", "/v1/repos/logout", "{}"),
    ("POST", "/v1/repos/check", "{}"),
    ("POST", "/v1/repos/create", "{}"),
    ("DELETE", "/v1/repos/login/{nowhere}", ""),
    ("GET", "/v1/repos/login/{nowhere}/events", ""),
    ("GET", "/v1/connectors", ""),
    ("POST", "/v1/connectors", "{}"),
    ("DELETE", "/v1/connectors/linear", ""),
    ("POST", "/v1/connectors/linear/access", "{}"),
    ("POST", "/v1/connectors/linear/logout", "{}"),
    ("POST", "/v1/connectors/linear/sign-in", "{}"),
    ("DELETE", "/v1/connectors/linear/sign-in", ""),
    ("POST", "/v1/connectors/linear/sign-in/complete", "{}"),
    ("GET", "/v1/agents-file", ""),
    ("PUT", "/v1/agents-file", "{}"),
    ("GET", "/v1/infisical/status", ""),
    ("POST", "/v1/infisical/login", "{}"),
    ("POST", "/v1/infisical/logout", "{}"),
    // Of a coding agent, which has none: a bot's would be another each time.
    ("POST", "/v1/workspaces/{alpha}/bot-key", "{}"),
    ("DELETE", "/v1/workspaces/{boss}/bot-key", ""),
    // The key of one bot, which none of these callers has (bot_keys.rs).
    ("POST", "/v1/bot-key/messages", "{}"),
    ("GET", "/v1/bot-key/messages/one", ""),
    ("GET", "/v1/bot-key/status", ""),
    ("GET", "/v1/bot-key/schedule", ""),
    ("POST", "/v1/bot-key/schedule/one", "{}"),
    ("DELETE", "/v1/bot-key/schedule/one", ""),
    // A bot maker's key, which none of them has either (bot_maker.rs).
    ("GET", "/v1/bot-maker-keys", ""),
    ("POST", "/v1/bot-maker-keys", "{}"),
    ("DELETE", "/v1/bot-maker-keys/nobody", ""),
    ("GET", "/v1/bot-maker/choices", ""),
    ("GET", "/v1/bot-maker/bots", ""),
    ("POST", "/v1/bot-maker/bots", "{}"),
    ("DELETE", "/v1/bot-maker/bots/{boss}", ""),
    // Only the agy Google gateway's own Pod identity (agy_gateway.rs).
    ("POST", "/v1/agy-gateway/admit", "{}"),
    // Pods.
    ("POST", "/v1/provider-auth/resolve", "{}"),
    ("POST", "/v1/provider-auth/catalog", "{}"),
    ("POST", "/v1/runtime/claude/credentials", "{}"),
    ("POST", "/v1/runtime/connectors/catalog", "{}"),
    (
        "POST",
        "/v1/runtime/connectors/token",
        r#"{"name":"linear"}"#,
    ),
    ("GET", "/v1/runtime/agents-file", ""),
    ("GET", "/v1/runtime/infisical/token", ""),
    ("GET", "/v1/runtime/repos/token", ""),
    ("POST", "/v1/runtime/repos/rejected", "{}"),
    ("GET", "/v1/runtime/repos/registry", ""),
    ("POST", "/v1/runtime/repos/opened/example/app", "{}"),
    ("GET", "/v1/runtime/workspaces", ""),
    ("GET", "/v1/runtime/bots", ""),
    ("POST", "/v1/runtime/operations", "{}"),
    ("GET", "/v1/runtime/operations/{nowhere}", ""),
    ("POST", "/v1/workspaces/{boss}/runtime/message", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/adopt", "{}"),
    (
        "POST",
        "/v1/workspaces/{alpha}/runtime/authorize",
        r#"{"action":"read"}"#,
    ),
    ("POST", "/v1/workspaces/{alpha}/runtime/lease", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/lease/renew", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/lease/ack", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/check", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/idle-stop", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/activity", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/token-use", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/prompt-taken", "{}"),
];

/// Requests no route takes, or takes only by a loose match.
const NEAR_MISSES: &[(&str, &str, &str)] = &[
    ("GET", "/", ""),
    ("GET", "/v1", ""),
    ("GET", "/v2/workspaces", ""),
    ("GET", "//health", ""),
    ("GET", "/health/", ""),
    ("GET", "/health?x=1", ""),
    ("GET", "/%68ealth", ""),
    ("GET", "/HEALTH", ""),
    ("POST", "/health", "{}"),
    ("HEAD", "/health", ""),
    ("HEAD", "/v1/workspaces", ""),
    ("HEAD", "/v1/runtime/repos/token", ""),
    ("OPTIONS", "/v1/workspaces", ""),
    ("GET", "/v1/operations", ""),
    ("GET", "/v1/operations/", ""),
    ("DELETE", "/v1/operations/{nowhere}", ""),
    ("POST", "/v1/operations/", "{}"),
    ("POST", "/v1/workspaces", "{}"),
    ("GET", "/v1/workspaces/", ""),
    ("GET", "/v1/workspaces?x=1", ""),
    ("GET", "/v1/workspaces/alpha", ""),
    ("GET", "/v1/workspaces/{alpha}/", ""),
    ("GET", "/v1/workspaces/{alpha}?x=1", ""),
    ("GET", "/v1/workspaces/{alpha}/resize", ""),
    ("GET", "/v1/workspaces/../settings", ""),
    ("GET", "/v1/workspaces/%2e%2e", ""),
    ("DELETE", "/v1/workspaces/{alpha}", ""),
    ("POST", "/v1/workspaces/{alpha}/herdr", "{}"),
    ("POST", "/v1/workspaces/{alpha}/resize/", "{}"),
    ("GET", "/v1/workspaces/{alpha}/runtime/lease", ""),
    ("PUT", "/v1/workspaces/{alpha}/runtime/lease", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/lease/", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/lease?x=1", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime/nothing", "{}"),
    ("POST", "/v1/workspaces/{alpha}/runtime", "{}"),
    ("POST", "/v1/workspaces//runtime/lease", "{}"),
    ("POST", "/v1/workspaces/a/b/runtime/lease", "{}"),
    ("POST", "/v1/workspaces/a/b/runtime/message", "{}"),
    ("GET", "/v1/workspaces/{alpha}/runtime/adopt", ""),
    ("GET", "/v1/agent-states?since=soon", ""),
    ("GET", "/v1/token-use?since=soon", ""),
    ("POST", "/v1/settings", "{}"),
    ("GET", "/v1/settings/", ""),
    ("GET", "/v1/settings/default-harness", ""),
    ("PUT", "/v1/settings/", "{}"),
    ("GET", "/v1/templates/coding", ""),
    ("PUT", "/v1/templates/", "{}"),
    ("GET", "/v1/update-check", ""),
    ("GET", "/v1/image-builds/latest", ""),
    ("GET", "/v1/runtime/maintenance/extend", ""),
    ("POST", "/v1/runtime/maintenance/nothing", "{}"),
    ("PUT", "/v1/repos/registry", "{}"),
    ("GET", "/v1/repos/registry/example/app", ""),
    ("DELETE", "/v1/repos/registry", ""),
    ("DELETE", "/v1/repos/registry/", ""),
    ("DELETE", "/v1/repos/registry/example", ""),
    ("DELETE", "/v1/repos/registry/example/app/more", ""),
    ("GET", "/v1/external-mcp", ""),
    ("GET", "/v1/external-mcp/", ""),
    ("GET", "/v1/external-mcp/nothing", ""),
    ("GET", "/v1/external-mcp/clients", ""),
    ("GET", "/v1/external-mcp/clients/", ""),
    ("GET", "/v1/external-mcp/grants/", ""),
    ("GET", "/v1/external-mcp/grants?x=1", ""),
    ("GET", "/v1/external-mcp/approvals/{nowhere}/wait", ""),
    (
        "GET",
        "/v1/external-mcp/approvals/{nowhere}/wait?seconds=soon",
        "",
    ),
    ("GET", "/v1/provider-auth", ""),
    ("GET", "/v1/provider-auth/", ""),
    ("GET", "/v1/provider-auth/nothing", ""),
    ("GET", "/v1/provider-auth/providers/", ""),
    ("GET", "/v1/provider-auth/providers?x=1", ""),
    ("PATCH", "/v1/provider-auth/logout", "{}"),
    ("GET", "/v1/provider-auth/catalog", ""),
    ("GET", "/v1/provider-auth/login/nothing", ""),
    ("GET", "/v1/provider-auth/login/{nowhere}/nothing", ""),
    ("GET", "/v1/repos", ""),
    ("GET", "/v1/repos/", ""),
    ("GET", "/v1/repos/nothing", ""),
    ("GET", "/v1/repos/login/nothing/events", ""),
    ("PUT", "/v1/connectors", "{}"),
    ("GET", "/v1/connectors/", ""),
    ("GET", "/v1/connectors/linear", ""),
    ("DELETE", "/v1/connectors/Linear", ""),
    ("POST", "/v1/connectors/linear/nothing", "{}"),
    ("DELETE", "/v1/agents-file", ""),
    ("GET", "/v1/agents-file/", ""),
    ("GET", "/v1/infisical/nothing", ""),
    ("PUT", "/v1/infisical/status", "{}"),
    ("GET", "/v1/claude-login/push", ""),
    ("POST", "/v1/claude-login/push/", "{}"),
    ("GET", "/v1/agy-gateway/admit", ""),
    ("POST", "/v1/agy-gateway/admit/", "{}"),
    ("GET", "/v1/runtime", ""),
    ("GET", "/v1/runtime/nothing", ""),
    ("GET", "/v1/runtime/claude/credentials", ""),
    ("GET", "/v1/runtime/connectors/catalog", ""),
    ("POST", "/v1/runtime/connectors/nothing", "{}"),
    ("PUT", "/v1/runtime/agents-file", "{}"),
    ("POST", "/v1/runtime/infisical/token", "{}"),
    ("GET", "/v1/runtime/infisical/nothing", ""),
    ("POST", "/v1/runtime/repos/token", "{}"),
    ("GET", "/v1/runtime/repos/token/", ""),
    ("GET", "/v1/runtime/repos/token?x=1", ""),
    ("GET", "/v1/runtime/repos/nothing", ""),
    ("POST", "/v1/runtime/repos/opened/", "{}"),
    ("POST", "/v1/runtime/repos/opened/example", "{}"),
    ("GET", "/v1/runtime/repos/opened/example/app", ""),
    ("POST", "/v1/runtime/workspaces", "{}"),
    ("GET", "/v1/runtime/operations", ""),
    ("GET", "/v1/runtime/operations/nothing", ""),
    ("POST", "/v1/runtime/operations/{nowhere}", "{}"),
    (
        "GET",
        "/v1/runtime/operations/{nowhere}/../provider-auth/logout",
        "",
    ),
];

/// What a sent ID or recorded value is called in the file.
struct Names(Vec<(String, String)>);

impl Names {
    fn add(&mut self, name: &str, value: &Value) {
        let value = value.as_str().unwrap_or_else(|| panic!("no {name}"));
        self.0.push((name.to_owned(), value.to_owned()));
    }

    /// `{alpha}` in a request becomes alpha's ID.
    fn fill(&self, text: &str) -> String {
        self.0.iter().fold(text.to_owned(), |text, (name, value)| {
            text.replace(&format!("{{{name}}}"), value)
        })
    }

    /// Alpha's ID in an answer becomes `{alpha}`; other IDs and ports, `<id>` and `<port>`.
    fn hide(&self, text: &str) -> String {
        let text = self.0.iter().fold(text.to_owned(), |text, (name, value)| {
            text.replace(value.as_str(), &format!("{{{name}}}"))
        });
        let mut hidden = String::new();
        let mut rest = text.as_str();
        while let Some(first) = rest.chars().next() {
            let word = rest
                .find(|c: char| !c.is_ascii_hexdigit() && c != '-')
                .unwrap_or(rest.len());
            if let Some(port) = rest.strip_prefix("127.0.0.1:") {
                hidden.push_str("127.0.0.1:<port>");
                rest = port.trim_start_matches(|c: char| c.is_ascii_digit());
            } else if word > 0 {
                let is_id = uuid::Uuid::parse_str(&rest[..word]).is_ok();
                hidden.push_str(if is_id { "<id>" } else { &rest[..word] });
                rest = &rest[word..];
            } else {
                hidden.push(first);
                rest = &rest[first.len_utf8()..];
            }
        }
        hidden
    }

    fn sorted(&self, ids: Value) -> Value {
        let mut ids: Vec<_> = ids
            .as_array()
            .into_iter()
            .flatten()
            .map(|id| self.hide(id.as_str().unwrap_or_default()))
            .collect();
        ids.sort();
        ids.into()
    }

    fn hide_in(&self, value: Value) -> Value {
        match value {
            Value::String(text) => self.hide(&text).into(),
            Value::Number(number) if number.as_u64().is_some_and(|n| n > 1_600_000_000) => {
                "<time>".into()
            }
            Value::Array(items) => items.into_iter().map(|item| self.hide_in(item)).collect(),
            Value::Object(fields) => fields
                .into_iter()
                .map(|(key, value)| {
                    let value = match key.as_str() {
                        "timings" if value != json!({}) => "<timings>".into(),
                        // In the order of their IDs, which are random.
                        "workspaceIds" => self.sorted(value),
                        _ => self.hide_in(value),
                    };
                    (self.hide(&key), value)
                })
                .collect::<serde_json::Map<_, _>>()
                .into(),
            other => other,
        }
    }
}

struct Contract {
    fixture: MaintenanceFixture,
    names: Names,
    lines: Vec<String>,
}

impl Contract {
    fn headers(&self, caller: &str) -> String {
        let operator = "synthetic-lifecycle-token";
        let bearer = |token: &str| format!("Authorization: Bearer {token}\r\n");
        match caller {
            "nobody" => String::new(),
            "wrong-token" => bearer("synthetic-lifecycle-tokem"),
            "operator" => format!("{}x-adm-release: {RELEASE}\r\n", bearer(operator)),
            "old-client" => format!("{}x-adm-release: v0.0.1\r\n", bearer(operator)),
            "unreleased-client" => bearer(operator),
            "updating-client" => format!("{}x-adm-release-update: 1\r\n", bearer(operator)),
            "lowercase-scheme" => format!("authorization: bearer {operator}\r\n"),
            "basic-scheme" => format!("authorization: Basic {operator}\r\n"),
            "longer-token" => bearer(&format!("{operator}s")),
            "shorter-token" => bearer("synthetic-lifecycle-toke"),
            "empty-token" => bearer(""),
            "coding" => bearer(
                &self
                    .names
                    .fill("target-token:{alpha-namespace}:{coding-pod}"),
            ),
            "bot" => bearer("bot-token"),
            "bot-without-control" => bearer(
                &self
                    .names
                    .fill("target-token:{reader-namespace}:{coding-pod}"),
            ),
            "unknown-pod" => bearer("nobody-reviewed-this"),
            // Its Pod is known, but another one holds the workspace's lease.
            "replaced-pod" => bearer(&self.names.fill("target-token:{alpha-namespace}:{nowhere}")),
            other => panic!("no caller {other}"),
        }
    }

    /// Sends one request; its status and answer.
    #[track_caller]
    fn send(&self, caller: &str, method: &str, path: &str, body: &str) -> (String, Value) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.fixture.port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(60)))
            .unwrap();
        let sent = self.names.fill(body);
        write!(
            stream,
            "{method} {} HTTP/1.1\r\nHost: lifecycle\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{sent}",
            self.names.fill(path),
            self.headers(caller),
            sent.len()
        )
        .unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        let asked = format!("{caller} {method} {path}");
        let (head, received) = answer
            .split_once("\r\n\r\n")
            .unwrap_or_else(|| panic!("{asked}: no answer, only {answer:?}"));
        let status = head.split(' ').nth(1).unwrap_or_default();
        let head = head.to_ascii_lowercase();
        for header in ["content-type: application/json", "connection: close"] {
            assert!(head.lines().any(|line| line == header), "{asked}: {head}");
        }
        // A HEAD's answer has no body worth recording.
        let received: Value = if method == "HEAD" {
            Value::Null
        } else {
            serde_json::from_str(received).unwrap_or_else(|_| panic!("{asked}: {received}"))
        };
        (status.to_owned(), received)
    }

    /// Sends one request, records it with its answer, and returns the answer.
    #[track_caller]
    fn ask(&mut self, caller: &str, method: &str, path: &str, body: &str) -> Value {
        let (status, answer) = self.send(caller, method, path, body);
        self.record(caller, method, path, body, &status, answer.clone());
        answer
    }

    fn record(
        &mut self,
        caller: &str,
        method: &str,
        path: &str,
        body: &str,
        status: &str,
        answer: Value,
    ) {
        let answer = self.names.hide_in(answer);
        let request = format!("{method} {path} {body}");
        self.lines.push(request.trim_end().to_owned());
        self.lines.push(format!("    {caller}: {status} {answer}"));
    }

    /// Sends one request as each caller; those with the same answer share a line.
    #[track_caller]
    fn ask_all(&mut self, callers: &[&str], (method, path, body): &(&str, &str, &str)) {
        let mut answers: Vec<(String, Vec<&str>)> = Vec::new();
        for caller in callers {
            let (status, answer) = self.send(caller, method, path, body);
            let answer = format!("{status} {}", self.names.hide_in(answer));
            match answers.iter_mut().find(|(known, _)| *known == answer) {
                Some((_, same)) => same.push(caller),
                None => answers.push((answer, vec![caller])),
            }
        }
        let request = format!("{method} {path} {body}");
        self.lines.push(request.trim_end().to_owned());
        for (answer, callers) in answers {
            self.lines
                .push(format!("    {}: {answer}", callers.join(", ")));
        }
    }

    fn section(&mut self, title: &str) {
        self.lines.push(format!("\n# {title}"));
    }

    /// Creates a workspace whose Pod holds its lease.
    fn workspace(&mut self, name: &str, spec: Value) {
        let operation = self.fixture.admin(
            "POST",
            "/v1/operations",
            Some(&json!({"operationId":uuid::Uuid::new_v4().to_string(),"kind":"create","spec":spec})),
        );
        assert_eq!(operation.0, 202, "{}", operation.1);
        self.fixture
            .operation_reaches(operation.1["operationId"].as_str().unwrap(), "completed");
        let record = self
            .fixture
            .record(operation.1["workspaceId"].as_str().unwrap());
        self.names
            .add(&format!("{name}-namespace"), &record["namespace"]);
        self.names.add(name, &record["id"]);
    }
}

/// provider-auth as the lifecycle sees it: it answers with what it was asked,
/// so the file shows what the lifecycle passed on.
pub(super) fn authority(first_line: &str, body: &[u8]) -> (&'static str, String) {
    let asked = first_line.trim_end_matches(" HTTP/1.1");
    let linear = json!({"name":"linear","access":"default","url":"https://linear.example/mcp"});
    let notion = json!({"name":"notion","access":"opt-in","url":"https://notion.example/mcp"});
    match asked {
        "GET /v1/connectors" | "POST /v1/runtime/connectors/catalog" => {
            ("200 OK", json!([linear, notion]).to_string())
        }
        "GET /v1/provider-auth/providers" => (
            "200 OK",
            json!({"providers":[{"provider":"openai","status":"authenticated"}]}).to_string(),
        ),
        "GET /v1/runtime/repos/token" => (
            "409 Conflict",
            json!({"error":{"code":"GITHUB_NOT_LOGGED_IN","message":"not logged in"}}).to_string(),
        ),
        "POST /v1/repos/check" => (
            "404 Not Found",
            json!({"error":{"code":"REPOSITORY_NOT_FOUND","message":"no such repository"}})
                .to_string(),
        ),
        "POST /v1/connectors/broken/logout" => ("502 Bad Gateway", "{}".into()),
        "POST /v1/connectors/silent/logout" => ("200 OK", String::new()),
        "POST /v1/connectors/garbled/logout" => ("200 OK", "not JSON".into()),
        "POST /v1/connectors/pending/logout" => ("424 Failed Dependency", "{}".into()),
        _ => (
            "200 OK",
            json!({"asked":asked,"sent":serde_json::from_slice::<Value>(body).ok()}).to_string(),
        ),
    }
}

/// Every workspace's runner: its status, and a bot taking an agent's message.
fn runner(first_line: &str, _: &[u8]) -> (&'static str, String) {
    if first_line.contains("/runtime-status ") {
        ("200 OK", json!({"activity":{"status":"idle"}}).to_string())
    } else if first_line.contains("/agent-messages ") {
        ("200 OK", json!({"status":"delivered"}).to_string())
    } else {
        (
            "404 Not Found",
            json!({"error":{"code":"NOT_FOUND"}}).to_string(),
        )
    }
}

/// Serves `answer` until the test process ends.
pub(super) fn serve(answer: fn(&str, &[u8]) -> (&'static str, String)) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            if let Some(request) = read_fake_server_request(&mut stream) {
                let (status, body) = answer(&request.first_line, &request.body);
                answer_fake_server_request(&mut stream, status, body);
            }
        }
    });
    port
}

fn start() -> Contract {
    let authority_url = format!("http://127.0.0.1:{}", serve(authority));
    let mut fixture = start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority_url),
            ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
        ],
    );
    fs::write(
        fixture.file("runtime-status-port"),
        serve(runner).to_string(),
    )
    .unwrap();
    fs::write(fixture.file("expected-pod-uid"), CODING_POD).unwrap();
    fixture.restart();
    let mut contract = Contract {
        fixture,
        names: Names(Vec::new()),
        lines: Vec::new(),
    };
    for (name, value) in [
        ("coding-pod", CODING_POD),
        ("bot-pod", BOT_POD),
        ("nowhere", NOWHERE),
    ] {
        contract.names.add(name, &value.into());
    }
    let mut boss = workspace_spec("boss");
    boss["role"] = "bot".into();
    contract.workspace("boss", boss);
    let mut alpha = workspace_spec("alpha");
    alpha["manager"] = "boss".into();
    contract.workspace("alpha", alpha);
    contract.workspace("beta", workspace_spec("beta"));
    let mut reader = workspace_spec("reader");
    reader["role"] = "bot".into();
    reader["no_control"] = true.into();
    contract.workspace("reader", reader);
    let bot_namespace = contract.names.fill("{boss-namespace}");
    for (file, value) in [
        ("expected-bot-namespace", bot_namespace.as_str()),
        ("expected-bot-pod-uid", BOT_POD),
        ("expected-bot-token-uid", BOT_POD),
    ] {
        fs::write(contract.fixture.file(file), value).unwrap();
    }
    contract
}

#[test]
fn the_api_answers_every_caller_as_recorded() {
    let mut api = start();

    api.section("Runtime leases");
    let lease = "/v1/workspaces/{alpha}/runtime/lease";
    let holder = r#"{"holder":"{coding-pod}"}"#;
    api.ask("coding", "POST", "/v1/runtime/repos/token", "");
    api.ask("coding", "GET", "/v1/runtime/repos/token", "");
    let held = api.ask("coding", "POST", lease, holder);
    let fence = held["fencingToken"].as_u64().unwrap();
    let with_fence = |more: &str| {
        format!(
            r#"{{"holder":"{{coding-pod}}","fencingToken":{}{more}}}"#,
            fence
        )
    };
    api.ask(
        "bot",
        "POST",
        "/v1/workspaces/{boss}/runtime/lease",
        r#"{"holder":"{bot-pod}"}"#,
    );
    api.ask(
        "bot-without-control",
        "POST",
        "/v1/workspaces/{reader}/runtime/lease",
        holder,
    );
    for (endpoint, body) in [
        ("lease", with_fence("")),
        ("lease", r#"{"holder":"not a Pod"}"#.into()),
        ("lease", r#"{"holder":"{coding-pod}","extra":1}"#.into()),
        ("lease", "not JSON".into()),
        ("lease", String::new()),
        ("lease/renew", with_fence("")),
        ("lease/renew", holder.into()),
        (
            "lease/renew",
            r#"{"holder":"{coding-pod}","fencingToken":999}"#.into(),
        ),
        (
            "lease/renew",
            r#"{"holder":"{coding-pod}","fencingToken":"1"}"#.into(),
        ),
        ("check", with_fence("")),
        ("check", holder.into()),
        (
            "check",
            r#"{"holder":"{coding-pod}","fencingToken":999}"#.into(),
        ),
        ("lease/ack", holder.into()),
        ("lease/ack", with_fence("")),
        ("lease/ack", with_fence(r#","maintenanceId":"{nowhere}""#)),
        (
            "lease/ack",
            with_fence(r#","maintenanceId":"{nowhere}","expiresAt":1"#),
        ),
        ("idle-stop", with_fence("")),
        ("idle-stop", with_fence(r#","idleSeconds":1"#)),
    ] {
        api.ask(
            "coding",
            "POST",
            &format!("/v1/workspaces/{{alpha}}/runtime/{endpoint}"),
            &body,
        );
    }
    api.ask(
        "coding",
        "POST",
        "/v1/workspaces/{beta}/runtime/lease",
        holder,
    );
    api.ask(
        "coding",
        "POST",
        "/v1/workspaces/{nowhere}/runtime/lease",
        holder,
    );
    api.ask("replaced-pod", "POST", lease, r#"{"holder":"{nowhere}"}"#);
    api.ask("replaced-pod", "GET", "/v1/runtime/repos/token", "");

    api.section("Every route, asked by every caller");
    for request in ROUTES {
        api.ask_all(&CALLERS, request);
    }
    api.section("Near misses");
    for request in NEAR_MISSES {
        api.ask_all(&["nobody", "coding", "operator"], request);
    }
    api.section("Other tokens, schemes and releases");
    for caller in [
        "longer-token",
        "shorter-token",
        "empty-token",
        "lowercase-scheme",
        "basic-scheme",
        "unreleased-client",
        "updating-client",
    ] {
        for path in [
            "/v1/operations/{nowhere}",
            "/v1/runtime/repos/token",
            "/nothing",
        ] {
            api.ask(caller, "GET", path, "");
        }
    }
    api.section("Claude login push: this Pod's loopback needs no token");
    for caller in ["nobody", "wrong-token", "operator", "old-client", "coding"] {
        api.ask(caller, "POST", "/v1/claude-login/push", "");
    }

    api.section("What provider auth answers");
    for name in ["broken", "silent", "garbled", "pending"] {
        api.ask(
            "operator",
            "POST",
            &format!("/v1/connectors/{name}/logout"),
            "{}",
        );
    }

    api.section("Runtime actions");
    for (caller, target, action) in [
        ("coding", "{alpha}", "status"),
        ("coding", "{alpha}", "bash"),
        ("coding", "{alpha}", "resources"),
        ("coding", "{alpha}", "message"),
        ("coding", "{alpha}", "nothing"),
        ("coding", "{beta}", "read"),
        ("coding", "{beta}", "bash"),
        ("coding", "{boss}", "prompt"),
        ("coding", "{nowhere}", "read"),
        ("bot", "{alpha}", "prompt"),
        ("bot", "{alpha}", "status"),
        ("bot", "{alpha}", "resources"),
        ("bot", "{alpha}", "bash"),
        ("bot", "{boss}", "status"),
    ] {
        api.ask(
            caller,
            "POST",
            &format!("/v1/workspaces/{target}/runtime/authorize"),
            &json!({"action":action}).to_string(),
        );
    }
    let authorize = "/v1/workspaces/{alpha}/runtime/authorize";
    api.ask("coding", "POST", authorize, "{}");
    api.ask(
        "coding",
        "POST",
        authorize,
        r#"{"action":"read","extra":1}"#,
    );
    api.ask("coding", "POST", authorize, r#"{"action":1}"#);

    api.section("Agent messages, adoption and a Pod's connectors");
    let message = "/v1/workspaces/{boss}/runtime/message";
    api.ask(
        "coding",
        "POST",
        message,
        r#"{"text":"done","requestId":"r1"}"#,
    );
    api.ask(
        "coding",
        "POST",
        message,
        r#"{"text":" ","requestId":"r1"}"#,
    );
    api.ask("coding", "POST", message, r#"{"text":"done"}"#);
    api.ask("coding", "POST", message, "not JSON");
    api.ask(
        "coding",
        "POST",
        "/v1/workspaces/{nowhere}/runtime/message",
        r#"{"text":"done","requestId":"r1"}"#,
    );
    api.ask(
        "bot",
        "POST",
        message,
        r#"{"text":"done","requestId":"r1"}"#,
    );
    api.ask("bot", "POST", "/v1/workspaces/{beta}/runtime/adopt", "{}");
    api.ask(
        "bot",
        "POST",
        "/v1/workspaces/{nowhere}/runtime/adopt",
        "{}",
    );
    for body in [r#"{"name":"notion"}"#, "{}", "not JSON"] {
        api.ask("coding", "POST", "/v1/runtime/connectors/token", body);
    }

    api.section("Controller maintenance");
    let window = |step: &str| format!("/v1/runtime/maintenance/{step}");
    let named = r#"{"maintenanceId":"{nowhere}"}"#;
    for body in [
        "not JSON",
        r#"{"maintenanceId":"not an ID"}"#,
        r#"{"maintenanceId":"{nowhere}","durationSeconds":301}"#,
        r#"{"maintenanceId":"{nowhere}","durationSeconds":1}"#,
        r#"{"maintenanceId":"{nowhere}","extra":1}"#,
    ] {
        api.ask("operator", "POST", &window("extend"), body);
    }
    for step in ["await", "complete", "cancel", "extend", "complete"] {
        api.ask("operator", "POST", &window(step), named);
    }
    api.ask(
        "coding",
        "POST",
        "/v1/workspaces/{alpha}/runtime/lease/renew",
        &with_fence(""),
    );
    api.ask("operator", "POST", &window("cancel"), named);

    api.section("Workspaces and operations");
    let operations = "/v1/operations";
    for body in [
        "not JSON".to_owned(),
        "[]".into(),
        r#"{"operationId":"{nowhere}","kind":"nothing"}"#.into(),
        r#"{"operationId":"{nowhere}","kind":"create"}"#.into(),
        r#"{"operationId":"{nowhere}","kind":"delete","workspaceId":"{coding-pod}"}"#.into(),
        r#"{"operationId":"not an ID","kind":"delete","workspaceId":"{beta}"}"#.into(),
        create_body("Bad Name", json!({})),
        create_body("gamma", json!({"nothing":1})),
        create_body("gamma", json!({"connectors":["unknown"]})),
        create_body("gamma", json!({"manager":"alpha"})),
        create_body("gamma", json!({"harness":"nothing"})),
        create_body("gamma", json!({"effort":"high"})),
    ] {
        api.ask("operator", "POST", operations, &body);
    }
    let herdr = "/v1/workspaces/{alpha}/herdr";
    api.ask("operator", "PUT", herdr, r#"{"spaceId":"space-1"}"#);
    api.ask("operator", "PUT", herdr, r#"{"spaceId":7}"#);
    api.ask("operator", "PUT", herdr, "not JSON");
    api.ask(
        "operator",
        "PUT",
        "/v1/workspaces/{nowhere}/herdr",
        r#"{"spaceId":null}"#,
    );
    for body in [
        "[]",
        r#"{"disk":"1Gi"}"#,
        r#"{"cpu":"lots"}"#,
        r#"{"cpu":2}"#,
        r#"{"memory":"2Gi"}"#,
    ] {
        api.ask("operator", "POST", "/v1/workspaces/{alpha}/resize", body);
    }
    api.ask(
        "operator",
        "POST",
        "/v1/workspaces/{nowhere}/resize",
        r#"{"cpu":"2"}"#,
    );
    // Back to its own name last: the requests after these ask for it.
    for body in [
        r#"{"name":"Not Valid"}"#,
        r#"{"name":"boss"}"#,
        r#"{"name":"renamed","id":"x"}"#,
        r#"{"name":"renamed"}"#,
        r#"{"name":"alpha"}"#,
    ] {
        api.ask("operator", "POST", "/v1/workspaces/{alpha}/rename", body);
    }
    api.ask(
        "operator",
        "POST",
        "/v1/workspaces/{nowhere}/rename",
        r#"{"name":"renamed"}"#,
    );

    api.section("Settings");
    let harness = "/v1/settings/default-harness";
    for (path, body) in [
        (harness, "not JSON"),
        (harness, r#"{"value":"claude"}"#),
        (harness, r#"{"value":"nothing","baseRevision":0}"#),
        (harness, r#"{"value":1,"baseRevision":0}"#),
        (harness, r#"{"value":null,"baseRevision":0}"#),
        (harness, r#"{"value":"pi","baseRevision":7}"#),
        (harness, r#"{"value":"pi","baseRevision":0}"#),
        (
            "/v1/settings/bad%20key",
            r#"{"value":"pi","baseRevision":1}"#,
        ),
        ("/v1/settings/a/b", r#"{"value":"pi","baseRevision":1}"#),
    ] {
        api.ask("operator", "PUT", path, body);
    }

    api.section("Images, update checks and repositories");
    for body in [
        "not JSON",
        r#"{"images":[]}"#,
        r#"{"images":["example.com/a:1","example.com/b:1"]}"#,
    ] {
        api.ask("operator", "POST", "/v1/image-builds/latest", body);
    }
    for body in [
        "not JSON",
        r#"{"update":{"operationId":"{nowhere}","kind":"delete","workspaceId":"{alpha}"}}"#,
    ] {
        api.ask("operator", "POST", "/v1/update-check", body);
    }
    for body in [
        "not JSON",
        r#"{"repo":"example"}"#,
        r#"{"repo":"example/app"}"#,
    ] {
        api.ask("operator", "POST", "/v1/repos/registry", body);
    }
    for body in [
        "not JSON",
        r#"{"imageRepository":"ghcr.io/example/app-dev:latest"}"#,
        r#"{"imageRepository":"ghcr.io/example/app-dev"}"#,
    ] {
        api.ask("operator", "PUT", "/v1/repos/dev-image/example/app", body);
    }

    api.section("External MCP");
    external_mcp(&mut api);

    api.section("A bot's operations");
    let operations = "/v1/runtime/operations";
    let as_bot = |more: Value| create_body("gamma", more).replace(r#""image":"test-image","#, "");
    for body in [
        "not JSON".to_owned(),
        as_bot(json!({"role":"bot"})),
        as_bot(json!({"skip_queue":true})),
        as_bot(json!({"harness":"none"})),
        as_bot(json!({"harness":"claude"})),
        r#"{"operationId":"{nowhere}","kind":"delete","workspaceId":"{boss}"}"#.into(),
        r#"{"operationId":"{nowhere}","kind":"stop","workspaceId":"{boss}"}"#.into(),
        r#"{"operationId":"{nowhere}","kind":"stop","workspaceId":"{alpha}","idle":true}"#.into(),
    ] {
        api.ask("bot", "POST", operations, &body);
    }

    // Last, because they change the workspaces the rest is asked about.
    api.section("Operations that go ahead");
    let deleted = r#"{"operationId":"{nowhere}","kind":"delete","workspaceId":"{beta}"}"#;
    api.ask("operator", "POST", "/v1/operations", deleted);
    api.fixture.operation_reaches(NOWHERE, "completed");
    api.ask("operator", "GET", "/v1/operations/{nowhere}", "");
    api.ask("operator", "POST", "/v1/operations", deleted);
    api.ask(
        "operator",
        "POST",
        "/v1/operations",
        r#"{"operationId":"{nowhere}","kind":"delete","workspaceId":"{alpha}"}"#,
    );
    api.ask("bot", "GET", "/v1/runtime/operations/{nowhere}", "");
    api.ask("operator", "GET", "/v1/workspaces/{beta}", "");
    api.ask(
        "bot",
        "POST",
        "/v1/workspaces/{beta}/runtime/authorize",
        r#"{"action":"read"}"#,
    );

    let answers = format!("{}\n", api.lines.join("\n").trim_start());
    if std::env::var_os("ADM_RECORD_CONTRACT").is_some() {
        fs::write(RECORDED, &answers).unwrap();
        return;
    }
    let recorded = fs::read_to_string(RECORDED).unwrap();
    let differences: Vec<_> = answers
        .lines()
        .zip(recorded.lines())
        .filter(|(answer, recorded)| answer != recorded)
        .take(10)
        .map(|(answer, recorded)| format!("now:      {answer}\nrecorded: {recorded}"))
        .collect();
    assert!(
        answers == recorded,
        "the API's answers changed. If they should have, record them again (see {}):\n{}",
        file!(),
        differences.join("\n")
    );
}

fn create_body(name: &str, more: Value) -> String {
    let mut spec = workspace_spec(name);
    for (key, value) in more.as_object().unwrap() {
        spec[key] = value.clone();
    }
    json!({"operationId":"{nowhere}","kind":"create","spec":spec}).to_string()
}

/// One sign-in from registration to revocation, and what each step refuses.
fn external_mcp(api: &mut Contract) {
    let route = |rest: &str| format!("/v1/external-mcp/{rest}");
    let hash = |digit: &str| digit.repeat(64);
    // RFC 7636's example verifier and challenge.
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    let challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    let callback = "http://localhost:1/callback";
    api.ask("operator", "POST", &route("clients"), "not JSON");
    // The external MCP passes a client's own `redirect_uris` on as they are.
    for redirects in ["null", "7", "[]", "[7]", r#"["", null]"#] {
        api.ask(
            "operator",
            "POST",
            &route("clients"),
            &format!(r#"{{"clientName":"A client","redirectUris":{redirects}}}"#),
        );
    }
    for body in [
        r#"{"clientName":"A client"}"#,
        r#"{"clientName":" ","redirectUris":["http://localhost:1/callback"]}"#,
    ] {
        api.ask("operator", "POST", &route("clients"), body);
    }
    api.ask(
        "operator",
        "POST",
        &route("clients"),
        r#"{"clientName":"A client","redirectUris":["https://elsewhere.example/"]}"#,
    );
    let client = api.ask(
        "operator",
        "POST",
        &route("clients"),
        &json!({"clientName":"A client","redirectUris":[callback]}).to_string(),
    );
    api.names.add("client", &client["clientId"]);
    api.ask("operator", "GET", &route("clients/{client}"), "");
    let approval = |challenge: &str| {
        json!({"clientId":"{client}","redirectUri":callback,"codeChallenge":challenge,"state":"s"})
            .to_string()
    };
    api.ask("operator", "POST", &route("approvals"), &approval("short"));
    // The code a person types is random, so this answer names it first.
    let (status, pending) = api.fixture.admin(
        "POST",
        &route("approvals"),
        Some(&serde_json::from_str(&api.names.fill(&approval(challenge))).unwrap()),
    );
    assert_eq!(status, 200, "{pending}");
    api.names.add("approval", &pending["approvalId"]);
    api.names.add("user-code", &pending["userCode"]);
    api.record(
        "operator",
        "POST",
        &route("approvals"),
        &approval(challenge),
        &status.to_string(),
        pending,
    );
    let wait = route("approvals/{approval}/wait?seconds=0");
    let code = route("approvals/{approval}/code");
    let code_hash = json!({"codeHash":hash("a")}).to_string();
    api.ask("operator", "GET", &wait, "");
    api.ask("operator", "POST", &code, &code_hash);
    let approve = r#"{"code":"{user-code}"}"#;
    api.ask(
        "operator",
        "POST",
        &route("approvals/approve"),
        r#"{"code":"0000-0000"}"#,
    );
    api.ask("operator", "POST", &route("approvals/approve"), approve);
    api.ask("operator", "POST", &route("approvals/approve"), approve);
    api.ask("operator", "GET", &wait, "");
    api.ask("operator", "POST", &code, r#"{"codeHash":"short"}"#);
    api.ask("operator", "POST", &code, &code_hash);
    let token = route("token");
    api.ask(
        "operator",
        "POST",
        &token,
        r#"{"grantType":"refresh_token"}"#,
    );
    let redeem = json!({
        "grantType":"authorization_code","codeHash":hash("a"),"clientId":"{client}",
        "redirectUri":callback,"codeVerifier":verifier,"accessHash":hash("b"),"refreshHash":hash("c")
    });
    api.ask("operator", "POST", &token, r#"{"grantType":"password"}"#);
    let granted = api.ask("operator", "POST", &token, &redeem.to_string());
    api.names.add("grant", &granted["grantId"]);
    api.ask(
        "operator",
        "POST",
        &route("verify"),
        &json!({"accessHash":hash("b")}).to_string(),
    );
    api.ask("operator", "GET", &route("grants"), "");
    let refresh = json!({
        "grantType":"refresh_token","refreshHash":hash("c"),"clientId":"{client}",
        "accessHash":hash("d"),"newRefreshHash":hash("e")
    });
    api.ask("operator", "POST", &token, &refresh.to_string());
    api.ask(
        "operator",
        "POST",
        &route("verify"),
        &json!({"accessHash":hash("b")}).to_string(),
    );
    api.ask("operator", "DELETE", &route("grants/{grant}"), "");
    api.ask("operator", "DELETE", &route("grants/{grant}"), "");
    api.ask(
        "operator",
        "POST",
        &route("verify"),
        &json!({"accessHash":hash("d")}).to_string(),
    );
    api.ask("operator", "POST", &token, &redeem.to_string());
}
