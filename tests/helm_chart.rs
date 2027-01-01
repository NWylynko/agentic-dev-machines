//! The Helm chart that `scripts/build-chart.mjs` makes of
//! deploy/lifecycle/control-plane.yaml (ADM-311) installs what `adm setup`
//! does. Both run for real, against a real Kubernetes API server.
//! Linux only: Kubernetes publishes no API server for macOS.
#![cfg(target_os = "linux")]

mod support;

use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};
use support::{adm_command, api_server::ApiServer, without_host_adm_environment};

const URL: &str = "https://adm.example.com/mcp";
const RELEASE: [(&str, &str); 6] = [
    ("VERSION", "v9.8.7"),
    ("CONTROL_IMAGE", "ghcr.io/example/adm-control:9.8.7"),
    (
        "REPOSITORIES_IMAGE",
        "ghcr.io/example/adm-repositories:9.8.7",
    ),
    ("WORKSPACE_IMAGE", "ghcr.io/example/adm-workspace:9.8.7"),
    ("CODE_IMAGE", "ghcr.io/example/adm-code:9.8.7"),
    ("BOT_IMAGE", "ghcr.io/example/adm-bot:9.8.7"),
];

/// Reads come from the API server. What `adm setup` would change is written
/// down instead, and the wait for the lifecycle's rollout ends the setup: it
/// comes after everything that setup applies. The API server has no Longhorn,
/// so its three nodes are made up here.
const KUBECTL: &str = r#"
import json, os, pathlib, shutil, sys
root=pathlib.Path(__file__).parent
args=sys.argv[1:]
if 'get' in args and 'nodes.longhorn.io' in args:
    print(json.dumps({'items':[{'metadata':{'name':'k%d'%n},'status':{}} for n in range(3)]}))
elif 'get' in args or '--dry-run=client' in args:
    sys.stdout.flush()
    os.execv(shutil.which('kubectl'), ['kubectl']+args)
elif 'rollout' in args: sys.exit('the fixture stops here')
else:
    body=sys.stdin.read() if '-' in args or '--from-file=token=/dev/stdin' in args else ''
    with (root/'writes').open('a') as log:
        log.write(json.dumps([args, json.loads(body) if body.startswith('{') else None])+'\n')
"#;

fn project() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

fn ok(output: Output) -> String {
    assert!(output.status.success(), "{}", said(&output));
    String::from_utf8(output.stdout).unwrap()
}

