//! A bot maker's key (ADM-386): a service makes, lists and deletes bots without
//! control, each with one connector of its own, and can do nothing else. The
//! bots' runner is the fake of `start_power_runner`; what real ones do with the
//! connector is in packages/runner/test/bot-maker.test.mjs.

use super::*;

const RELEASE: &str = "v9.9.9";
/// In every first prompt here, so that no log may have it.
const PRIVATE: &str = "zebra-quartz";
const PREFIX: &str = "https://bots.example.com/mcp/";
const BOTS: &str = "/v1/bot-maker/bots";

struct Site {
    fixture: MaintenanceFixture,
    proxy: u16,
}

/// provider-auth: Claude and openai are logged in, xai is but doesn't answer,
/// google isn't. Files steer it: `hold-catalog`, `claude-logged-out`.
fn authority(root: &Path, first_line: &str) -> (&'static str, Value) {
    let login = |provider: &str, status: &str| json!({"provider":provider,"status":status});
    let ok = |answer| ("200 OK", answer);
    match first_line.trim_end_matches(" HTTP/1.1") {
        "GET /v1/provider-auth/providers" => {
            let claude = match root.join("claude-logged-out").exists() {
                true => "login_expired",
                false => "authenticated",
            };
            ok(json!([
                login("claude", claude),
                login("openai", "authenticated"),
                login("xai", "authenticated"),
                login("google", "unauthenticated"),
            ]))
        }
        "POST /v1/provider-auth/catalog" => {
            let _ = fs::write(root.join("catalog-asked"), "");
            while root.join("hold-catalog").exists() {
                thread::sleep(Duration::from_millis(20));
            }
            ok(json!({
                "claude":{"models":[],"allModels":[]},
                "openai":{"models":["gpt-6","gpt-6-mini","x".repeat(200)],"allModels":["gpt-6","secret-model"]},
                "xai":{"error":"xai: catalog timed out","models":[],"allModels":["grok-4.7"]},
                "google":{"models":["gemini-4"],"allModels":["gemini-4"]},
            }))
        }
        // One is called like the key, and all would be a new bot's.
        "GET /v1/connectors" | "POST /v1/runtime/connectors/catalog" => ok(json!([
            {"name":"bots","access":"default","url":"https://other.example/mcp","revision":7,"signedIn":true},
            {"name":"linear","access":"default","url":"https://linear.example/mcp","revision":1,"signedIn":true},
        ])),
        "POST /v1/runtime/connectors/token" => ok(json!({"accessToken":"installation-token"})),
        "GET /v1/runtime/repos/token" => (
            "409 Conflict",
            json!({"error":{"code":"GITHUB_NOT_LOGGED_IN","message":"not logged in"}}),
        ),
        _ => ("404 Not Found", json!({"error":{"code":"NOT_FOUND"}})),
    }
}

fn start_authority(root: std::path::PathBuf) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let root = root.clone();
            thread::spawn(move || {
                if let Some(request) = read_fake_server_request(&mut stream) {
                    let (status, body) = authority(&root, &request.first_line);
                    answer_fake_server_request(&mut stream, status, body.to_string());
                }
            });
        }
    });
    port
}

fn bot_key(of: &str) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, of.as_bytes());
    let hex: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
    format!("admbot_{hex}")
}

fn connector_token(of: &str) -> String {
    format!("{:-<43}", format!("connector-token-of-{of}"))
}

/// The create that the site sends for a bot called `name`.
fn new_bot(name: &str, harness: &str, model: &str) -> Value {
    json!({
        "requestId":format!("new-{name}"),"name":name,"harness":harness,"model":model,
        "timezone":"America/Toronto","prompt":format!("{PRIVATE}: introduce yourself."),
        "botKey":bot_key(name),
        "connector":{"url":format!("{PREFIX}{name}"),"token":connector_token(name)},
    })
}

fn with(mut body: Value, pointer: &str, value: Value) -> Value {
    *body.pointer_mut(pointer).unwrap() = value;
    body
}

#[track_caller]
fn refused((status, answer): (u16, Value), expected: u16, code: &str) {
    assert_eq!(
        (status, &answer["error"]["code"]),
        (expected, &json!(code)),
        "{answer}"
    );
    let answer = answer.to_string();
    for private in [PRIVATE, "admbot_", "admmaker_", "connector-token", PREFIX] {
        assert!(!answer.contains(private), "{answer}");
    }
}

fn read_by_the_bot(request_id: &str, text: &str) -> String {
    format!("[owner {request_id}] From the user, through their website:\n\n{text}")
}

impl Site {
    fn start() -> Self {
        // The authority reads its files where the fixture is, which starts after it.
        let files = tempfile::tempdir().unwrap();
        let link = files.keep().join("fixture");
        let authority = format!("http://127.0.0.1:{}", start_authority(link.clone()));
        let image = |name: &str| format!("ghcr.io/example/{name}:{RELEASE}");
        let fixture = with_power_runner(start_maintenance_fixture_with_env(
            Some(RELEASE),
            &[
                ("ADM_PROVIDER_AUTH_URL", &authority),
                ("ADM_CODE_IMAGE", &image("adm-code")),
                ("ADM_BOT_IMAGE", &image("adm-bot")),
                ("ADM_WORKSPACE_IMAGE", &image("adm-workspace")),
                ("ADM_REPOSITORIES_IMAGE", &image("adm-repositories")),
            ],
        ));
        std::os::unix::fs::symlink(fixture.root.path(), &link).unwrap();
        fs::write(fixture.file("expected-namespace"), "adm-none").unwrap();
        let proxy = start_lifecycle_proxy(fixture.root.path(), fixture.port);
        Self { fixture, proxy }
    }

    fn adm(&self, arguments: &[&str]) -> (bool, String, String) {
        let output = run_released_adm(&self.fixture, RELEASE, self.proxy, arguments);
        (
            output.status.success(),
            String::from_utf8(output.stdout).unwrap(),
            String::from_utf8(output.stderr).unwrap(),
        )
    }

    #[track_caller]
    fn adm_ok(&self, arguments: &[&str]) -> String {
        let (ok, stdout, stderr) = self.adm(arguments);
        assert!(ok, "adm {arguments:?}: {stderr}");
        stdout
    }

