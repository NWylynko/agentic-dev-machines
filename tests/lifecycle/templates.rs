//! Workspace templates (ADM-84): `adm template` saves named create options,
//! and admission fills them into every create that names one, whether it comes
//! from the CLI or a bot's createAgent.

use super::*;
use std::os::unix::fs::PermissionsExt;

const TOKEN: &str = "synthetic-lifecycle-token";

struct Installation {
    root: tempfile::TempDir,
    url: String,
    runner_url: String,
    stubs: Vec<(u16, thread::JoinHandle<()>)>,
    service: Option<ServiceProcess>,
}

impl Installation {
    /// Claude is logged in, the connectors are `tracker` (default) and `docs`
    /// (opt-in), and the largest node has 16Gi.
    fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let write = |name: &str, text: &str| fs::write(root.path().join(name), text).unwrap();
        let (authority_url, authority_port, authority) = start_claude_login_authority(root.path());
        let (runner_url, runner_port, runner) = start_runner_stub();
        write("claude-login", "authenticated");
        write(
            "connector-records.json",
            &json!([
                {"name":"tracker","access":"default","url":"https://tracker.example/mcp","revision":1,"signedIn":true,"addedAt":1},
                {"name":"docs","access":"opt-in","url":"https://docs.example/mcp","revision":1,"signedIn":true,"addedAt":1},
            ])
            .to_string(),
        );
        write(
            "service-env.json",
            &json!([
                ["ADM_PROVIDER_AUTH_URL", authority_url],
                ["ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v1"]
            ])
            .to_string(),
        );
        write(
            "nodes.json",
            &json!({"kind":"NodeList","items":[{"metadata":{"name":"big-node"},"spec":{},"status":{
                "conditions":[{"type":"Ready","status":"True"}],
                "allocatable":{"cpu":"8","memory":"16Gi","pods":"110"}}}]})
            .to_string(),
        );
        write("runner-url", &runner_url);
        write("kubectl", FAKE_KUBECTL);
        fs::set_permissions(
            root.path().join("kubectl"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        write("token", &format!("{TOKEN}\n"));
        write("storage-release", "go");
        let (url, port) = lifecycle_url();
        write("lifecycle-url", &url);
        let service = start_service(root.path(), port);
        wait_for(|| request(&url, "GET", "/health", None).ok());
        Self {
            root,
            url,
            runner_url,
            stubs: vec![(runner_port, runner), (authority_port, authority)],
            service: Some(service),
        }
    }

    fn adm(&self, arguments: &[&str]) -> std::process::Output {
        let root = self.root.path();
        adm_command()
            .env("XDG_CONFIG_HOME", root.join("client-config"))
            .arg("--state-dir")
            .arg(root.join("client-state"))
            .arg("--kubectl")
            .arg(root.join("kubectl"))
            .args(["--runner-url", &self.runner_url])
            .args(["--lifecycle-url", &self.url, "--lifecycle-token-file"])
            .arg(root.join("token"))
            .args(arguments)
            .stdin(std::process::Stdio::null())
            .output()
            .unwrap()
    }

    fn ok(&self, arguments: &[&str]) -> String {
        let output = self.adm(arguments);
        assert!(
            output.status.success(),
            "adm {arguments:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn refused(&self, arguments: &[&str], expected: &str) {
        let output = self.adm(arguments);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            !output.status.success() && stderr.contains(expected),
            "adm {arguments:?} should fail with {expected:?}: {stderr}"
        );
    }

    /// `adm create --json NAME --no-attach …`: the workspace's record.
    fn create(&self, name: &str, more: &[&str]) -> Value {
        let mut arguments = vec!["create", "--json", name];
        arguments.extend_from_slice(more);
        serde_json::from_str(&self.ok(&arguments)).unwrap()
    }

    /// The workspace.json the lifecycle last gave the workspace's Pod.
    fn workspace_json(&self, record: &Value) -> Value {
        let applied: Value =
            serde_json::from_str(&fs::read_to_string(self.root.path().join("applied")).unwrap())
                .unwrap();
        let items = applied["items"].as_array().unwrap();
        let config = items
            .iter()
            .find(|item| {
                item["kind"] == "ConfigMap"
                    && item["metadata"]["name"] == "workspace-runtime"
                    && item["metadata"]["namespace"] == record["namespace"]
            })
            .unwrap_or_else(|| panic!("no workspace.json for {record}"));
        serde_json::from_str(config["data"]["workspace.json"].as_str().unwrap()).unwrap()
    }

    fn request(&self, method: &str, path: &str, body: &Value, token: &str) -> (u16, Value) {
        let body = (method != "GET").then_some(body);
        let answer = request_with_token(&self.url, method, path, body, Some(token)).unwrap();
        (answer.status().as_u16(), answer.json().unwrap())
    }

    /// A bot whose Pod's token is `bot-token`.
    fn start_bot(&self) {
        let bot = self.create("boss", &["--role", "bot", "--harness", "pi"]);
        let uid = "7a2b3c4d-1e2f-4a5b-8c6d-9e0f1a2b3c60";
        for (file, text) in [
            ("expected-bot-namespace", bot["namespace"].as_str().unwrap()),
            ("expected-bot-token-uid", uid),
            ("expected-bot-pod-uid", uid),
            ("expected-pod-uid", uid),
            ("expected-namespace", "adm-none"),
        ] {
            fs::write(self.root.path().join(file), text).unwrap();
        }
        let path = format!(
            "/v1/workspaces/{}/runtime/lease",
            bot["id"].as_str().unwrap()
        );
        let (status, answer) = self.request("POST", &path, &json!({"holder":uid}), "bot-token");
        assert_eq!(status, 200, "{answer}");
    }

    /// What a bot's createAgent sends (`packages/runner/src/bot.ts`).
    fn bot_create(&self, operation_id: &str, spec: &Value) -> (u16, Value) {
        self.request(
            "POST",
            "/v1/runtime/operations",
            &json!({"operationId":operation_id,"kind":"create","spec":spec}),
            "bot-token",
        )
    }

    fn workspace(&self, receipt: &Value) -> Value {
        let path = format!(
            "/v1/workspaces/{}",
            receipt["workspaceId"].as_str().unwrap()
        );
        self.request("GET", &path, &Value::Null, TOKEN).1
    }

    fn stop(mut self) {
        self.service.take();
        for (port, stub) in self.stubs.drain(..) {
            stop_http_stub(port, stub);
        }
    }
}

const CODING: &[&str] = &[
    "template",
    "set",
    "coding",
    "--image",
    "example.com/adm-shop:1",
    "--memory",
    "6Gi",
    "--harness",
    "claude",
    "--effort",
    "high",
    "--mcp",
    "tracker",
    "--hide-tool",
    "tracker:ask_questions",
    "--hide-tool",
    "tracker:answer_question",
];
const FROM_CODING: &[&str] = &["--template", "coding", "--prompt", "hi", "--no-attach"];

#[test]
fn a_create_gets_its_templates_options_and_its_own_flags_win() {
    let adm = Installation::start();
    adm.ok(CODING);

    let made = adm.create("w", FROM_CODING);
    for (key, value) in [
        ("template", json!("coding")),
        ("role", json!("coding")),
        ("image", json!("example.com/adm-shop:1")),
        ("memory", json!("6Gi")),
        ("cpu", json!("2")),
        ("harness", json!("claude")),
        ("effort", json!("high")),
        ("connectors", json!(["tracker"])),
        (
            "hidden_tools",
            json!(["tracker:ask_questions", "tracker:answer_question"]),
        ),
    ] {
        assert_eq!(made[key], value, "{key}: {made}");
    }
    assert_eq!(
        adm.workspace_json(&made)["hiddenTools"],
        json!(["tracker:ask_questions", "tracker:answer_question"])
    );
    let status = adm.ok(&["status", "w"]);
    assert!(status.contains("Template: coding"), "{status}");
    let inspected = adm.ok(&["inspect", "w"]);
    assert!(inspected.contains("  Template: coding\n"), "{inspected}");
    assert!(
        inspected.contains("  Hidden MCP tools: tracker:ask_questions, tracker:answer_question\n"),
        "{inspected}"
    );

    // A flag replaces that option alone.
    let mut roomy = FROM_CODING.to_vec();
    roomy.extend(["--memory", "8Gi"]);
    let roomy = adm.create("roomy", &roomy);
    assert_eq!(roomy["memory"], "8Gi", "{roomy}");
    for key in [
        "image",
        "cpu",
        "harness",
        "effort",
        "connectors",
        "hidden_tools",
    ] {
        assert_eq!(roomy[key], made[key], "{key}: {roomy}");
    }
    let mut documented = FROM_CODING.to_vec();
    documented.extend(["--with-mcp", "docs"]);
    let documented = adm.create("documented", &documented);
    assert_eq!(documented["connectors"], json!(["tracker", "docs"]));

    // An edit reaches the next create, never a workspace that exists.
    adm.ok(&["template", "set", "coding", "--memory", "5Gi"]);
    let next = adm.create("next", FROM_CODING);
    assert_eq!(next["memory"], "5Gi", "{next}");
    assert_eq!(next["effort"], "high", "{next}");
    let listed: Value = serde_json::from_str(&adm.ok(&["list", "--json"])).unwrap();
    let kept = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|workspace| workspace["name"] == "w")
        .unwrap();
    assert_eq!(kept["memory"], "6Gi", "{kept}");
    // Nor does removing it, or the record of where the workspace came from.
    adm.ok(&["template", "rm", "coding"]);
    assert!(adm.ok(&["status", "w"]).contains("Template: coding"));

