//! A bot's own browser Pod (`adm create --role bot --browser`, ADM-404):
//! lifecycle admission, survival across update/stop/start/restart, refusal for
//! coding agents and caller-supplied browser_image, and refreshing
//! `browser-isolation` when the cluster's addresses change.

use super::*;

const RELEASE: &str = "v9.9.9";
const CODE_IMAGE: &str = "ghcr.io/example/adm-code:v9.9.9";

struct BrowserInstallation {
    fixture: MaintenanceFixture,
    proxy: u16,
}

impl BrowserInstallation {
    fn start() -> Self {
        let authority = format!("http://127.0.0.1:{}", contract::serve(contract::authority));
        let fixture = with_power_runner(start_maintenance_fixture_with_env(
            Some(RELEASE),
            &[
                ("ADM_PROVIDER_AUTH_URL", &authority),
                ("ADM_CODE_IMAGE", CODE_IMAGE),
            ],
        ));
        fs::write(fixture.file("expected-namespace"), "adm-none").unwrap();
        let proxy = start_lifecycle_proxy(fixture.root.path(), fixture.port);
        Self { fixture, proxy }
    }

    #[track_caller]
    fn adm(&self, arguments: &[&str]) -> String {
        let output = run_released_adm(&self.fixture, RELEASE, self.proxy, arguments);
        let report = update_report(&self.fixture, &output);
        assert!(output.status.success(), "adm {arguments:?}: {report}");
        String::from_utf8(output.stdout).unwrap()
    }

    #[track_caller]
    fn adm_refused(&self, arguments: &[&str], expected: &str) {
        let output = run_released_adm(&self.fixture, RELEASE, self.proxy, arguments);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            !output.status.success() && stderr.contains(expected),
            "adm {arguments:?} should fail with {expected:?}: {stderr}"
        );
    }

    fn created(&self, name: &str) -> Value {
        let id = self
            .fixture
            .database()
            .query_row(
                "SELECT id FROM workspaces WHERE json_extract(spec,'$.name')=?1",
                [name],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        self.fixture.phase_reaches(&id, "ready")
    }

    fn live(&self) -> Value {
        serde_json::from_slice(&fs::read(self.fixture.file("live.json")).unwrap()).unwrap()
    }

    fn browser_replicas(&self, workspace: &Value) -> Option<u64> {
        self.live()[format!(
            "apps.v1.Deployment.{}.browser",
            workspace["namespace"].as_str().unwrap()
        )]["spec"]["replicas"]
            .as_u64()
    }

    fn next_pod_token(&self, bot: &Value) -> String {
        let uid = uuid::Uuid::new_v4().to_string();
        fs::write(self.fixture.file("expected-pod-uid"), &uid).unwrap();
        let token = format!("target-token:{}:{uid}", bot["namespace"].as_str().unwrap());
        let lease = format!(
            "/v1/workspaces/{}/runtime/lease",
            bot["id"].as_str().unwrap()
        );
        let (status, answer) =
            self.fixture
                .with_token(&token, "POST", &lease, &json!({"holder":uid}));
        assert_eq!(status, 200, "{answer}");
        token
    }
}