    #[track_caller]
    fn adm_refused(&self, arguments: &[&str], expected: &str) {
        let (ok, stdout, stderr) = self.adm(arguments);
        assert!(
            !ok && stdout.is_empty() && stderr.contains(expected),
            "adm {arguments:?} should say {expected:?}: {stderr}"
        );
    }

    /// `adm bot-maker-key create`, whose stdout is the key and a line end.
    #[track_caller]
    fn key(&self, more: &[&str]) -> String {
        let mut arguments = vec!["bot-maker-key", "create", "bots", "--connector-url", PREFIX];
        arguments.extend(more);
        let (ok, stdout, stderr) = self.adm(&arguments);
        assert!(ok, "{stderr}");
        let key = stdout.strip_suffix('\n').unwrap();
        let digits = key.strip_prefix("admmaker_").unwrap();
        assert!(
            digits.len() == 64 && digits.bytes().all(|b| b.is_ascii_hexdigit()),
            "stdout is only the key"
        );
        assert!(!stderr.contains(digits), "the key is on stdout only");
        assert!(
            stderr.contains("can't show it again") && stderr.contains("bot-maker-key revoke bots"),
            "{stderr}"
        );
        key.to_owned()
    }

    fn call(&self, key: &str, method: &str, path: &str, body: &Value) -> (u16, Value) {
        self.fixture.with_token(key, method, path, body)
    }

    fn make(&self, key: &str, body: &Value) -> (u16, Value) {
        self.call(key, "POST", BOTS, body)
    }

    /// Its ID.
    #[track_caller]
    fn accepted(&self, key: &str, body: &Value) -> String {
        let (status, answer) = self.make(key, body);
        assert_eq!(status, 202, "{answer}");
        let id = answer["id"].as_str().unwrap().to_owned();
        assert_eq!(
            answer,
            json!({"id":id,"name":body["name"],"requestId":body["requestId"]})
        );
        id
    }

    fn delete(&self, key: &str, id: &str) -> (u16, Value) {
        self.call(key, "DELETE", &format!("{BOTS}/{id}"), &json!({}))
    }

    fn bots(&self, key: &str) -> Vec<Value> {
        let (status, answer) = self.call(key, "GET", BOTS, &Value::Null);
        assert_eq!(status, 200, "{answer}");
        answer["bots"].as_array().unwrap().clone()
    }

    fn names(&self, key: &str) -> Vec<String> {
        let name = |bot: &Value| bot["name"].as_str().unwrap().to_owned();
        self.bots(key).iter().map(name).collect()
    }

    #[track_caller]
    fn status_reaches(&self, key: &str, id: &str, status: &str) {
        wait_for(|| {
            let bots = self.bots(key);
            let bot = bots.iter().find(|bot| bot["id"] == id)?;
            (bot["status"] == status).then_some(())
        });
    }

    #[track_caller]
    fn ready(&self, id: &str) -> Value {
        self.fixture.phase_reaches(id, "ready")
    }

    /// What every refused call must leave alone.
    fn state(&self) -> (i64, i64, i64, i64, usize) {
        let database = self.fixture.database();
        let count = |table: &str| {
            let count = format!("SELECT COUNT(*) FROM {table}");
            database.query_row(&count, [], |row| row.get(0)).unwrap()
        };
        (
            count("workspaces"),
            count("lifecycle_operations"),
            count("bot_keys"),
            count("waiting_prompts"),
            self.fixture.lines("turns").len(),
        )
    }

    fn catalog(&self, pod: &str) -> (u16, Value) {
        self.call(pod, "POST", "/v1/runtime/connectors/catalog", &json!({}))
    }

    fn token(&self, pod: &str, body: Value) -> (u16, Value) {
        self.call(pod, "POST", "/v1/runtime/connectors/token", &body)
    }

    /// Whether the lifecycle's database has this text, also in what SQLite has
    /// yet to clean up.
    fn database_has(&self, text: &str) -> bool {
        ["", "-wal", "-shm"].iter().any(|suffix| {
            let path = format!("state/workspaces.sqlite{suffix}");
            fs::read(self.fixture.file(&path))
                .is_ok_and(|bytes| bytes.windows(text.len()).any(|at| at == text.as_bytes()))
        })
    }
}