    // Refused with nothing created, by the client and by admission.
    adm.refused(
        &["create", "gone", "--template", "coding"],
        "unknown template coding",
    );
    let mut spec = workspace_spec("gone");
    spec["template"] = json!("coding");
    let (status, answer) = adm.request(
        "POST",
        "/v1/operations",
        &json!({"operationId":"7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e30","kind":"create","spec":spec}),
        TOKEN,
    );
    assert_eq!(status, 400, "{answer}");
    assert_eq!(answer["error"]["code"], "UNKNOWN_TEMPLATE", "{answer}");
    assert!(!adm.ok(&["list", "--json"]).contains("\"gone\""));
    adm.stop();
}

#[test]
fn a_template_is_checked_like_a_create_when_it_is_saved() {
    let adm = Installation::start();
    let refuse = |more: &[&str], expected: &str| {
        let mut arguments = vec!["template", "set", "t"];
        arguments.extend_from_slice(more);
        adm.refused(&arguments, expected);
    };
    refuse(
        &["--harness", "claude", "--model", "xai/grok-4.7"],
        "can't run on harness claude",
    );
    refuse(
        &["--harness", "claude", "--effort", "extra"],
        "effort extra isn't a Claude Code effort level",
    );
    refuse(
        &["--harness", "pi", "--effort", "high"],
        "harness pi takes no effort level",
    );
    refuse(&["--memory", "64Gi"], "more than any node can hold");
    refuse(&["--mcp", "linear"], "unknown MCP connector linear");
    refuse(
        &["--hide-tool", "linear:ask"],
        "unknown MCP connector linear",
    );
    refuse(&["--hide-tool", "ask_questions"], "CONNECTOR:TOOL");
    refuse(&["--harness", "none", "--mcp", "tracker"], "takes no --mcp");
    refuse(
        &["--harness", "none", "--hide-tool", "tracker:ask"],
        "takes no --hide-tool",
    );
    refuse(&[], "nothing to save");
    adm.refused(
        &["template", "set", "Bad_Name", "--memory", "4Gi"],
        "template name",
    );
    assert!(adm.ok(&["template", "list"]).contains("No templates"));

    // set changes the options it names and keeps the rest; --unset clears one.
    adm.ok(CODING);
    adm.ok(&[
        "template",
        "set",
        "coding",
        "--model",
        "anthropic/claude-opus-5-5",
        "--unset",
        "memory",
    ]);
    let shown: Value =
        serde_json::from_str(&adm.ok(&["template", "show", "coding", "--json"])).unwrap();
    assert_eq!(
        shown,
        json!({
            "name":"coding","image":"example.com/adm-shop:1","harness":"claude","effort":"high",
            "model":{"provider":"claude","id":"claude-opus-5-5"},"connectors":["tracker"],
            "hidden_tools":["tracker:ask_questions","tracker:answer_question"],
        })
    );
    let shown = adm.ok(&["template", "show", "coding"]);
    assert!(
        shown.contains("--hide-tool tracker:ask_questions,tracker:answer_question"),
        "{shown}"
    );
    assert!(adm.ok(&["template", "list"]).contains("coding"));
    // The harness it has decides, not only the options of one set.
    adm.refused(
        &["template", "set", "coding", "--harness", "pi"],
        "harness pi takes no effort level",
    );
    adm.refused(&["template", "show", "nope"], "unknown template nope");
    adm.refused(&["template", "rm", "nope"], "unknown template nope");

    // Of two sets made from one reading, the second gets a conflict.
    let revision = adm.request("GET", "/v1/templates", &Value::Null, TOKEN).1["revision"].clone();
    let set = |memory: &str| {
        adm.request(
            "PUT",
            "/v1/templates/coding",
            &json!({"baseRevision":revision,"template":{"memory":memory}}),
            TOKEN,
        )
    };
    assert_eq!(set("3Gi").0, 200);
    let (status, answer) = set("2Gi");
    assert_eq!(status, 409, "{answer}");
    assert_eq!(answer["error"]["code"], "TEMPLATES_CONFLICT", "{answer}");
    let (status, _) = adm.request(
        "DELETE",
        "/v1/templates/coding",
        &json!({"baseRevision":revision}),
        TOKEN,
    );
    assert_eq!(status, 409);
    adm.stop();
}