#[test]
fn bot_browser_survives_update_stop_start_and_lifecycle_restart() {
    let mut installation = BrowserInstallation::start();
    let plain = installation.fixture.bot("plain");

    // Create a bot with --browser (and --no-control together).
    installation.adm(&[
        "create",
        "scout",
        "--role",
        "bot",
        "--harness",
        "pi",
        "--browser",
        "--no-control",
        "--no-attach",
    ]);
    let scout = installation.created("scout");
    let id = scout["id"].as_str().unwrap();
    let namespace = scout["namespace"].as_str().unwrap();
    assert_eq!(scout["browser_image"], CODE_IMAGE, "{scout}");
    assert_eq!(scout["no_control"], true, "{scout}");
    assert!(plain.get("browser_image").is_none(), "{plain}");
    assert_eq!(installation.browser_replicas(&scout), Some(1));
    assert_eq!(installation.browser_replicas(&plain), None);

    // Inspect prints "Browser: yes" or "Browser: none".
    let inspected = installation.adm(&["inspect", "scout"]);
    assert!(inspected.contains("  Browser: yes"), "{inspected}");
    let inspected_plain = installation.adm(&["inspect", "plain"]);
    assert!(
        inspected_plain.contains("  Browser: none"),
        "{inspected_plain}"
    );

    // Simulate the bot having started on an older release image, then update-workspace.
    installation
        .fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.image','ghcr.io/example/adm-bot:v9.9.8','$.browser_image','ghcr.io/example/adm-code:v9.9.8') WHERE id=?1",
            [id],
        )
        .unwrap();
    installation.adm(&["update-workspace", "scout"]);
    let updated = installation.fixture.record(id);
    assert_eq!(updated["image"], "ghcr.io/example/adm-bot:v9.9.9");
    assert_eq!(updated["browser_image"], CODE_IMAGE);
    assert_eq!(installation.browser_replicas(&scout), Some(1));
    let browser_container = &installation.live()[format!("apps.v1.Deployment.{namespace}.browser")]
        ["spec"]["template"]["spec"]["containers"][0];
    assert_eq!(browser_container["image"], CODE_IMAGE);

    // Stopping the bot scales both workspace and browser Deployments to 0.
    installation.fixture.stop_directly(id);
    assert_eq!(installation.fixture.replicas(&scout).0, Some(0));
    assert_eq!(installation.browser_replicas(&scout), Some(0));

    // Starting it scales both back to 1.
    let start = installation.fixture.admitted("start", id, json!({}));
    let _token = installation.next_pod_token(&scout);
    installation.fixture.operation_reaches(&start, "completed");
    assert_eq!(installation.fixture.replicas(&scout).0, Some(1));
    assert_eq!(installation.browser_replicas(&scout), Some(1));

    // Rename + lifecycle restart keeps browser_image intact.
    installation.adm(&["rename", "scout", "watcher"]);
    installation.fixture.restart();
    assert_eq!(installation.fixture.record(id)["browser_image"], CODE_IMAGE);
    let inspected = installation.adm(&["inspect", "watcher"]);
    assert!(inspected.contains("  Browser: yes"), "{inspected}");
}

#[test]
fn browser_is_only_for_bots_and_image_never_comes_from_caller() {
    let installation = BrowserInstallation::start();

    // CLI refuses --browser for a coding agent.
    installation.adm_refused(
        &[
            "create",
            "coder",
            "--harness",
            "pi",
            "--browser",
            "--no-attach",
        ],
        "--browser is only for bots",
    );

    // API refuses browser: true for a coding agent.
    let mut coding_spec = workspace_spec("coder");
    coding_spec["browser"] = true.into();
    let (status, answer) = installation.fixture.admin(
        "POST",
        "/v1/operations",
        Some(&json!({
            "operationId": uuid::Uuid::new_v4().to_string(),
            "kind": "create",
            "spec": coding_spec,
        })),
    );
    assert_eq!(status, 400, "{answer}");
    assert!(
        answer.to_string().contains("--browser is only for bots"),
        "{answer}"
    );

    // API refuses caller-supplied browser_image.
    let mut forged = workspace_spec("forged");
    forged["role"] = "bot".into();
    forged["browser"] = true.into();
    forged["browser_image"] = "evil.example/browser:latest".into();
    let (status, answer) = installation.fixture.admin(
        "POST",
        "/v1/operations",
        Some(&json!({
            "operationId": uuid::Uuid::new_v4().to_string(),
            "kind": "create",
            "spec": forged,
        })),
    );
    assert_eq!(status, 400, "{answer}");
    assert!(
        answer.to_string().contains("browser_image"),
        "browser_image must be rejected as an unknown caller field: {answer}"
    );

    // Repeated create with a different --browser choice on an unfinished create is refused.
    let mut failed_spec = workspace_spec("retrying");
    failed_spec["role"] = "bot".into();
    failed_spec["browser"] = true.into();
    let bot = installation.fixture.ready_workspace(failed_spec.clone());
    let id = bot["id"].as_str().unwrap();
    installation
        .fixture
        .database()
        .execute(
            "UPDATE workspaces SET phase='failed', spec=json_set(spec,'$.phase','failed') WHERE id=?1",
            [id],
        )
        .unwrap();
    let mut without_browser = workspace_spec("retrying");
    without_browser["role"] = "bot".into();
    let (status, answer) = installation.fixture.admin(
        "POST",
        "/v1/operations",
        Some(&json!({
            "operationId": uuid::Uuid::new_v4().to_string(),
            "kind": "create",
            "spec": without_browser,
        })),
    );
    assert_eq!(status, 400, "{answer}");
    assert!(answer.to_string().contains("different options"), "{answer}");
}