/// The first two "Done when" points as far as the lifecycle goes.
#[test]
fn a_bot_makers_key_makes_lists_and_deletes_bots_with_their_own_connector() {
    let mut site = Site::start();
    let key = site.key(&[]);
    assert_eq!(
        site.call(&key, "GET", "/v1/bot-maker/choices", &Value::Null),
        (
            200,
            json!({"harnesses":[
                {"id":"claude","models":[{"id":"opus"},{"id":"sonnet"},{"id":"haiku"}]},
                {"id":"pi","models":[{"id":"openai/gpt-6"},{"id":"openai/gpt-6-mini"}]},
            ]})
        )
    );
    assert_eq!(
        site.call(&key, "GET", BOTS, &Value::Null),
        (200, json!({"limit":10,"bots":[]}))
    );

    // Messages sent while it is being made wait behind the first prompt.
    fs::write(site.fixture.file("hold-input"), "").unwrap();
    let recipes = site.accepted(&key, &new_bot("recipes", "claude", "sonnet"));
    wait_for(|| (site.fixture.lines("turns").len() == 1).then_some(()));
    let own_key = bot_key("recipes");
    let send = |site: &Site, id: &str, text: &str| {
        let body = json!({"requestId":id,"text":text});
        site.call(&own_key, "POST", "/v1/bot-key/messages", &body)
    };
    for (id, text) in [("two", "Second."), ("three", "Third."), ("two", "Second.")] {
        assert_eq!(
            send(&site, id, text),
            (202, json!({"requestId":id,"status":"accepted"}))
        );
    }
    assert_eq!(site.bots(&key)[0]["status"], "starting");
    let (status, told) = site.call(
        &own_key,
        "GET",
        "/v1/bot-key/messages/new-recipes",
        &Value::Null,
    );
    assert_eq!(
        (status, &told["status"]),
        (200, &json!("starting")),
        "{told}"
    );
    fs::remove_file(site.fixture.file("hold-input")).unwrap();
    let record = site.ready(&recipes);
    let first = format!("{PRIVATE}: introduce yourself.");
    assert_eq!(
        site.fixture.turn_messages(),
        [
            read_by_the_bot("new-recipes", &first),
            read_by_the_bot("two", "Second."),
            read_by_the_bot("three", "Third."),
        ]
    );
    // The same message as ADM-379's: the bot took it, so it is known.
    site.call(&own_key, "GET", "/v1/bot-key/status", &Value::Null);
    let (_, sent_again) = send(&site, "new-recipes", &first);
    assert_eq!(sent_again["status"], "accepted");
    refused(
        send(&site, "new-recipes", "Other."),
        409,
        "REQUEST_ID_REUSED",
    );
    assert_eq!(site.fixture.lines("turns").len(), 3);

    // What nobody chose is ADM's.
    for (field, expected) in [
        ("role", json!("bot")),
        ("no_control", json!(true)),
        ("browser_image", json!("ghcr.io/example/adm-code:v9.9.9")),
        ("image", json!("ghcr.io/example/adm-bot:v9.9.9")),
        (
            "workspace_image",
            json!("ghcr.io/example/adm-workspace:v9.9.9"),
        ),
        ("cpu", json!("500m")),
        ("memory", json!("1Gi")),
        ("storage_class", json!("adm-replicated")),
        ("storage_size", json!("8Gi")),
        ("harness", json!("claude")),
        ("model", json!({"provider":"claude","id":"sonnet"})),
        ("effort", json!("medium")),
        ("timezone", json!("America/Toronto")),
        ("connectors", json!([])),
        (
            "own_connector",
            json!({"name":"bots","url":format!("{PREFIX}recipes")}),
        ),
        ("repositories", json!(false)),
        ("credential_env", json!([])),
        ("prompt", Value::Null),
    ] {
        assert_eq!(record[field], expected, "{field}: {record}");
    }

    let film = site.accepted(&key, &new_bot("film", "pi", "openai/gpt-6"));
    let film_record = site.ready(&film);
    assert_eq!(film_record["harness"], Value::Null);
    assert_eq!(
        film_record["model"],
        json!({"provider":"openai","id":"gpt-6"})
    );
    let live: Value =
        serde_json::from_slice(&fs::read(site.fixture.file("live.json")).unwrap()).unwrap();
    let film_namespace = film_record["namespace"].as_str().unwrap();
    let runtime =
        &live[format!("v1.ConfigMap.{film_namespace}.workspace-runtime")]["data"]["workspace.json"];
    let runtime: Value = serde_json::from_str(runtime.as_str().unwrap()).unwrap();
    assert_eq!(
        (
            &runtime["noControl"],
            &runtime["onboarding"],
            &runtime["browserUrl"]
        ),
        (
            &json!(true),
            &json!(false),
            &json!("http://browser:8931/mcp")
        ),
        "{runtime}"
    );
    assert_eq!(
        live[format!("apps.v1.Deployment.{film_namespace}.browser")]["spec"]["template"]["spec"]["containers"]
            [0]["image"],
        "ghcr.io/example/adm-code:v9.9.9"
    );
    assert!(
        live.get(format!("v1.Service.{film_namespace}.browser"))
            .is_some()
    );
    assert!(
        live.get(format!(
            "networking.k8s.io.v1.NetworkPolicy.{film_namespace}.browser-isolation"
        ))
        .is_some()
    );

    let bots = site.bots(&key);
    let expected = json!({
        "id":recipes,"name":"recipes","requestId":"new-recipes","harness":"claude",
        "model":"sonnet","timezone":"America/Toronto","status":"idle",
        "createdAt":record["created_at"],
    });
    assert_eq!(bots[0], expected);
    assert_eq!(
        (&bots[1]["harness"], &bots[1]["model"], bots.len()),
        (&json!("pi"), &json!("openai/gpt-6"), 2)
    );
    for (activity, status) in [
        ("running", "working"),
        ("waiting", "waiting"),
        ("needs_model", "error"),
        ("idle", "idle"),
    ] {
        fs::write(site.fixture.file(&format!("activity-{film}")), activity).unwrap();
        assert_eq!(site.bots(&key)[1]["status"], status);
    }
    site.adm_ok(&["rename", "film", "cinema"]);
    assert_eq!(site.names(&key), ["recipes", "cinema"]);
    site.fixture.stop_directly(&film);
    assert_eq!(site.bots(&key)[1]["status"], "stopped");

    // Deleted, as often as it is asked, also after a lifecycle restart.
    assert!(site.database_has(&connector_token("recipes")));
    assert_eq!(
        site.delete(&key, &recipes),
        (202, json!({"id":recipes,"status":"deleting"}))
    );
    site.fixture.phase_reaches(&recipes, "deleted");
    site.fixture.restart();
    let gone = (200, json!({"id":recipes,"status":"deleted"}));
    assert_eq!(site.delete(&key, &recipes), gone);
    assert_eq!(site.names(&key), ["cinema"]);
    refused(
        site.make(&key, &new_bot("recipes", "claude", "sonnet")),
        410,
        "BOT_DELETED",
    );
    refused(send(&site, "late", "Late."), 410, "BOT_DELETED");
    // Its name is free again, for another request.
    let next = with(
        with(
            new_bot("recipes", "claude", "sonnet"),
            "/requestId",
            "again".into(),
        ),
        "/botKey",
        bot_key("again").into(),
    );
    assert_ne!(site.accepted(&key, &next), recipes);
}