#[test]
fn an_overridden_role_or_harness_never_gets_what_the_template_meant_for_another() {
    let adm = Installation::start();
    adm.ok(CODING);
    // The template's image is a coding image, and its effort is Claude's.
    adm.refused(
        &[
            "create",
            "b",
            "--template",
            "coding",
            "--role",
            "bot",
            "--prompt",
            "hi",
        ],
        "template coding's image example.com/adm-shop:1 is for role coding",
    );
    adm.refused(
        &["create", "p", "--template", "coding", "--harness", "pi"],
        "template coding",
    );
    // --image goes with the template's role.
    let mut other = FROM_CODING.to_vec();
    other.extend(["--image", "example.com/other:2"]);
    assert_eq!(adm.create("other", &other)["image"], "example.com/other:2");

    // A bot template: the client's own bot image, size and /repos follow the role.
    adm.ok(&[
        "template",
        "set",
        "watcher",
        "--role",
        "bot",
        "--harness",
        "pi",
    ]);
    let bot = adm.create("watcher-1", &["--template", "watcher"]);
    assert_eq!(bot["role"], "bot", "{bot}");
    assert_eq!(bot["memory"], "1Gi", "{bot}");
    assert_eq!(bot["repositories"], false, "{bot}");
    assert!(bot["image"].as_str().unwrap().contains("adm-bot"), "{bot}");
    assert!(bot.get("hidden_tools").is_none(), "{bot}");
    adm.refused(
        &["manifest", "m", "--template", "watcher"],
        "adm manifest takes no --template",
    );
    // A Claude template needs a task where nobody attaches.
    adm.refused(
        &["create", "idle", "--template", "coding", "--no-attach"],
        "pass --prompt",
    );
    adm.stop();
}

