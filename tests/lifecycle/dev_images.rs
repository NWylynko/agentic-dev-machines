//! ADM-303: agents for a repository start from the image its `.dev-image`
//! names, once an operator allowed that.

use super::*;

const REPO: &str = "example/app";
const ALLOWED: &str = "ghcr.io/example/app-dev";
const RELEASES: &str = "/repos/NWylynko/agentic-dev-machines/releases";

struct Cluster {
    fixture: MaintenanceFixture,
    registry: FakeRegistry,
    /// What provider-auth answers about the file; without it, it has no answer.
    file: std::path::PathBuf,
    _answers: tempfile::TempDir,
}

/// Answers `path` with a status and body, for as long as the test runs.
fn serve(answer: impl Fn(&str) -> (&'static str, String) + Send + 'static) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            if let Some(request) = read_fake_server_request(&mut stream) {
                let (status, body) = answer(request.first_line.split(' ').nth(1).unwrap());
                answer_fake_server_request(&mut stream, status, body);
            }
        }
    });
    url
}

impl Cluster {
    /// `example/app` is registered; `sha-fresh` and `sha-aged` are ADM releases.
    fn start() -> Self {
        let registry = FakeRegistry::start();
        let answers = tempfile::tempdir().unwrap();
        let folder = answers.path().to_owned();
        let file = folder.join("dev-image.json");
        let read = file.clone();
        let authority = serve(move |path| match path {
            "/v1/connectors" => ("200 OK", "[]".into()),
            "/v1/runtime/repos/token" => (
                "200 OK",
                json!({"account":"octo","token":SYNTHETIC_GITHUB_TOKEN}).to_string(),
            ),
            "/v1/repos/dev-image" => match fs::read_to_string(&read) {
                Ok(answer) => ("200 OK", answer),
                Err(_) => ("503 Service Unavailable", "{}".into()),
            },
            _ => ("404 Not Found", "{}".into()),
        });
        let github = serve(|path| {
            let release = |tag: &str, made: &str| json!({"tag_name":tag,"created_at":made});
            match path.strip_prefix(RELEASES) {
                Some("/tags/sha-fresh") => (
                    "200 OK",
                    release("sha-fresh", "2099-01-01T00:00:00Z").to_string(),
                ),
                Some("/tags/sha-aged") => (
                    "200 OK",
                    release("sha-aged", "2020-01-01T00:00:00Z").to_string(),
                ),
                Some("?per_page=100") => ("200 OK", "[]".into()),
                _ => ("404 Not Found", "{}".into()),
            }
        });
        // GitHub's repositories are directories; example/app has one commit.
        let upstream = folder.join("example/app.git");
        fs::create_dir_all(&upstream).unwrap();
        git_in(&upstream, &["init", "--bare", "--initial-branch=main"]);
        let tree = git_in(&upstream, &["hash-object", "-w", "-t", "tree", "/dev/null"]);
        let commit = git_in(
            &upstream,
            &[
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "commit-tree",
                "-m",
                "first",
                &tree,
            ],
        );
        git_in(&upstream, &["update-ref", "refs/heads/main", &commit]);
        let instead = format!("url.file://{}/.insteadOf", folder.display());
        let bases = folder.join("bases");
        let fixture = start_maintenance_fixture_with_env(
            Some("v9.9.9"),
            &[
                ("ADM_PROVIDER_AUTH_URL", &authority),
                ("ADM_GHCR_URL", &registry.url),
                ("ADM_GITHUB_API_URL", &github),
                ("ADM_REPOSITORY_BASES", bases.to_str().unwrap()),
                ("GIT_CONFIG_NOSYSTEM", "1"),
                ("GIT_CONFIG_GLOBAL", "/dev/null"),
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", &instead),
                ("GIT_CONFIG_VALUE_0", "https://github.com/"),
                ("ADM_CODE_IMAGE", "ghcr.io/example/adm-code:v9.9.9"),
            ],
        );
        fixture
            .database()
            .execute(
                "INSERT INTO registered_repositories(repo,branch,added_at) VALUES(?1,'main',1)",
                [REPO],
            )
            .unwrap();
        Self {
            fixture,
            registry,
            file,
            _answers: answers,
        }
    }

    fn github_says(&self, answer: Value) {
        fs::write(&self.file, answer.to_string()).unwrap();
    }

    /// Publishes a build on ADM `release` and names it in the file.
    fn names_a_build_on(&self, release: &str) -> String {
        let digest = self.registry.publish(
            "example/app-dev",
            &[release],
            json!({"dev.adm.release":release}),
        );
        let image = format!("{ALLOWED}:{release}@{digest}");
        self.github_says(json!({"text":format!("{image}\n")}));
        image
    }