/// Wire version 1, "Repeats and lost answers", and adm-dev's points 1 and 2.
#[test]
fn a_repeated_create_is_the_same_bot_whatever_has_changed_since() {
    let mut site = Site::start();
    let key = site.key(&["--max-bots", "1"]);
    // Two at the same moment, and then the answer is lost.
    fs::write(site.fixture.file("fail-wait"), "").unwrap();
    let body = new_bot("recipes", "claude", "sonnet");
    let ids = thread::scope(|scope| {
        let sent: Vec<_> = (0..4)
            .map(|_| scope.spawn(|| site.accepted(&key, &body)))
            .collect();
        sent.into_iter()
            .map(|one| one.join().unwrap())
            .collect::<std::collections::HashSet<_>>()
    });
    assert_eq!(ids.len(), 1, "{ids:?}");
    let id = ids.into_iter().next().unwrap();

    // Making it failed: the same request tries again, and a deletion works too.
    site.status_reaches(&key, &id, "failed");
    fs::remove_file(site.fixture.file("fail-wait")).unwrap();
    // The key has all its bots, and that model's login has gone.
    fs::write(site.fixture.file("claude-logged-out"), "").unwrap();
    assert_eq!(site.accepted(&key, &body), id);
    site.ready(&id);
    // The same values in another order, with other white space, after a restart.
    site.fixture.restart();
    let text = format!(
        "{{ \"connector\":{{\"token\":{}, \"url\":{}}},\n \"botKey\":{},\"prompt\":{},\"timezone\":{},\"model\":{},\"harness\":{},\"name\":{},\"requestId\":{} }}",
        body["connector"]["token"],
        body["connector"]["url"],
        body["botKey"],
        body["prompt"],
        body["timezone"],
        body["model"],
        body["harness"],
        body["name"],
        body["requestId"]
    );
    let sent = reqwest::blocking::Client::new()
        .post(format!("{}{BOTS}", site.fixture.url))
        .bearer_auth(&key)
        .body(text)
        .send()
        .unwrap();
    assert_eq!(sent.status(), 202);
    assert_eq!(sent.json::<Value>().unwrap()["id"], id);
    let one = (1, 1, 1, 0, 1);
    assert_eq!(
        site.state(),
        one,
        "one bot, one create, its prompt read once"
    );

    // Any other value is another request, however it is wrong otherwise.
    for (field, value) in [
        ("/name", "other"),
        ("/name", "-"),
        ("/model", "opus"),
        ("/harness", "none"),
        ("/timezone", "UTC"),
        ("/prompt", "Other."),
        ("/botKey", &bot_key("other")),
        ("/connector/url", "https://elsewhere.example/x"),
        ("/connector/token", &connector_token("other")),
    ] {
        let other = with(body.clone(), field, value.into());
        refused(site.make(&key, &other), 409, "REQUEST_ID_REUSED");
    }
    assert_eq!(site.state(), one);

    // Revoked by the owner, the bot's own key doesn't come back with a repeat.
    site.adm_ok(&["bot-key", "revoke", "recipes"]);
    assert_eq!(site.accepted(&key, &body), id);
    let status = |key: &str| site.call(key, "GET", "/v1/bot-key/status", &Value::Null);
    refused(status(&bot_key("recipes")), 401, "UNAUTHORIZED");

    // One that is being deleted, and a deletion that got stuck.
    let namespace_stays = site.fixture.file("fail-namespace-delete");
    fs::write(&namespace_stays, "").unwrap();
    assert_eq!(site.delete(&key, &id).0, 202);
    refused(site.make(&key, &body), 410, "BOT_DELETED");
    assert_eq!(site.bots(&key)[0]["status"], "deleting");
    wait_for(|| {
        let failed =
            "SELECT COUNT(*) FROM lifecycle_operations WHERE kind='delete' AND status='failed'";
        let count: i64 = site
            .fixture
            .database()
            .query_row(failed, [], |row| row.get(0))
            .unwrap();
        (count == 1).then_some(())
    });
    fs::remove_file(site.fixture.file("claude-logged-out")).unwrap();
    let second = new_bot("second", "claude", "haiku");
    refused(site.make(&key, &second), 409, "BOT_LIMIT");
    fs::remove_file(namespace_stays).unwrap();
    assert_eq!(site.delete(&key, &id).0, 202);
    site.fixture.phase_reaches(&id, "deleted");
    refused(site.make(&key, &body), 410, "BOT_DELETED");
    site.accepted(&key, &second);
}