#[test]
fn browser_isolation_closes_a_new_nodes_address_and_ignores_allowed_cidrs_and_api() {
    let authority = format!("http://127.0.0.1:{}", contract::serve(contract::authority));
    let fixture = start_maintenance_fixture_with_env(
        Some("v9.9.8"),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority),
            ("ADM_CODE_IMAGE", CODE_IMAGE),
        ],
    );
    let root = fixture.root.path();
    fixture.put_cluster_network(&cluster_network(&[FIRST_NODE]));

    let mut bot_spec = workspace_spec("browser-bot");
    bot_spec["role"] = json!("bot");
    bot_spec["browser"] = json!(true);
    let bot = fixture.ready_workspace(bot_spec);
    let namespace = bot["namespace"].as_str().unwrap();

    let browser_policy_egress = || -> Vec<Value> {
        let live: Value =
            serde_json::from_slice(&fs::read(root.join("live.json")).unwrap()).unwrap();
        let policy =
            &live[format!("networking.k8s.io.v1.NetworkPolicy.{namespace}.browser-isolation")];
        policy["spec"]["egress"]
            .as_array()
            .unwrap_or_else(|| panic!("no browser-isolation policy: {policy}"))
            .clone()
    };

    let initial_except = json!([
        "10.0.0.0/8",
        "11.42.0.0/24",
        "11.43.0.0/16",
        "100.64.0.0/10",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.168.0.0/16",
    ]);
    let egress = browser_policy_egress();
    assert_eq!(egress.len(), 2, "{egress:?}");
    assert_eq!(egress[1]["to"][0]["ipBlock"]["except"], initial_except);
    assert_eq!(
        egress[1]["ports"],
        json!([{"protocol": "TCP", "port": 80}, {"protocol": "TCP", "port": 443}])
    );

    // Opening egress-allowed-cidrs and kubernetes-api-workspaces opens them for
    // the bot's own Pod, NEVER for the browser's Pod.
    let (set, output) = fixture.adm(&[
        "settings",
        "set",
        "egress-allowed-cidrs",
        "192.168.7.0/24, 172.20.0.9/32",
    ]);
    assert!(set, "{output}");
    let (set, output) = fixture.adm(&[
        "settings",
        "set",
        "kubernetes-api-workspaces",
        "browser-bot",
    ]);
    assert!(set, "{output}");
    assert_eq!(fixture.address_rules(&bot).len(), 5);
    let egress_after_settings = browser_policy_egress();
    assert_eq!(egress_after_settings.len(), 2, "{egress_after_settings:?}");
    assert_eq!(
        egress_after_settings[1]["to"][0]["ipBlock"]["except"],
        initial_except
    );

    // When a new node joins, browser-isolation is re-applied with its address
    // and Pod CIDR closed.
    let joined = ("node-b", "198.51.100.4", "11.42.1.0/24");
    fixture.put_cluster_network(&cluster_network(&[FIRST_NODE, joined]));
    let closed_with_new_node = json!([
        "10.0.0.0/8",
        "11.42.0.0/24",
        "11.42.1.0/24",
        "11.43.0.0/16",
        "100.64.0.0/10",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "198.51.100.4/32",
    ]);
    wait_for(|| {
        let egress = browser_policy_egress();
        (egress.len() == 2 && egress[1]["to"][0]["ipBlock"]["except"] == closed_with_new_node)
            .then_some(())
    });
}