    fn allow(&self) {
        let (status, body) = self.fixture.admin(
            "PUT",
            &format!("/v1/repos/dev-image/{REPO}"),
            Some(&json!({"imageRepository":ALLOWED})),
        );
        assert_eq!(status, 200, "{body}");
        assert_eq!(body, json!({"repo":REPO,"imageRepository":ALLOWED}));
    }

    fn admit(&self, operation: &str, spec: &Value) -> (u16, Value) {
        self.fixture.admin(
            "POST",
            "/v1/operations",
            Some(&json!({"operationId":operation,"kind":"create","spec":spec})),
        )
    }

    fn create(&self, spec: &Value) -> (u16, Value) {
        self.admit(&uuid::Uuid::new_v4().to_string(), spec)
    }

    /// The image of the workspace an accepted create makes.
    #[track_caller]
    fn image_of(&self, (status, receipt): &(u16, Value)) -> String {
        assert_eq!(*status, 202, "{receipt}");
        let id = receipt["workspaceId"].as_str().unwrap();
        let (_, workspace) = self
            .fixture
            .admin("GET", &format!("/v1/workspaces/{id}"), None);
        workspace["image"].as_str().unwrap().to_owned()
    }
}

/// As `adm create NAME --repo example/app` sends it: no image, and the default.
fn spec(name: &str) -> Value {
    let mut spec = workspace_spec(name);
    let fields = spec.as_object_mut().unwrap();
    fields.remove("image");
    fields.insert("default_image".into(), json!("default-image"));
    fields.insert("repository".into(), json!(REPO));
    fields.insert("cwd".into(), json!(format!("/repos/{REPO}")));
    spec
}

fn warnings(receipt: &Value) -> String {
    receipt["warnings"].to_string()
}