/// Everything about a request that isn't as the wire says.
#[test]
fn a_refused_create_leaves_nothing_behind() {
    let site = Site::start();
    let key = site.key(&[]);
    site.fixture.bot("taken");
    let other_bots_key = {
        let first = new_bot("first", "claude", "opus");
        let id = site.accepted(&key, &first);
        site.ready(&id);
        bot_key("first")
    };
    let before = site.state();
    let good = new_bot("recipes", "claude", "sonnet");
    let set = |pointer: &str, value: Value| with(good.clone(), pointer, value);
    let without = |field: &str| {
        let mut body = good.clone();
        body.as_object_mut().unwrap().remove(field);
        body
    };
    let extra = |field: &str, value: Value| {
        let mut body = good.clone();
        body[field] = value;
        body
    };

    let mut bodies = vec![
        json!([good]),
        json!("text"),
        set(
            "/connector",
            json!([format!("{PREFIX}recipes"), connector_token("x")]),
        ),
        set("/connector", json!({"url":format!("{PREFIX}recipes")})),
        set(
            "/connector",
            json!({"url":format!("{PREFIX}recipes"),"token":connector_token("x"),"name":"linear"}),
        ),
        // The rules for each value.
        set("/requestId", "".into()),
        set("/requestId", "a b".into()),
        set("/requestId", "x".repeat(65).into()),
        set("/name", "".into()),
        set("/name", "Recipes".into()),
        set("/name", "-recipes".into()),
        set("/name", "x".repeat(49).into()),
        set("/prompt", " \n".into()),
        set("/prompt", "x".repeat(20_001).into()),
        set("/prompt", 7.into()),
        set("/botKey", "".into()),
        set("/botKey", bot_key("x").to_uppercase().into()),
        set("/botKey", bot_key("x")[..70].into()),
        set("/botKey", format!("{}0", bot_key("x")).into()),
        set("/botKey", key.clone().into()),
        set("/connector/token", "x".repeat(31).into()),
        set("/connector/token", "x".repeat(513).into()),
        set(
            "/connector/token",
            format!("{}\r\nx: y", connector_token("x")).into(),
        ),
        set(
            "/connector/token",
            format!("{} x", connector_token("x")).into(),
        ),
    ];
    for field in [
        "requestId",
        "name",
        "harness",
        "model",
        "timezone",
        "prompt",
        "botKey",
        "connector",
    ] {
        bodies.push(without(field));
        bodies.push(set(&format!("/{field}"), Value::Null));
    }
    // What the key can't choose: role, control, browser, image, size, connectors, more.
    for (field, value) in [
        ("role", json!("coding")),
        ("noControl", json!(false)),
        ("no_control", json!(false)),
        ("browser", json!(true)),
        ("browser", json!(false)),
        ("browserImage", json!("evil.example/image")),
        ("browser_image", json!("evil.example/image")),
        ("image", json!("evil.example/image")),
        ("workspace_image", json!("evil.example/image")),
        ("cpu", json!("8")),
        ("memory", json!("64Gi")),
        ("storageSize", json!("1Ti")),
        ("connectors", json!(["linear"])),
        ("withMcp", json!(["linear"])),
        ("own_connector", json!({"name":"linear","url":"x"})),
        ("manager", json!("taken")),
        ("template", json!("x")),
        ("effort", json!("max")),
        ("repository", json!("example/app")),
        ("credential_env", json!([])),
        ("spec", json!({"role":"coding"})),
    ] {
        bodies.push(extra(field, value));
    }
    for body in &bodies {
        refused(site.make(&key, body), 400, "INVALID_REQUEST");
    }
    // The field that is wrong is named.
    let (_, answer) = site.make(&key, &set("/connector/token", "short".into()));
    let message = answer["error"]["message"].as_str().unwrap();
    assert!(message.contains("connector.token"), "{message}");

    for zone in ["Mars/Olympus", "", "../../etc/passwd"] {
        refused(
            site.make(&key, &set("/timezone", zone.into())),
            400,
            "UNKNOWN_TIMEZONE",
        );
    }
    for url in [
        "https://bots.example.com/mcp/",
        "https://bots.example.com/mcp",
        "https://bots.example.com/mcp/a/b",
        "https://bots.example.com/mcp/../admin",
        "https://bots.example.com/mcp/..",
        "https://bots.example.com/mcp/a%2fb",
        "https://bots.example.com/mcp/a?x=1",
        "https://bots.example.com/mcp/a#x",
        "https://bots.example.com/mcp/a.b",
        "https://bots.example.com:8443/mcp/a",
        "https://bots.example.com.evil.example/mcp/a",
        "https://bots.example.com@evil.example/mcp/a",
        "https://user@bots.example.com/mcp/a",
        "https://BOTS.example.com/mcp/a",
        "http://bots.example.com/mcp/a",
        "https://bots.example.com//mcp/a",
        "https://bots.example.com/mcp/a\n",
        "https://bots.example.com/mcp/é",
        " https://bots.example.com/mcp/a",
        "https://linear.example/mcp",
        &format!("{PREFIX}{}", "x".repeat(129)),
    ] {
        refused(
            site.make(&key, &set("/connector/url", url.into())),
            400,
            "CONNECTOR_NOT_ALLOWED",
        );
    }
    for (harness, model) in [
        ("none", "opus"),
        ("codex", "opus"),
        ("", ""),
        ("claude", "claude-opus-9"),
        ("claude", "openai/gpt-6"),
        ("claude", "opus[1m]"),
        ("pi", "opus"),
        ("pi", "claude/opus"),
        ("pi", "openai/secret-model"),
        ("pi", "xai/grok-4.7"),
        ("pi", "google/gemini-4"),
        ("pi", "faux/faux-1"),
    ] {
        let body = with(set("/harness", harness.into()), "/model", model.into());
        refused(site.make(&key, &body), 409, "CHOICE_UNAVAILABLE");
    }
    // Another bot's name, one of adm's commands, and one that this key's bot has.
    for name in ["taken", "list", "first"] {
        refused(
            site.make(&key, &set("/name", name.into())),
            409,
            "NAME_TAKEN",
        );
    }
    refused(
        site.make(&key, &set("/botKey", other_bots_key.into())),
        409,
        "BOT_KEY_IN_USE",
    );
    let big = set("/prompt", "x".repeat(1024 * 1024).into());
    refused(site.make(&key, &big), 413, "REQUEST_TOO_LARGE");
    assert_eq!(site.state(), before);

    // The request ID is as free as before.
    site.accepted(&key, &good);
    let log = service_log(site.fixture.root.path());
    assert!(
        !log.contains("evil.example") && !log.contains(PRIVATE),
        "{log}"
    );
}

/// The limit holds for creates at the same moment, whatever the bots' state.
#[test]
fn creates_at_the_same_moment_cannot_pass_the_limit() {
    let site = Site::start();
    let key = site.key(&["--max-bots", "3"]);
    // Bots that aren't this key's don't count.
    site.fixture.bot("mine");
    let answers: Vec<(u16, Value)> = thread::scope(|scope| {
        let sent: Vec<_> = (0..8)
            .map(|n| {
                let (site, key) = (&site, &key);
                scope
                    .spawn(move || site.make(key, &new_bot(&format!("bot-{n}"), "claude", "haiku")))
            })
            .collect();
        sent.into_iter().map(|one| one.join().unwrap()).collect()
    });
    let made: Vec<_> = answers
        .iter()
        .filter(|(status, _)| *status == 202)
        .collect();
    assert_eq!(made.len(), 3, "{answers:?}");
    for (status, answer) in &answers {
        if *status != 202 {
            refused((*status, answer.clone()), 409, "BOT_LIMIT");
        }
    }
    let answer = site.call(&key, "GET", BOTS, &Value::Null).1;
    assert_eq!(
        (&answer["limit"], answer["bots"].as_array().unwrap().len()),
        (&json!(3), 3)
    );
    // A stopped one counts; one that is gone doesn't.
    let id = made[0].1["id"].as_str().unwrap();
    site.ready(id);
    site.fixture.stop_directly(id);
    let next = new_bot("next", "pi", "openai/gpt-6");
    refused(site.make(&key, &next), 409, "BOT_LIMIT");
    assert_eq!(site.delete(&key, id).0, 202);
    site.fixture.phase_reaches(id, "deleted");
    site.accepted(&key, &next);
    refused(
        site.make(&key, &new_bot("one-more", "claude", "haiku")),
        409,
        "BOT_LIMIT",
    );
}