fn said(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

fn with_input(command: &mut Command, input: &str) -> Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

/// The objects in JSON that kubectl prints one after the other.
fn objects(text: &str) -> Vec<Value> {
    serde_json::Deserializer::from_str(text)
        .into_iter()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// A chart of the made-up release, in `folder`.
fn build_chart(folder: &Path) -> PathBuf {
    let chart = folder.join("chart");
    let mut command = Command::new("node");
    command.arg(project().join("scripts/build-chart.mjs"));
    for (file, value) in RELEASE {
        command.arg(format!("--{}", file.to_lowercase().replace('_', "-")));
        command.arg(value);
    }
    ok(command.arg("--output").arg(&chart).output().unwrap());
    chart
}

fn helm(home: &Path, args: &[&str]) -> Output {
    let mut command = Command::new(project().join("scripts/helm.sh"));
    without_host_adm_environment(&mut command)
        .args(args)
        .env("HOME", home)
        .env_remove("XDG_CACHE_HOME")
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("XDG_DATA_HOME")
        .output()
        .unwrap()
}

fn render(home: &Path, chart: &Path, options: &[&str]) -> Output {
    let chart = chart.to_str().unwrap();
    helm(
        home,
        &[
            &["template", "adm", chart, "--namespace", "adm-system"],
            options,
        ]
        .concat(),
    )
}

/// Every object in the README's YAML blocks: what it tells people to create.
fn readme_objects(chart: &Path) -> Vec<Value> {
    let script = r#"
        import { readFileSync } from "node:fs";
        import YAML from "yaml";
        const readme = readFileSync(process.argv[1], "utf8");
        const blocks = [...readme.matchAll(/^```yaml\n([^]*?)^```$/gm)];
        console.log(JSON.stringify(blocks.flatMap(([, text]) => YAML.parseAllDocuments(text).map((document) => document.toJSON()))));
    "#;
    let output = Command::new("node")
        .args(["--input-type=module", "--eval", script])
        .arg(chart.join("README.md"))
        .current_dir(project())
        .output()
        .unwrap();
    serde_json::from_str(&ok(output)).unwrap()
}

struct Cluster {
    server: ApiServer,
    folder: tempfile::TempDir,
}

impl Cluster {
    /// One node that ADM can use, and the namespace with the token.
    fn start() -> Self {
        let cluster = Self {
            server: ApiServer::start(),
            folder: tempfile::tempdir().unwrap(),
        };
        cluster.create(&json!({
            "apiVersion":"v1","kind":"Node","metadata":{"name":"k0"},
            "spec":{"podCIDRs":["10.42.0.0/24"],"podCIDR":"10.42.0.0/24"},
            "status":{
                "addresses":[{"type":"InternalIP","address":"192.168.7.10"}],
                "nodeInfo":{"kubeletVersion":"v1.36.5+k3s1","operatingSystem":"linux","architecture":"amd64","kernelVersion":"6.12.57","machineID":"","systemUUID":"","bootID":"","osImage":"","containerRuntimeVersion":"","kubeProxyVersion":""},
                "runtimeHandlers":[{"name":"","features":{"userNamespaces":true}}],
            },
        }));
        cluster.create(&json!({"apiVersion":"v1","kind":"Namespace","metadata":{"name":"adm-system","labels":{"app.kubernetes.io/part-of":"adm"}}}));
        cluster.create(&json!({"apiVersion":"v1","kind":"Secret","metadata":{"name":"adm-lifecycle-token","namespace":"adm-system"},"stringData":{"token":"synthetic-lifecycle-token"}}));
        cluster
    }

    fn path(&self) -> &Path {
        self.folder.path()
    }

    fn kubectl(&self, args: &[&str]) -> String {
        ok(self.server.kubectl().args(args).output().unwrap())
    }

    fn create(&self, object: &Value) {
        let mut kubectl = self.server.kubectl();
        kubectl.args(["create", "-f", "-"]);
        ok(with_input(&mut kubectl, &object.to_string()));
    }

    /// Runs the real `adm setup` and returns every write it wanted to make.
    fn setup(&self, options: &[&str]) -> Vec<(Vec<String>, Value)> {
        let root = self.path();
        let release = root.join("release");
        if !release.exists() {
            fs::create_dir(&release).unwrap();
            for (file, value) in RELEASE {
                fs::write(release.join(file), format!("{value}\n")).unwrap();
            }
            std::os::unix::fs::symlink(project().join("deploy"), release.join("deploy")).unwrap();
            support::write_python_kubectl(&root.join("kubectl"), KUBECTL);
        }
        let _ = fs::remove_file(root.join("writes"));
        let mut adm = adm_command();
        adm.env("HOME", root)
            .env("XDG_CONFIG_HOME", root.join("config"))
            .arg("--state-dir")
            .arg(root.join("state"))
            .arg("--project-dir")
            .arg(&release)
            .arg("--kubectl")
            .arg(root.join("kubectl"))
            .arg("--kubeconfig")
            .arg(self.server.kubeconfig())
            .arg("setup")
            .args(options);
        // The images, the StorageClass and whether to install.
        let text = said(&with_input(&mut adm, "\n\n\n\n"));
        assert!(text.contains("the fixture stops here"), "{text}");
        fs::read_to_string(root.join("writes"))
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    /// The rendered chart as kubectl reads it, which is how `adm setup` reads
    /// the manifests. The API server has to accept all of it too.
    fn chart_objects(&self, chart: &Path, options: &[&str]) -> Vec<Value> {
        let rendered = ok(render(self.path(), chart, options));
        let mut strict = self.server.kubectl();
        strict.args(["apply", "--dry-run=server", "--validate=strict", "-f", "-"]);
        ok(with_input(&mut strict, &rendered));
        let mut read = self.server.kubectl();
        read.args([
            "create",
            "--dry-run=client",
            "--validate=false",
            "-f",
            "-",
            "-o",
            "json",
        ]);
        objects(&ok(with_input(&mut read, &rendered)))
    }
}

fn by_name(objects: impl IntoIterator<Item = Value>) -> BTreeMap<String, Value> {
    let mut named = BTreeMap::new();
    for object in objects {
        let name = format!(
            "{} {}",
            object["kind"].as_str().unwrap(),
            object["metadata"]["name"].as_str().unwrap()
        );
        assert!(
            named.insert(name.clone(), object).is_none(),
            "{name} is there twice"
        );
    }
    named
}

/// What the chart must contain: what `adm setup` applied, with every
/// difference that is meant. Nothing else may differ.
fn expected_of_chart(
    writes: &[(Vec<String>, Value)],
    url: Option<&Value>,
) -> BTreeMap<String, Value> {
    let applied = writes
        .iter()
        .filter_map(|(_, body)| body["items"].as_array())
        .find(|items| items.iter().any(|item| item["kind"] == "Deployment"))
        .expect("setup applies the control plane");
    let mut expected = by_name(applied.iter().cloned());
    // Helm or the person makes it: README.md has its label.
    expected.remove("Namespace adm-system").unwrap();
    // `helm uninstall` keeps ADM's state.
    for claim in ["adm-lifecycle-state", "adm-repository-bases"] {
        let claim = expected
            .get_mut(&format!("PersistentVolumeClaim {claim}"))
            .unwrap();
        claim["metadata"]["annotations"] = json!({"helm.sh/resource-policy":"keep"});
    }
    // How adm tells such an installation from its own (ADM-312).
    expected.get_mut("Deployment adm-lifecycle").unwrap()["metadata"]["annotations"] =
        json!({"adm.dev/installed-by":"helm"});
    // Setup finds this one in the cluster: `adm external-mcp url` writes it.
    if let Some(url) = url {
        expected.insert("ConfigMap adm-external-mcp".to_owned(), url.clone());
    }
    expected
}

#[test]
fn the_chart_installs_what_adm_setup_does() {
    let cluster = Cluster::start();
    let chart = build_chart(cluster.path());
    let readme = readme_objects(&chart);
    let url = json!({
        "apiVersion":"v1","kind":"ConfigMap",
        "metadata":{"name":"adm-external-mcp","namespace":"adm-system","labels":{"app.kubernetes.io/part-of":"adm"}},
        "data":{"url":URL},
    });
    let classes = |longhorn: bool| {
        let classes: Vec<_> = readme
            .iter()
            .filter(|object| object["kind"] == "StorageClass")
            .filter(|class| (class["provisioner"] == "driver.longhorn.io") == longhorn)
            .collect();
        let names: Vec<_> = classes
            .iter()
            .map(|class| &class["metadata"]["name"])
            .collect();
        assert_eq!(names, ["adm-replicated", "adm-scratch"]);
        classes
    };
    let set_url = format!("externalMcp.url={URL}");
    let compare = |setup: &[&str], chart_options: &[&str]| {
        for with_url in [false, true] {
            let mut options = chart_options.to_vec();
            if with_url {
                cluster.create(&url);
                options.extend(["--set", &set_url]);
            }
            let writes = cluster.setup(setup);
            // The classes that README.md gives are in the cluster: setup would
            // replace one that isn't as it makes them itself.
            assert!(
                !writes
                    .iter()
                    .any(|(args, _)| args.contains(&"delete".to_owned())),
                "{writes:?}"
            );
            let applied = by_name(
                writes
                    .iter()
                    .filter_map(|(_, body)| body["items"].as_array())
                    .flatten()
                    .filter(|item| item["kind"] == "StorageClass")
                    .cloned(),
            );
            for class in classes(setup.is_empty()) {
                let name = class["metadata"]["name"].as_str().unwrap();
                assert_eq!(*class, applied[&format!("StorageClass {name}")]);
            }

            let mut expected = expected_of_chart(&writes, with_url.then_some(&url));
            let external = |name: &&String| name.contains(" adm-external-mcp");
            assert_eq!(
                expected.keys().filter(external).count(),
                if with_url { 6 } else { 0 }
            );
            for (name, object) in by_name(cluster.chart_objects(&chart, &options)) {
                let wanted = expected
                    .remove(&name)
                    .unwrap_or_else(|| panic!("only the chart has {name}"));
                assert_eq!(object, wanted, "{name}: chart, then adm setup");
            }
            assert!(
                expected.is_empty(),
                "the chart lacks {:?}",
                expected.keys().collect::<Vec<_>>()
            );
            if with_url {
                cluster.kubectl(&[
                    "-n",
                    "adm-system",
                    "delete",
                    "configmap",
                    "adm-external-mcp",
                ]);
            }
            // Setup's other writes are what README.md leaves to the person.
            if setup.is_empty() {
                check_longhorn_settings(&readme, &writes);
            }
        }
    };

    // Without Longhorn. The class that README.md copies is k3s's own.
    cluster.create(&json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"name":"local-path"},"provisioner":"rancher.io/local-path","reclaimPolicy":"Delete","volumeBindingMode":"WaitForFirstConsumer"}));
    for class in classes(false) {
        cluster.create(class);
    }
    compare(
        &["--without-longhorn"],
        &["--set", "storage.repositoryBasesAccessMode=ReadWriteOnce"],
    );

    // With Longhorn.
    cluster.kubectl(&["delete", "storageclass", "adm-replicated", "adm-scratch"]);
    cluster.create(
        &json!({"apiVersion":"v1","kind":"Namespace","metadata":{"name":"longhorn-system"}}),
    );
    cluster.create(&json!({"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"longhorn-default-setting","namespace":"longhorn-system"},"data":{"default-setting.yaml":""}}));
    for class in classes(true) {
        cluster.create(class);
    }
    compare(&[], &[]);
}

/// README.md's trim job and Longhorn settings are the ones setup applies.
fn check_longhorn_settings(readme: &[Value], writes: &[(Vec<String>, Value)]) {
    let is_trim = |object: &&Value| object["kind"] == "RecurringJob";
    let applied = writes
        .iter()
        .filter_map(|(_, body)| body["items"].as_array())
        .flatten()
        .find(is_trim);
    assert!(applied.is_some());
    assert_eq!(readme.iter().find(is_trim), applied);
    // Longhorn's chart has the same names, in camel case.
    let settings: serde_json::Map<String, Value> = writes
        .iter()
        .filter_map(|(args, _)| {
            let at = args
                .iter()
                .position(|word| word == "settings.longhorn.io")?;
            let mut words = args[at + 1].split('-');
            let mut name = words.next().unwrap().to_owned();
            for word in words {
                name += &word[..1].to_uppercase();
                name += &word[1..];
            }
            let patch: Value = serde_json::from_str(args.last().unwrap()).unwrap();
            Some((
                name,
                serde_json::from_str(patch["value"].as_str().unwrap()).unwrap(),
            ))
        })
        .collect();
    assert_eq!(settings.len(), 3);
    let values = readme
        .iter()
        .find(|object| object["defaultSettings"].is_object())
        .expect("values for Longhorn's chart");
    assert_eq!(values["defaultSettings"], Value::Object(settings));
}

#[test]
fn the_chart_is_the_same_every_time_and_refuses_what_adm_cannot_run_on() {
    let folder = tempfile::tempdir().unwrap();
    let home = folder.path();
    let chart = build_chart(home);
    let path = chart.to_str().unwrap();
    let lint = said(&helm(
        home,
        &["lint", "--strict", "--namespace", "adm-system", path],
    ));
    assert!(lint.contains("0 chart(s) failed"), "{lint}");

    let options = ["--set", "externalMcp.url=https://adm.example.com/mcp"];
    let first = ok(render(home, &chart, &options));
    fs::rename(&chart, home.join("first")).unwrap();
    build_chart(home);
    assert_eq!(first, ok(render(home, &chart, &options)));
    let same = Command::new("diff")
        .arg("--recursive")
        .args([&home.join("first"), &chart])
        .output()
        .unwrap();
    assert!(same.status.success(), "{}", said(&same));

    // The version that setup and doctor require.
    let (_, minimum) = include_str!("../src/cluster_requirements.rs")
        .split_once("const MINIMUM_KUBERNETES: (u64, u64) = (")
        .unwrap();
    let (major, minor) = minimum.split_once(')').unwrap().0.split_once(", ").unwrap();
    let minor: u64 = minor.parse().unwrap();
    let on = |version: String| render(home, &chart, &["--kube-version", &version]);
    let old = on(format!("v{major}.{}.9", minor - 1));
    assert!(
        !old.status.success() && said(&old).contains("kubeVersion"),
        "{}",
        said(&old)
    );
    for suffix in ["", "+k3s1", "-gke.100"] {
        ok(on(format!("v{major}.{minor}.0{suffix}")));
    }

    for (wrong, reason) in [
        (
            "externalMcp.url=http://adm.example.com/mcp",
            "/externalMcp/url",
        ),
        (
            "externalMcp.url=https://adm.example.com/other",
            "/externalMcp/url",
        ),
        (
            "storage.repositoryBasesAccessMode=ReadOnlyMany",
            "/storage/repositoryBasesAccessMode",
        ),
        ("storage.className=", "/storage/className"),
        ("image=other", "image"),
    ] {
        let output = render(home, &chart, &["--set", wrong]);
        assert!(!output.status.success(), "{wrong} is refused");
        assert!(said(&output).contains(reason), "{wrong}: {}", said(&output));
    }
    let elsewhere = helm(home, &["template", "adm", path, "--namespace", "other"]);
    assert!(!elsewhere.status.success());
    assert!(
        said(&elsewhere).contains("ADM runs only in the namespace adm-system"),
        "{}",
        said(&elsewhere)
    );
}

#[test]
fn helm_installs_upgrades_and_uninstalls_the_chart_and_keeps_the_state() {
    let cluster = Cluster::start();
    let chart = build_chart(cluster.path());
    let chart = chart.to_str().unwrap();
    let kubeconfig = cluster.server.kubeconfig();
    let run = |args: &[&str]| {
        ok(helm(
            cluster.path(),
            &[
                args,
                &[
                    "--namespace",
                    "adm-system",
                    "--kubeconfig",
                    kubeconfig.to_str().unwrap(),
                ],
            ]
            .concat(),
        ))
    };
    let names = |kind: &str| {
        cluster
            .kubectl(&["-n", "adm-system", "get", kind, "-o", "name"])
            .lines()
            .map(|name| name.split_once('/').unwrap().1.to_owned())
            .collect::<Vec<_>>()
    };
    let claims = || {
        cluster.kubectl(&[
            "-n",
            "adm-system",
            "get",
            "pvc",
            "-o",
            "jsonpath={range .items[*]}{.metadata.name} {.metadata.uid}{\"\\n\"}{end}",
        ])
    };
    let without = [
        "adm-agy-gateway",
        "adm-failover",
        "adm-image-cache",
        "adm-lifecycle",
    ];

    run(&["install", "adm", chart]);
    assert_eq!(names("deployments"), without);
    let state = claims();
    assert_eq!(state.lines().count(), 2, "{state}");

    let url = format!("externalMcp.url={URL}");
    run(&["upgrade", "adm", chart, "--set", &url]);
    assert_eq!(
        names("deployments"),
        [
            "adm-agy-gateway",
            "adm-external-mcp",
            "adm-failover",
            "adm-image-cache",
            "adm-lifecycle"
        ]
    );
    run(&["upgrade", "adm", chart, "--set", "externalMcp.url="]);
    assert_eq!(names("deployments"), without);
    assert!(
        !names("configmaps")
            .iter()
            .any(|name| name.contains("external-mcp"))
    );

    run(&["uninstall", "adm"]);
    assert_eq!(names("deployments"), Vec::<String>::new());
    assert_eq!(claims(), state);
    // The person's own token stays too, so installing again gives ADM back.
    assert_eq!(names("secrets"), ["adm-lifecycle-token"]);
    run(&["install", "adm", chart]);
    assert_eq!(names("deployments"), without);
    assert_eq!(claims(), state);
}