#[test]
fn update_workspace_browser_adds_browser_to_bots_and_refuses_coding_agents() {
    let installation = BrowserInstallation::start();
    let make_bot = |name: &str| {
        installation.adm(&[
            "create",
            name,
            "--role",
            "bot",
            "--harness",
            "pi",
            "--no-attach",
        ]);
        installation.created(name)
    };
    let first = make_bot("first");
    let second = make_bot("second");
    let plain = make_bot("plain");
    let coder = installation
        .fixture
        .ready_workspace(workspace_spec("coder"));

    let op_count = || -> i64 {
        installation
            .fixture
            .database()
            .query_row("SELECT COUNT(*) FROM lifecycle_operations", [], |row| {
                row.get(0)
            })
            .unwrap()
    };

    // Refused for a coding agent — also when mixed with a bot — before anything changes.
    let ops_before = op_count();
    installation.adm_refused(
        &["update-workspace", "coder", "--browser"],
        "--browser is only for bots",
    );
    installation.adm_refused(
        &["update-workspace", "plain", "coder", "--browser"],
        "--browser is only for bots",
    );
    assert_eq!(op_count(), ops_before);
    assert!(
        installation
            .fixture
            .record(plain["id"].as_str().unwrap())
            .get("browser_image")
            .is_none()
    );
    assert_eq!(installation.browser_replicas(&plain), None);

    // Direct API also refuses browser: true on an update of a coding workspace.
    let (status, answer) = installation.fixture.admin(
        "POST",
        "/v1/operations",
        Some(&json!({
            "operationId": uuid::Uuid::new_v4().to_string(),
            "kind": "update",
            "workspaceId": coder["id"],
            "image": CODE_IMAGE,
            "browser": true,
        })),
    );
    assert_eq!(status, 400, "{answer}");
    assert!(
        answer.to_string().contains("--browser is only for bots"),
        "{answer}"
    );
    assert_eq!(op_count(), ops_before);

    // Updating several bots in one command with --browser gives each a browser
    // while keeping its identity, volume/namespace and connectors.
    installation.adm(&["update-workspace", "first", "second", "--browser"]);
    for bot in [&first, &second] {
        let id = bot["id"].as_str().unwrap();
        let namespace = bot["namespace"].as_str().unwrap();
        let record = installation.fixture.record(id);
        assert_eq!(record["browser_image"], CODE_IMAGE, "{record}");
        assert_eq!(record["namespace"], namespace);
        assert_eq!(record["connectors"], bot["connectors"]);
        assert_eq!(installation.browser_replicas(bot), Some(1));
        let live = installation.live();
        assert_eq!(
            live[format!("apps.v1.Deployment.{namespace}.browser")]["spec"]["template"]["spec"]["containers"]
                [0]["image"],
            CODE_IMAGE
        );
        assert!(
            live.get(format!("v1.Service.{namespace}.browser"))
                .is_some()
        );
        assert!(
            live.get(format!(
                "networking.k8s.io.v1.NetworkPolicy.{namespace}.browser-isolation"
            ))
            .is_some()
        );
        assert!(
            live.get(format!(
                "networking.k8s.io.v1.NetworkPolicy.{namespace}.browser-access"
            ))
            .is_some()
        );
        let runtime: Value = serde_json::from_str(
            live[format!("v1.ConfigMap.{namespace}.workspace-runtime")]["data"]["workspace.json"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            runtime["browserUrl"], "http://browser:8931/mcp",
            "{runtime}"
        );
        let inspected = installation.adm(&["inspect", bot["name"].as_str().unwrap()]);
        assert!(inspected.contains("  Browser: yes"), "{inspected}");
    }

    // Repeating the command changes nothing more.
    let ops_after_browser = op_count();
    let repeated = installation.adm(&["update-workspace", "first", "second", "--browser"]);
    assert!(repeated.contains("already current"), "{repeated}");
    assert_eq!(op_count(), ops_after_browser);

    // An update without --browser on a bot without a browser updates it and gives it no browser.
    let plain_id = plain["id"].as_str().unwrap();
    installation
        .fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.image','ghcr.io/example/adm-bot:v9.9.8') WHERE id=?1",
            [plain_id],
        )
        .unwrap();
    installation.adm(&["update-workspace", "plain"]);
    let updated_plain = installation.fixture.record(plain_id);
    assert_eq!(updated_plain["image"], "ghcr.io/example/adm-bot:v9.9.9");
    assert!(
        updated_plain.get("browser_image").is_none(),
        "{updated_plain}"
    );
    assert_eq!(installation.browser_replicas(&plain), None);
}