/// The connector: its own bot's, by the Pod's identity, and nobody else's.
#[test]
fn a_made_bots_connector_and_token_are_only_its_own_pods() {
    let mut site = Site::start();
    let key = site.key(&[]);
    let mut made = Vec::new();
    for (name, harness, model) in [
        ("recipes", "claude", "opus"),
        ("film", "pi", "openai/gpt-6"),
    ] {
        let id = site.accepted(&key, &new_bot(name, harness, model));
        made.push(site.ready(&id));
    }
    let ordinary = site.fixture.bot("ordinary");
    let agent = site.fixture.ready_workspace(workspace_spec("builder"));
    let own = |name: &str| {
        (
            200,
            json!([{"name":"bots","url":format!("{PREFIX}{name}"),"revision":1,"signedIn":true}]),
        )
    };
    let pods: Vec<String> = made
        .iter()
        .map(|bot| site.fixture.leased_pod_token(bot))
        .collect();
    for (pod, name) in pods.iter().zip(["recipes", "film"]) {
        // Not the installation's connector of the same name, nor the default ones.
        assert_eq!(site.catalog(pod), own(name));
        assert_eq!(
            site.token(pod, json!({"name":"bots"})),
            (200, json!({"accessToken":connector_token(name)}))
        );
        for other in ["linear", "", PREFIX, "recipes", "film"] {
            assert_eq!(site.token(pod, json!({"name":other})).0, 403);
        }
        // The site refused it, and there is no other to get.
        let rejected = json!({"name":"bots","rejectedToken":connector_token(name)});
        let (status, answer) = site.token(pod, rejected);
        assert_eq!(status, 401, "{answer}");
        assert!(!answer.to_string().contains("connector-token"));
        let earlier = json!({"name":"bots","rejectedToken":"an earlier one"});
        assert_eq!(site.token(pod, earlier).0, 200);
        // It has no control, as `adm create --no-control` (ADM-378).
        assert_eq!(
            site.call(pod, "GET", "/v1/runtime/bots", &Value::Null).0,
            403
        );
    }
    // Every other Pod gets the installation's, and never one of these.
    for other in [&ordinary, &agent] {
        let pod = site.fixture.leased_pod_token(other);
        let (_, catalog) = site.catalog(&pod);
        assert!(
            !catalog.to_string().contains("bots.example.com"),
            "{catalog}"
        );
        let (status, answer) = site.token(&pod, json!({"name":"bots"}));
        assert_eq!(
            (status, answer),
            (200, json!({"accessToken":"installation-token"}))
        );
    }
    let of_nobody = json!({"name":"bots"});
    for caller in [
        "synthetic-lifecycle-token",
        &key,
        &bot_key("recipes"),
        "nobody-reviewed-this",
        "target-token:adm-none:5c4d3e2f-1a0b-4c9d-8e7f-6a5b4c3d2e1f",
    ] {
        let (status, answer) = site.token(caller, of_nobody.clone());
        assert!(status >= 400, "{answer}");
        assert!(!answer.to_string().contains("connector-token"), "{answer}");
    }

    // After a lifecycle restart, an update and a new Pod.
    site.fixture.restart();
    let id = made[0]["id"].as_str().unwrap();
    let mut update = json!({"image":"ghcr.io/example/adm-bot:v9.9.10"});
    update["workspace_image"] = "ghcr.io/example/adm-workspace:v9.9.10".into();
    let updated = site.fixture.admitted("update", id, update);
    site.fixture.operation_reaches(&updated, "completed");
    let record = site.fixture.record(id);
    assert_eq!(record["image"], "ghcr.io/example/adm-bot:v9.9.10");
    assert_eq!(record["own_connector"], made[0]["own_connector"]);
    let uid = uuid::Uuid::new_v4().to_string();
    fs::write(site.fixture.file("expected-pod-uid"), &uid).unwrap();
    let pod = format!(
        "target-token:{}:{uid}",
        record["namespace"].as_str().unwrap()
    );
    let lease = format!("/v1/workspaces/{id}/runtime/lease");
    let (status, answer) = site.call(&pod, "POST", &lease, &json!({"holder":uid}));
    assert_eq!(status, 200, "{answer}");
    assert_eq!(site.catalog(&pod), own("recipes"));
    assert_eq!(
        site.token(&pod, of_nobody).1["accessToken"],
        connector_token("recipes")
    );

    // A bot made by a maker's key before ADM-405 (no browser_image) keeps having
    // no browser on a plain update, and keeps its own connector when given one
    // with `adm update-workspace --browser`.
    let film_id = made[1]["id"].as_str().unwrap();
    let film_ns = made[1]["namespace"].as_str().unwrap();
    site.fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_remove(spec,'$.browser_image') WHERE id=?1",
            [film_id],
        )
        .unwrap();
    let plain_update = site.fixture.admitted(
        "update",
        film_id,
        json!({"image":"ghcr.io/example/adm-bot:v9.9.9"}),
    );
    site.fixture.operation_reaches(&plain_update, "completed");
    assert!(
        site.fixture.record(film_id).get("browser_image").is_none(),
        "pre-existing maker bot must keep no browser on plain update"
    );
    site.adm_ok(&["update-workspace", "film", "--browser"]);
    let film_after = site.fixture.record(film_id);
    assert_eq!(
        film_after["browser_image"],
        "ghcr.io/example/adm-code:v9.9.9"
    );
    assert_eq!(film_after["own_connector"], made[1]["own_connector"]);
    let live: Value =
        serde_json::from_slice(&fs::read(site.fixture.file("live.json")).unwrap()).unwrap();
    assert_eq!(
        live[format!("apps.v1.Deployment.{film_ns}.browser")]["spec"]["replicas"],
        1
    );
    let film_uid = uuid::Uuid::new_v4().to_string();
    fs::write(site.fixture.file("expected-pod-uid"), &film_uid).unwrap();
    let film_pod = format!("target-token:{film_ns}:{film_uid}");
    let (status, answer) = site.call(
        &film_pod,
        "POST",
        &format!("/v1/workspaces/{film_id}/runtime/lease"),
        &json!({"holder":film_uid}),
    );
    assert_eq!(status, 200, "{answer}");
    assert_eq!(site.catalog(&film_pod), own("film"));
    assert_eq!(
        site.token(&film_pod, json!({"name":"bots"})).1["accessToken"],
        connector_token("film")
    );

    // Deleted with `adm`, not with the key: the token goes at once, before the
    // Pod does, and the bot's own key stops.
    fs::write(site.fixture.file("fail-namespace-delete"), "").unwrap();
    site.adm_ok(&["destroy", "recipes"]);
    let kept: Vec<String> = site
        .fixture
        .database()
        .prepare("SELECT bot_id FROM bot_connectors")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(kept, [made[1]["id"].as_str().unwrap()]);
    wait_for(|| (!site.database_has(&connector_token("recipes"))).then_some(()));
    assert!(site.token(&pod, json!({"name":"bots"})).0 >= 400);
    let status = site.call(
        &bot_key("recipes"),
        "GET",
        "/v1/bot-key/status",
        &Value::Null,
    );
    refused(status, 410, "BOT_DELETED");
    // The other one's is still there.
    assert!(site.database_has(&connector_token("film")));
}