#[test]
fn an_agent_starts_from_the_image_its_repository_names_once_that_is_allowed() {
    let cluster = Cluster::start();

    // A repository that names none works as before, whatever GitHub says.
    let created = cluster.create(&spec("no-answer"));
    assert_eq!(cluster.image_of(&created), "default-image");
    cluster.github_says(json!({"missing":true}));
    let created = cluster.create(&spec("no-file"));
    assert_eq!(cluster.image_of(&created), "default-image");
    assert!(created.1["warnings"].is_null(), "{}", created.1);

    // Its file alone doesn't choose what runs here.
    let first = cluster.names_a_build_on("sha-fresh");
    let created = cluster.create(&spec("not-allowed"));
    assert_eq!(cluster.image_of(&created), "default-image");
    assert!(
        warnings(&created.1).contains("adm repos dev-image example/app"),
        "{}",
        created.1
    );

    cluster.allow();
    let operation = uuid::Uuid::new_v4().to_string();
    let pinned = cluster.admit(&operation, &spec("pinned"));
    assert_eq!(cluster.image_of(&pinned), first);
    assert_eq!(
        pinned.1["image"],
        format!("{first} (from .dev-image of example/app)")
    );
    assert!(pinned.1["warnings"].is_null(), "{}", pinned.1);

    // Sent again after the file moved, it is still the same create.
    let aged = cluster.names_a_build_on("sha-aged");
    assert_ne!(aged, first);
    let again = cluster.admit(&operation, &spec("pinned"));
    assert_eq!(cluster.image_of(&again), first);
    assert_eq!(again.1["workspaceId"], pinned.1["workspaceId"]);

    // An old build still starts; it says how old and how to move it.
    let old = cluster.create(&spec("old"));
    assert_eq!(cluster.image_of(&old), aged);
    assert!(warnings(&old.1).contains("days old"), "{}", old.1);
    assert!(warnings(&old.1).contains("pull request"), "{}", old.1);
    cluster.names_a_build_on("sha-branch");
    let unknown = cluster.create(&spec("unknown-age"));
    assert_eq!(unknown.0, 202, "{}", unknown.1);
    assert!(warnings(&unknown.1).contains("age"), "{}", unknown.1);

    // A named image wins, and says that it isn't the repository's.
    let mut named = spec("named");
    named["image"] = json!("example.com/other:1");
    let named = cluster.create(&named);
    assert_eq!(cluster.image_of(&named), "example.com/other:1");
    assert!(warnings(&named.1).contains("not the image"), "{}", named.1);

    // Without --repo there is no repository to ask.
    let mut every = spec("every-repository");
    every["repository"] = Value::Null;
    every["cwd"] = json!("/repos");
    assert_eq!(cluster.image_of(&cluster.create(&every)), "default-image");

    // Nobody can claim where an image came from.
    let mut claimed = spec("claimed");
    claimed["image_from"] = json!("nowhere");
    assert_eq!(cluster.create(&claimed).0, 400);

    // Registered again, it has no permission.
    cluster
        .fixture
        .database()
        .execute("UPDATE workspaces SET phase='deleted'", [])
        .unwrap();
    let registry = format!("/v1/repos/registry/{REPO}");
    let (status, body) = cluster.fixture.admin("DELETE", &registry, None);
    assert_eq!(status, 200, "{body}");
    let allowed: i64 = cluster
        .fixture
        .database()
        .query_row("SELECT count(*) FROM repository_dev_images", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(allowed, 0);
}

/// Never another image instead: the create stops, says why, and quotes nothing
/// that is in the file.
#[test]
fn an_agent_does_not_start_when_the_allowed_image_cannot_be_had() {
    let cluster = Cluster::start();
    cluster.allow();
    let digest = format!("sha256:{}", "0a".repeat(32));
    for (answer, why) in [
        (json!({"missing":true}), "has no .dev-image"),
        (
            json!({"error":"GitHub answered 502"}),
            "GitHub answered 502",
        ),
        (json!({"text":"PRIVATE\n"}), "is not one line"),
        (
            json!({"text":format!("{ALLOWED}:latest\n")}),
            "is not one line",
        ),
        (
            json!({"text":format!("ghcr.io/example/PRIVATE@{digest}\n")}),
            "outside ghcr.io/example/app-dev",
        ),
        (
            json!({"text":format!("{ALLOWED}@{digest}\n")}),
            "not in its registry",
        ),
    ] {
        cluster.github_says(answer);
        let (status, refused) = cluster.create(&spec("refused"));
        assert_eq!(status, 409, "{refused}");
        let message = refused["error"]["message"].as_str().unwrap();
        assert!(message.contains(why), "{message}");
        assert!(message.contains("--image"), "{message}");
        assert!(!message.contains("PRIVATE"), "{message}");
    }
    let (_, listed) = cluster.fixture.admin("GET", "/v1/workspaces", None);
    assert_eq!(listed, json!([]));
}

#[test]
fn a_bots_agent_and_adm_create_get_the_repositorys_image() {
    let cluster = Cluster::start();
    let proxy = start_lifecycle_proxy(cluster.fixture.root.path(), cluster.fixture.port);
    let adm = |arguments: &[&str]| {
        let output = run_released_adm(&cluster.fixture, "v9.9.9", proxy, arguments);
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.status.success(), "adm {arguments:?}: {text}");
        text
    };
    let image = cluster.names_a_build_on("sha-fresh");
    let allowed = adm(&["repos", "dev-image", REPO, ALLOWED]);
    assert!(allowed.contains(ALLOWED), "{allowed}");
    let listed = adm(&["repos", "list"]);
    assert!(
        listed.contains(&format!(".dev-image from: {ALLOWED}")),
        "{listed}"
    );

    cluster.fixture.leased_bot("boss");
    let bots = |name: &str| {
        let mut spec = spec(name);
        spec.as_object_mut().unwrap().remove("default_image");
        cluster.fixture.as_bot(
            "POST",
            "/v1/runtime/operations",
            Some(
                &json!({"operationId":uuid::Uuid::new_v4().to_string(),"kind":"create","spec":spec}),
            ),
        )
    };
    assert_eq!(cluster.image_of(&bots("bots")), image);
    let (status, _) = cluster.fixture.as_bot(
        "PUT",
        &format!("/v1/repos/dev-image/{REPO}"),
        Some(&json!({"imageRepository":"ghcr.io/example/other"})),
    );
    assert_eq!(status, 401, "only an operator allows an image");

    let create = |name: &str, more: &[&str]| {
        adm(&[
            &[
                "create",
                name,
                "--no-attach",
                "--harness",
                "none",
                "--repo",
                REPO,
            ],
            more,
        ]
        .concat())
    };
    let created = create("typed-nothing", &[]);
    assert!(
        created.contains(&format!("adm: image {image} (from .dev-image")),
        "{created}"
    );
    let named = create(
        "typed-an-image",
        &["--role", "coding", "--image", "example.com/other:1"],
    );
    assert!(named.contains("not the image example/app names"), "{named}");

    let cleared = adm(&["repos", "dev-image", REPO, "--clear"]);
    assert!(cleared.contains("the default image"), "{cleared}");
    create("after-clear", &[]);
    let (_, workspaces) = cluster.fixture.admin("GET", "/v1/workspaces", None);
    let images: Vec<(&str, &str)> = workspaces
        .as_array()
        .unwrap()
        .iter()
        .skip(2)
        .map(|w| (w["name"].as_str().unwrap(), w["image"].as_str().unwrap()))
        .collect();
    assert_eq!(
        images,
        [
            ("typed-nothing", image.as_str()),
            ("typed-an-image", "example.com/other:1"),
            ("after-clear", "ghcr.io/example/adm-code:v9.9.9"),
        ]
    );
    assert_eq!(
        cluster.image_of(&bots("bots-after")),
        "ghcr.io/example/adm-code:v9.9.9"
    );
}