#[test]
fn a_bots_create_agent_uses_the_same_templates() {
    let adm = Installation::start();
    adm.ok(CODING);
    adm.start_bot();
    // createAgent leaves out what the bot didn't choose.
    let spec = |name: &str| {
        json!({
            "name":name,"role":"coding","template":"coding","prompt":"fix the build",
            "storage_class":"test-storage","storage_size":"8Gi","agent_enabled":true,
            "repositories":true,"cwd":"/repos","model":null,
        })
    };
    let operation = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e31";
    let (status, receipt) = adm.bot_create(operation, &spec("helper"));
    assert_eq!(status, 202, "{receipt}");
    let made = adm.workspace(&receipt);
    for (key, value) in [
        ("template", json!("coding")),
        ("image", json!("example.com/adm-shop:1")),
        ("memory", json!("6Gi")),
        ("cpu", json!("2")),
        ("effort", json!("high")),
        ("connectors", json!(["tracker"])),
        (
            "hidden_tools",
            json!(["tracker:ask_questions", "tracker:answer_question"]),
        ),
    ] {
        assert_eq!(made[key], value, "{key}: {made}");
    }

    // A create sent again after a lost answer is still the same create, even
    // if the template changed or went away since.
    adm.ok(&["template", "set", "coding", "--memory", "3Gi"]);
    let (status, again) = adm.bot_create(operation, &spec("helper"));
    assert_eq!(status, 202, "{again}");
    assert_eq!(again["workspaceId"], receipt["workspaceId"]);
    adm.ok(&["template", "rm", "coding"]);
    let (status, again) = adm.bot_create(operation, &spec("helper"));
    assert_eq!(status, 202, "{again}");

    let (status, answer) = adm.bot_create("7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e32", &spec("lost"));
    assert_eq!(status, 400, "{answer}");
    assert!(
        answer["error"]["message"]
            .as_str()
            .unwrap()
            .contains("unknown template coding"),
        "{answer}"
    );
    // Only a template hides tools.
    let mut own = workspace_spec("own");
    own["hidden_tools"] = json!([]);
    let (status, answer) = adm.bot_create("7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e33", &own);
    assert_eq!(status, 400, "{answer}");
    assert!(!adm.ok(&["list", "--json"]).contains("\"lost\""));
    adm.stop();
}