/// "See, message, change or delete any workspace it didn't make."
#[test]
fn a_bot_makers_key_opens_its_four_calls_and_nothing_else() {
    let site = Site::start();
    let key = site.key(&[]);
    let made = site.accepted(&key, &new_bot("recipes", "claude", "opus"));
    let made = site.ready(&made);
    let ordinary = site.fixture.bot("ordinary");
    let agent = site.fixture.ready_workspace(workspace_spec("builder"));
    let mut spec = workspace_spec("reader");
    spec["role"] = "bot".into();
    spec["no_control"] = true.into();
    let reader = site.fixture.ready_workspace(spec);
    // Another maker's bot.
    let url = "https://other.example.com/mcp/";
    let other_key = site.adm_ok(&["bot-maker-key", "create", "others", "--connector-url", url]);
    let other_key = other_key.trim_end();
    let theirs = with(
        new_bot("theirs", "claude", "opus"),
        "/connector/url",
        format!("{url}theirs").into(),
    );
    let theirs = site.accepted(other_key, &theirs);
    let theirs = site.ready(&theirs);

    let before = site.state();
    for workspace in [&made, &ordinary, &agent, &reader, &theirs] {
        let id = workspace["id"].as_str().unwrap();
        for (method, path, body) in contract::ROUTES {
            if path.starts_with("/v1/bot-maker/") || *path == "/health" {
                continue;
            }
            let path = ["{alpha}", "{boss}", "{nowhere}"]
                .iter()
                .fold((*path).to_owned(), |path, name| path.replace(name, id));
            let body = match *body {
                "" => Value::Null,
                body => serde_json::from_str(body).unwrap(),
            };
            refused(site.call(&key, method, &path, &body), 401, "UNAUTHORIZED");
        }
        for (method, path) in [
            ("GET", format!("{BOTS}/{id}")),
            ("PATCH", format!("{BOTS}/{id}")),
            ("DELETE", format!("{BOTS}/{id}/")),
            ("DELETE", format!("{BOTS}/{id}?force=1")),
            ("DELETE", BOTS.to_owned()),
            ("GET", format!("{BOTS}?all=1")),
            ("POST", "/v1/bot-maker/choices".to_owned()),
        ] {
            refused(
                site.call(&key, method, &path, &json!({})),
                401,
                "UNAUTHORIZED",
            );
        }
    }
    assert_eq!(site.names(&key), ["recipes"]);
    assert_eq!(site.names(other_key), ["theirs"]);
    // All the same answer, so an ID that exists can't be told from another.
    let nowhere = "0".repeat(32);
    let unknown = site.delete(&key, &nowhere);
    refused(unknown.clone(), 404, "BOT_NOT_FOUND");
    for workspace in [&ordinary, &agent, &reader, &theirs] {
        assert_eq!(
            site.delete(&key, workspace["id"].as_str().unwrap()),
            unknown
        );
    }
    for not_an_id in ["builder", "ordinary", "recipes", "x"] {
        assert_eq!(site.delete(&key, not_an_id), unknown);
    }
    assert_eq!(site.state(), before);

    // Nobody else gets in: no operator, Pod or bot's key, and no guess.
    let (_, digits) = key.split_once('_').unwrap();
    let pods = [&made, &ordinary, &agent].map(|w| site.fixture.leased_pod_token(w));
    let body = new_bot("sneaky", "claude", "opus");
    let id = made["id"].as_str().unwrap();
    for caller in [
        "synthetic-lifecycle-token",
        &pods[0],
        &pods[1],
        &pods[2],
        &bot_key("recipes"),
        digits,
        "admmaker_",
        &format!("admbot_{digits}"),
        &format!("{key}0"),
        &key[..key.len() - 1],
        &format!("admmaker_{}", "0".repeat(64)),
    ] {
        refused(site.make(caller, &body), 401, "UNAUTHORIZED");
        refused(site.delete(caller, id), 401, "UNAUTHORIZED");
        for path in [BOTS, "/v1/bot-maker/choices"] {
            refused(
                site.call(caller, "GET", path, &Value::Null),
                401,
                "UNAUTHORIZED",
            );
        }
        // And only the operator makes such a key.
        if caller != "synthetic-lifecycle-token" {
            let wanted = json!({"name":"mine","connectorUrl":PREFIX,"maxBots":10});
            let answer = site.call(caller, "POST", "/v1/bot-maker-keys", &wanted);
            refused(answer, 401, "UNAUTHORIZED");
        }
    }
    assert_eq!(site.state(), before);
}