/// `adm update-workspace` moves a workspace that runs a build of the allowed
/// image to the one its repository names, and never to an older one: that has
/// an older agent runtime. `--image` is the way back.
#[test]
fn update_workspace_moves_to_the_repositorys_image_and_never_backwards() {
    let cluster = Cluster::start();
    cluster.allow();
    let fixture = &cluster.fixture;
    let proxy = start_lifecycle_proxy(fixture.root.path(), fixture.port);
    let build = |release: &str, created: &str| {
        let config = json!({"created":created,"config":{"Labels":{"dev.adm.release":release}}});
        let digest = cluster
            .registry
            .publish_config("example/app-dev", &[], &config);
        format!("{ALLOWED}@{digest}")
    };
    let names = |image: &str| cluster.github_says(json!({"text":image}));
    let aged = build("sha-aged", "2026-12-24T10:00:00Z");
    // Built earlier than the aged one: the release counts first.
    let morning = build("sha-fresh", "2026-12-24T08:00:00.123456789Z");
    let evening = build("sha-fresh", "2026-12-24T20:00:00.5Z");
    let branch = build("sha-branch", "2026-12-24T23:00:00Z");
    let undated = build("sha-fresh", "yesterday");
    let on = |name: &str, image: &str| {
        let mut spec = on_installed_release(spec(name));
        spec["image"] = json!(image);
        fixture.ready_workspace(spec)
    };
    let agent = on("agent", &aged);
    let image_of = |workspace: &Value| fixture.workspace_images(&workspace["id"]).0;
    let left_alone = |why: &str| {
        let before = fixture.applied_deployment(&agent);
        let output = run_released_adm(fixture, "v9.9.9", proxy, &["update-workspace", "agent"]);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "{stderr}");
        assert!(stderr.contains("left workspace agent"), "{stderr}");
        assert!(stderr.contains(why), "{why}: {stderr}");
        assert!(!stderr.contains("PRIVATE"), "{stderr}");
        assert_eq!(fixture.applied_deployment(&agent), before, "{stderr}");
    };

    for newer in [&morning, &evening] {
        names(newer);
        fixture.update_workspace(proxy, &["agent"], &[&agent], &[&agent]);
        assert_eq!(image_of(&agent), **newer);
        fixture.update_workspace(proxy, &["agent"], &[&agent], &[]);
    }
    for older in [&morning, &aged] {
        names(older);
        left_alone("is older than the one it runs");
    }
    for unknown in [&branch, &undated] {
        names(unknown);
        left_alone("can't be told");
    }
    names("PRIVATE");
    left_alone("is not one line");
    fs::remove_file(&cluster.file).unwrap();
    left_alone("could not be read from GitHub");
    assert_eq!(image_of(&agent), evening);
    fixture.update_workspace(proxy, &["agent", "--image", &aged], &[&agent], &[&agent]);
    assert_eq!(image_of(&agent), aged);

    // Recorded by a tag, DEV_IMAGE can't say which build it is: recorded anew.
    names(&evening);
    let tagged = on("tagged", &format!("{ALLOWED}:some-tag"));
    fixture.set_running_build(&tagged, evening.split_once('@').unwrap().1);
    fixture.update_workspace(proxy, &["tagged"], &[&tagged], &[&tagged]);
    assert_eq!(image_of(&tagged), evening);
    fixture.update_workspace(proxy, &["tagged"], &[&tagged], &[]);

    // One on another image keeps following that, and is told.
    let stock = on("stock", "ghcr.io/example/adm-code:v9.9.8");
    let report = fixture.update_workspace(proxy, &["stock"], &[&stock], &[&stock]);
    assert_eq!(image_of(&stock), "ghcr.io/example/adm-code:v9.9.9");
    assert!(report.contains("keeps following its own image"), "{report}");
}