#[test]
fn update_workspace_moves_browser_image_for_custom_role_image_bot() {
    let registry = FakeRegistry::start();
    let path = "nwylynko/custom-bot";
    let custom_repo = format!("ghcr.io/{path}");
    let authority = TcpListener::bind("127.0.0.1:0").unwrap();
    let authority_url = format!("http://{}", authority.local_addr().unwrap());
    support::serve_github_login(
        authority,
        Some(json!({"account":"octo","token":SYNTHETIC_GITHUB_TOKEN})),
    );
    let fixture = with_power_runner(start_maintenance_fixture_with_env(
        Some(RELEASE),
        &[
            ("ADM_PROVIDER_AUTH_URL", &authority_url),
            ("ADM_GHCR_URL", &registry.url),
            ("ADM_CODE_IMAGE", CODE_IMAGE),
        ],
    ));
    let proxy = start_lifecycle_proxy(fixture.root.path(), fixture.port);
    let digest = registry.publish(path, &["latest"], json!({"build":"custom-1"}));
    let pinned = format!("{custom_repo}@{digest}");

    let mut spec = custom_workspace_spec("custom-bot", &pinned);
    spec["role"] = json!("bot");
    spec["browser"] = json!(true);
    let bot = fixture.ready_workspace(spec);
    let id = bot["id"].as_str().unwrap();
    let namespace = bot["namespace"].as_str().unwrap();

    // Put the live browser Deployment and stored record on an older release while
    // keeping the custom role image already on the current digest.
    let old_browser = "ghcr.io/example/adm-code:v9.9.8";
    fixture
        .database()
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.browser_image',?2) WHERE id=?1",
            rusqlite::params![id, old_browser],
        )
        .unwrap();
    let live_path = fixture.file("live.json");
    let mut live: Value = serde_json::from_slice(&fs::read(&live_path).unwrap()).unwrap();
    live[format!("apps.v1.Deployment.{namespace}.browser")]["spec"]["template"]["spec"]["containers"]
        [0]["image"] = json!(old_browser);
    fs::write(&live_path, serde_json::to_vec(&live).unwrap()).unwrap();

    // Plain `adm update-workspace` keeps the custom role image and moves the browser to CODE_IMAGE.
    let output = run_released_adm(
        &fixture,
        RELEASE,
        proxy,
        &["update-workspace", "custom-bot"],
    );
    let report = update_report(&fixture, &output);
    assert!(output.status.success(), "{report}");
    let updated = fixture.record(id);
    assert_eq!(updated["image"], pinned, "{updated}");
    assert_eq!(updated["browser_image"], CODE_IMAGE, "{updated}");
    let live: Value = serde_json::from_slice(&fs::read(&live_path).unwrap()).unwrap();
    assert_eq!(
        live[format!("apps.v1.Deployment.{namespace}.browser")]["spec"]["template"]["spec"]["containers"]
            [0]["image"],
        CODE_IMAGE
    );

    // Repeating leaves it running (already current).
    let repeated = run_released_adm(
        &fixture,
        RELEASE,
        proxy,
        &["update-workspace", "custom-bot"],
    );
    let stdout = String::from_utf8_lossy(&repeated.stdout);
    assert!(
        repeated.status.success() && stdout.contains("already current"),
        "{}",
        update_report(&fixture, &repeated)
    );
}

#[test]
fn resumed_browser_update_applies_browser_after_failure_and_lifecycle_restart() {
    let mut installation = BrowserInstallation::start();
    installation.adm(&[
        "create",
        "scout",
        "--role",
        "bot",
        "--harness",
        "pi",
        "--no-attach",
    ]);
    let scout = installation.created("scout");
    let id = scout["id"].as_str().unwrap();
    let namespace = scout["namespace"].as_str().unwrap();

    // Fail the rollout on the first attempt with --browser.
    fs::write(installation.fixture.file("fail-wait"), "yes").unwrap();
    let failed = run_released_adm(
        &installation.fixture,
        RELEASE,
        installation.proxy,
        &["update-workspace", "scout", "--browser"],
    );
    fs::remove_file(installation.fixture.file("fail-wait")).unwrap();
    assert!(!failed.status.success());
    let stderr = String::from_utf8_lossy(&failed.stderr);
    assert!(
        stderr.contains("--browser --operation-id "),
        "resume hint should include --browser: {stderr}"
    );
    let operation_id = stderr
        .split("--operation-id ")
        .nth(1)
        .unwrap_or_else(|| panic!("{stderr}"))
        .split('`')
        .next()
        .unwrap()
        .to_owned();

    // Restart the lifecycle halfway, then verify mismatched replay is refused
    // and resuming with --browser --operation-id finishes with the browser.
    installation.fixture.restart();
    installation.adm_refused(
        &["update-workspace", id, "--operation-id", &operation_id],
        "different request",
    );
    installation.adm(&[
        "update-workspace",
        id,
        "--browser",
        "--operation-id",
        &operation_id,
    ]);
    assert_eq!(installation.fixture.record(id)["browser_image"], CODE_IMAGE);
    assert_eq!(installation.browser_replicas(&scout), Some(1));
    let live = installation.live();
    assert_eq!(
        live[format!("apps.v1.Deployment.{namespace}.browser")]["spec"]["template"]["spec"]["containers"]
            [0]["image"],
        CODE_IMAGE
    );
    let runtime: Value = serde_json::from_str(
        live[format!("v1.ConfigMap.{namespace}.workspace-runtime")]["data"]["workspace.json"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        runtime["browserUrl"], "http://browser:8931/mcp",
        "{runtime}"
    );
}