/// The third "Done when" point, and a revoke between a create's checks and its save.
#[test]
fn a_revoked_key_makes_nothing_and_its_bots_go_on() {
    let site = Site::start();
    let key = site.key(&[]);
    let id = site.accepted(&key, &new_bot("recipes", "claude", "opus"));
    let bot = site.ready(&id);
    let pod = site.fixture.leased_pod_token(&bot);
    let listed = site.adm_ok(&["bot-maker-key", "list"]);
    assert!(
        listed.contains("bots") && listed.contains(PREFIX) && listed.contains("1 of 10"),
        "{listed}"
    );
    site.adm_refused(
        &["bot-maker-key", "create", "bots", "--connector-url", PREFIX],
        "has a key already",
    );

    // Past every check, then revoked, then saved: nothing is made.
    fs::write(site.fixture.file("hold-catalog"), "").unwrap();
    let before = site.state();
    let revoked = thread::scope(|scope| {
        let _ = fs::remove_file(site.fixture.file("catalog-asked"));
        let late = scope.spawn(|| site.make(&key, &new_bot("late", "pi", "openai/gpt-6")));
        wait_for(|| site.fixture.file("catalog-asked").exists().then_some(()));
        let revoked = site.adm_ok(&["bot-maker-key", "revoke", "bots"]);
        fs::remove_file(site.fixture.file("hold-catalog")).unwrap();
        refused(late.join().unwrap(), 401, "UNAUTHORIZED");
        revoked
    });
    assert!(
        revoked.contains("1 bot") && revoked.contains("adm bot-key revoke recipes"),
        "{revoked}"
    );
    assert_eq!(site.state(), before);
    refused(
        site.make(&key, &new_bot("recipes", "claude", "opus")),
        401,
        "UNAUTHORIZED",
    );
    refused(site.delete(&key, &id), 401, "UNAUTHORIZED");
    for path in [BOTS, "/v1/bot-maker/choices"] {
        refused(
            site.call(&key, "GET", path, &Value::Null),
            401,
            "UNAUTHORIZED",
        );
    }
    assert!(site.adm_ok(&["bot-maker-key", "list"]).contains("revoked"));
    site.adm_refused(&["bot-maker-key", "revoke", "bots"], "no key");

    // The bot, its connector and its own key go on.
    assert_eq!(site.fixture.record(&id)["phase"], "ready");
    assert_eq!(
        site.token(&pod, json!({"name":"bots"})).1["accessToken"],
        connector_token("recipes")
    );
    let message = json!({"requestId":"after","text":"Still there?"});
    let sent = site.call(
        &bot_key("recipes"),
        "POST",
        "/v1/bot-key/messages",
        &message,
    );
    assert_eq!(sent.0, 202, "{}", sent.1);

    // A new key under that name is for the same bots, and the same address.
    site.adm_refused(
        &[
            "bot-maker-key",
            "create",
            "bots",
            "--connector-url",
            "https://evil.example/",
        ],
        PREFIX,
    );
    let next = site.key(&["--max-bots", "2"]);
    assert_ne!(next, key);
    refused(
        site.call(&key, "GET", BOTS, &Value::Null),
        401,
        "UNAUTHORIZED",
    );
    assert_eq!(site.names(&next), ["recipes"]);
    assert_eq!(
        site.accepted(&next, &new_bot("recipes", "claude", "opus")),
        id
    );
    assert_eq!(site.delete(&next, &id).0, 202);

    // What a key may be for.
    for (name, url, expected) in [
        ("Bots", PREFIX, "names use"),
        ("bot", PREFIX, "bot"),
        ("manager", PREFIX, "manager"),
        ("browser", PREFIX, "browser"),
        ("x", "http://bots.example.com/mcp/", "https"),
        ("x", "https://bots.example.com/mcp", "end in /"),
        ("x", "https://bots.example.com:8443/mcp/", "port"),
        ("x", "https://me@bots.example.com/mcp/", "user"),
        ("x", "https://bots.example.com/mcp/?a=/", "query"),
        (
            "x",
            "https://bots.example.com/a/../mcp/",
            "https://bots.example.com/mcp/",
        ),
    ] {
        site.adm_refused(
            &["bot-maker-key", "create", name, "--connector-url", url],
            expected,
        );
    }
    for limit in ["0", "101"] {
        let url = ["--connector-url", PREFIX, "--max-bots", limit];
        site.adm_refused(
            &[&["bot-maker-key", "create", "x"], &url[..]].concat(),
            "100",
        );
    }
}

/// The fourth "Done when" point.
#[test]
fn no_key_or_token_is_shown_logged_or_handed_to_a_process() {
    use std::os::unix::fs::PermissionsExt;
    let site = Site::start();
    let key = site.key(&[]);
    let body = new_bot("recipes", "claude", "opus");
    let id = site.accepted(&key, &body);
    let bot = site.ready(&id);
    let failing = new_bot("film", "pi", "openai/gpt-6");
    fs::write(site.fixture.file("fail-wait"), "").unwrap();
    let failed = site.accepted(&key, &failing);
    site.status_reaches(&key, &failed, "failed");
    fs::remove_file(site.fixture.file("fail-wait")).unwrap();
    let pod = site.fixture.leased_pod_token(&bot);
    site.token(
        &pod,
        json!({"name":"bots","rejectedToken":connector_token("recipes")}),
    );

    let inspected = site.adm_ok(&["inspect", "recipes"]);
    assert!(
        inspected.contains(&format!("bots, its own ({PREFIX}recipes)")),
        "{inspected}"
    );
    let mut seen = vec![
        ("inspect", inspected),
        ("list", site.adm_ok(&["list", "--all"])),
        ("list --json", site.adm_ok(&["list", "--all", "--json"])),
        (
            "inspect --json",
            site.adm_ok(&["inspect", "recipes", "--json"]),
        ),
        ("status", site.adm_ok(&["status", "film", "--json"])),
        ("keys", site.adm_ok(&["bot-maker-key", "list"])),
        ("timeline", site.adm_ok(&["timeline", "--json"])),
        ("log", service_log(site.fixture.root.path())),
        // The arguments of every process, and everything Kubernetes holds.
        (
            "kubectl",
            fs::read_to_string(site.fixture.file("kubectl-invocations")).unwrap(),
        ),
        (
            "objects",
            fs::read_to_string(site.fixture.file("live.json")).unwrap(),
        ),
    ];
    // The records behind them: a workspace's and its operations'.
    let database = site.fixture.database();
    for (table, column) in [("workspaces", "spec"), ("lifecycle_operations", "request")] {
        let rows: Vec<String> = database
            .prepare(&format!("SELECT {column} FROM {table}"))
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        seen.push((table, rows.join("\n")));
    }
    let (_, key_digits) = key.split_once('_').unwrap();
    for (what, text) in &seen {
        assert!(!text.is_empty(), "{what}");
        for secret in [
            key_digits,
            &bot_key("recipes")[7..],
            &bot_key("film")[7..],
            &connector_token("recipes"),
            &connector_token("film"),
            PRIVATE,
        ] {
            assert!(!text.contains(secret), "{what} shows a secret: {text}");
        }
    }
    let log = &seen[7].1;
    assert!(log.contains("bot maker bots made bot recipes"), "{log}");

    // Of the keys the database has hashes; only its owner can read the tokens.
    for secret in [key_digits, &bot_key("recipes")[7..], &bot_key("film")[7..]] {
        assert!(!site.database_has(secret));
    }
    for entry in fs::read_dir(site.fixture.file("state")).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name().into_string().unwrap();
        if name.starts_with("workspaces.sqlite") {
            let mode = entry.metadata().unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "{name}");
        }
    }
}
