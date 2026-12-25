//! `adm` on an installation that Helm owns (ADM-312): ADM's own manifest with
//! the chart's mark, in a real Kubernetes API server. The clients come from the
//! real install.sh; only its downloads and the binaries in them are made up.
#![cfg(target_os = "linux")]

mod support;

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};
use support::{adm_command, api_server::ApiServer, without_host_adm_environment};

const OLDER: &str = "sha-111111111111";
const CLUSTER: &str = "sha-222222222222";
const NEWEST: &str = "sha-333333333333";
const URL: &str = "https://adm.example.com/mcp";
const MARK: &str = "adm.dev/installed-by";
/// The one question every command asks before anything else.
const ASKS_WHO_OWNS_IT: &str =
    "get deployment adm-lifecycle -n adm-system --ignore-not-found -o json";

/// The real kubectl. Each call is recorded, and while `refuse` exists the
/// cluster doesn't let anybody read the controller.
const KUBECTL: &str = r#"#!/bin/sh
root=$(dirname "$0")
[ "$1" != --kubeconfig ] || shift 2
printf '%s\n' "$*" >> "$root/calls"
if [ -e "$root/refuse" ]; then
  case "$*" in *adm-lifecycle*) echo 'Error from server (Forbidden): made-up refusal' >&2; exit 1 ;; esac
fi
exec kubectl --kubeconfig "$root/kubeconfig" "$@"
"#;

/// GitHub's releases, from `downloads`.
const CURL: &str = r#"#!/bin/sh
for argument; do case $argument in https://*) url=$argument ;; esac; output=$argument; done
releases=https://github.com/NWylynko/agentic-dev-machines/releases
case $url in
  "$releases"/latest/download/*) file=sha-333333333333/${url##*/} ;;
  "$releases"/download/*) file=${url#"$releases"/download/} ;;
  https://mirror.example/*) file=${url#https://mirror.example/} ;;
esac
cp "$(dirname "$0")/../downloads/$file" "$output"
"#;

#[track_caller]
fn done(output: Output) -> String {
    assert!(output.status.success(), "{output:?}");
    String::from_utf8(output.stdout).unwrap()
}

fn write_program(path: &Path, content: &str) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

struct Cluster {
    _api: ApiServer,
    folder: tempfile::TempDir,
}

impl Cluster {
    fn start() -> Self {
        let api = ApiServer::start();
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::copy(api.kubeconfig(), root.join("kubeconfig")).unwrap();
        fs::write(root.join("token"), "synthetic-token").unwrap();
        write_program(&root.join("kubectl"), KUBECTL);
        fs::create_dir(root.join("commands")).unwrap();
        write_program(&root.join("commands/curl"), CURL);
        for version in [OLDER, CLUSTER, NEWEST] {
            publish(root, version);
        }
        let cluster = Self { _api: api, folder };
        cluster.kubectl(&["apply", "-f", "deploy/lifecycle/control-plane.yaml"]);
        let release = format!("ADM_RELEASE={CLUSTER}");
        let lifecycle = "deployment/adm-lifecycle";
        cluster.kubectl(&["set", "env", lifecycle, "-c", "lifecycle", &release]);
        cluster.mark("helm");
        let url = format!("--from-literal=url={URL}");
        cluster.kubectl(&["create", "configmap", "adm-external-mcp", &url]);
        cluster
    }

    fn path(&self, name: &str) -> PathBuf {
        self.folder.path().join(name)
    }

    fn kubectl(&self, arguments: &[&str]) -> String {
        let mut command = Command::new("kubectl");
        without_host_adm_environment(&mut command);
        done(
            command
                .arg("--kubeconfig")
                .arg(self.path("kubeconfig"))
                .args(["-n", "adm-system"])
                .args(arguments)
                .output()
                .unwrap(),
        )
    }

    fn mark(&self, owner: &str) {
        let mark = format!("{MARK}={owner}");
        self.kubectl(&["annotate", "--overwrite", "deployment/adm-lifecycle", &mark]);
    }

    /// In the environment of a person whose computer has only `commands`.
    fn as_person<'a>(&self, command: &'a mut Command) -> &'a mut Command {
        let path = std::env::var("PATH").unwrap();
        command
            .env(
                "PATH",
                format!("{}:{path}", self.path("commands").display()),
            )
            .env("HOME", self.path("home"))
            .env("XDG_CONFIG_HOME", self.path("config"))
            .env("XDG_DATA_HOME", self.path("data"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
    }

    fn installed(&self) -> PathBuf {
        self.path("data/adm/install/current")
    }

    /// The release of the client on this computer.
    fn client(&self) -> String {
        let version = fs::read_to_string(self.installed().join("VERSION")).unwrap();
        version.trim().to_owned()
    }

    /// Starts over with the clients `versions` installed, the last one in use,
    /// and with its images saved, as `adm setup` does.
    fn install_clients(&self, versions: &[&str]) {
        for folder in ["home", "data", "config"] {
            let _ = fs::remove_dir_all(self.path(folder));
        }
        fs::create_dir_all(self.path("home")).unwrap();
        for version in versions {
            let mut install = Command::new("sh");
            without_host_adm_environment(&mut install);
            install.args(["install.sh", "--no-setup", "--version", version]);
            done(self.as_person(&mut install).output().unwrap());
        }
        let client = self.client();
        assert_eq!(client, *versions.last().unwrap());
        fs::create_dir_all(self.path("config/adm")).unwrap();
        fs::write(
            self.path("config/adm/config.json"),
            json!({"image":image("code", &client),"botImage":"registry.example/my-bot:1"})
                .to_string(),
        )
        .unwrap();
    }

    fn saved(&self) -> Value {
        serde_json::from_slice(&fs::read(self.path("config/adm/config.json")).unwrap()).unwrap()
    }

    /// Runs `adm` of the installed client; whether it succeeded, what it said,
    /// and its calls to the cluster.
    fn adm(&self, arguments: &[&str]) -> (bool, String, Vec<String>) {
        let _ = fs::remove_file(self.path("calls"));
        let mut command = adm_command();
        command
            .arg("--state-dir")
            .arg(self.path("state"))
            .arg("--kubectl")
            .arg(self.path("kubectl"))
            .arg("--kubeconfig")
            .arg(self.path("kubeconfig"))
            // Nothing answers: a command that gets as far as asking fails.
            .args(["--lifecycle-url", "http://127.0.0.1:9"])
            .arg("--lifecycle-token-file")
            .arg(self.path("token"))
            .arg("--project-dir")
            .arg(fs::canonicalize(self.installed()).unwrap())
            .args(arguments);
        let mut child = self.as_person(&mut command).spawn().unwrap();
        // Setup's questions; the other commands ask none and may be gone already.
        let _ = child.stdin.take().unwrap().write_all(b"\n\n\n\n");
        let output = child.wait_with_output().unwrap();
        let said = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let calls = fs::read_to_string(self.path("calls")).unwrap_or_default();
        let calls = calls.lines().map(str::to_owned).collect();
        (output.status.success(), said, calls)
    }
}

fn image(role: &str, version: &str) -> String {
    format!("ghcr.io/nwylynko/agentic-dev-machines/adm-{role}:{version}")
}

/// Puts release `version` where the made-up curl finds it.
fn publish(root: &Path, version: &str) {
    let bundle = root.join("bundles").join(version);
    for folder in ["bin", "runtime", "node_modules"] {
        fs::create_dir_all(bundle.join(folder)).unwrap();
    }
    for program in ["adm", "adm-repositories"] {
        write_program(
            &bundle.join("bin").join(program),
            "#!/bin/sh\necho made-up\n",
        );
    }
    for program in ["runner", "terminal"] {
        fs::write(bundle.join(format!("runtime/{program}.mjs")), "").unwrap();
    }
    fs::write(bundle.join("package.json"), r#"{"type":"module"}"#).unwrap();
    fs::write(bundle.join("VERSION"), version).unwrap();
    for role in ["control", "repositories", "workspace", "code", "bot"] {
        let file = format!("{}_IMAGE", role.to_uppercase());
        fs::write(bundle.join(file), image(role, version)).unwrap();
    }
    let downloads = root.join("downloads").join(version);
    fs::create_dir_all(&downloads).unwrap();
    let platform = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        _ => "amd64",
    };
    let pack = format!(
        "tar -czf {0}/adm-linux-{platform}.tar.gz -C {1} . && cd {0} && sha256sum *.tar.gz > SHA256SUMS",
        downloads.display(),
        bundle.display()
    );
    done(Command::new("sh").args(["-c", &pack]).output().unwrap());
}

/// Every command in ADM-312's table, on a cluster with the mark: each one asks
/// who owns the installation, and that is its last call to the cluster.
#[test]
fn adm_changes_nothing_in_a_cluster_whose_adm_helm_installed() {
    let cluster = Cluster::start();
    let everything = || {
        cluster.kubectl(&[
            "get",
            "all,configmaps,secrets,persistentvolumeclaims,storageclasses,clusterroles",
            "-o",
            "json",
        ])
    };
    let before = everything();

    cluster.install_clients(&[NEWEST]);
    let saved = cluster.saved();
    for (command, points_to) in [
        (&["setup"][..], "adm connect"),
        (&["external-mcp", "url", URL], "externalMcp.url"),
        // The chart decides the release, not this computer.
        (&["update", "--version", NEWEST], CLUSTER),
    ] {
        let (succeeded, said, calls) = cluster.adm(command);
        assert!(!succeeded, "{command:?}: {said}");
        for text in ["Helm", points_to, "Nothing was changed"] {
            assert!(said.contains(text), "{command:?}, {text}: {said}");
        }
        assert_eq!(calls, [ASKS_WHO_OWNS_IT], "{command:?}: {said}");
        assert_eq!(cluster.client(), NEWEST);
        assert_eq!(cluster.saved(), saved);
    }
    let (succeeded, said, _) = cluster.adm(&["external-mcp", "url"]);
    assert!(succeeded && said.trim() == URL, "{said}");

    // `adm update` ends on the cluster's release, wherever it starts. An older
    // client without this check installs the newest one, and then runs its
    // `__update-services`; the cluster's release may never have been here.
    for (clients, command) in [
        (&[OLDER][..], "update"),
        (&[NEWEST], "update"),
        (&[CLUSTER], "update"),
        (&[OLDER, NEWEST], "__update-services"),
        (&[CLUSTER, NEWEST], "__update-services"),
    ] {
        cluster.install_clients(clients);
        let (succeeded, said, calls) = cluster.adm(&[command]);
        assert!(succeeded, "{clients:?} {command}: {said}");
        assert_eq!(cluster.client(), CLUSTER, "{clients:?} {command}: {said}");
        for text in ["Helm", CLUSTER, "not changed"] {
            assert!(said.contains(text), "{text}: {said}");
        }
        assert_eq!(calls, [ASKS_WHO_OWNS_IT], "{clients:?} {command}: {said}");
        // New workspaces follow, except on an image of the person's own.
        assert_eq!(
            cluster.saved(),
            json!({"image":image("code", CLUSTER),"botImage":"registry.example/my-bot:1"})
        );
    }
    // Another download folder has to hold the same release.
    let mirror = |version| format!("https://mirror.example/{version}");
    let (succeeded, said, _) = cluster.adm(&["update", "--base-url", &mirror(CLUSTER)]);
    assert!(succeeded, "{said}");
    let (succeeded, said, _) = cluster.adm(&["update", "--base-url", &mirror(NEWEST)]);
    assert!(!succeeded, "{said}");
    assert!(said.contains(NEWEST) && said.contains(CLUSTER), "{said}");

    let (succeeded, said, calls) = cluster.adm(&["doctor"]);
    assert!(succeeded, "{said}");
    let line = format!("Helm installed ADM {CLUSTER}");
    assert!(said.contains(&line), "{said}");
    for call in &calls {
        assert!(call.contains("get "), "{call}");
    }
    let (_, report, _) = cluster.adm(&["doctor", "--json"]);
    let report: Value = serde_json::from_str(&report).unwrap();
    assert_eq!(report["helm"], json!({"owner":true,"release":CLUSTER}));

    assert_eq!(everything(), before);
}

/// `adm update` starts a controller that a cut-off command left at 0 replicas
/// (ADM-308), but how many Helm's controller has is not its business.
#[test]
fn adm_leaves_a_helm_controller_that_is_scaled_to_0_alone() {
    let cluster = Cluster::start();
    cluster.kubectl(&["scale", "deployment/adm-lifecycle", "--replicas=0"]);
    for command in ["update", "__update-services", "setup"] {
        cluster.install_clients(&[NEWEST]);
        let (_, said, calls) = cluster.adm(&[command]);
        let replicas = cluster.kubectl(&[
            "get",
            "deployment/adm-lifecycle",
            "-o",
            "jsonpath={.spec.replicas}",
        ]);
        assert_eq!(replicas, "0", "{command}: {said}");
        assert!(said.contains("Helm"), "{command}: {said}");
        assert_eq!(calls, [ASKS_WHO_OWNS_IT], "{command}: {said}");
    }
}

/// Not knowing is never a no. And without the mark every command goes on as
/// before: what they change then is in tests/setup_storage.rs, lifecycle.rs and
/// controller_rollout.rs.
#[test]
fn adm_stops_when_it_cannot_tell_whether_helm_installed_adm() {
    let cluster = Cluster::start();
    cluster.install_clients(&[NEWEST]);
    let commands = [
        &["setup"][..],
        &["update"],
        &["__update-services"],
        &["external-mcp", "url", URL],
    ];
    let stops = |reason: &str| {
        for command in commands {
            let (succeeded, said, calls) = cluster.adm(command);
            assert!(!succeeded, "{command:?}: {said}");
            assert!(said.contains(reason), "{command:?}, {reason}: {said}");
            assert_eq!(calls, [ASKS_WHO_OWNS_IT], "{command:?}: {said}");
            assert_eq!(cluster.client(), NEWEST, "{command:?}: {said}");
        }
        let (succeeded, said, _) = cluster.adm(&["doctor"]);
        assert!(succeeded, "{said}");
        assert!(said.contains(reason), "{said}");
    };
    fs::write(cluster.path("refuse"), "").unwrap();
    stops("made-up refusal");
    fs::remove_file(cluster.path("refuse")).unwrap();
    cluster.mark("something-else");
    stops("something-else");

    cluster.kubectl(&["annotate", "deployment/adm-lifecycle", &format!("{MARK}-")]);
    for command in commands {
        let (_, said, calls) = cluster.adm(command);
        assert_eq!(calls[0], ASKS_WHO_OWNS_IT, "{command:?}: {said}");
        assert!(!said.contains("Helm"), "{command:?}: {said}");
        // On to its own first step, which fails here.
        let next = match command[0] {
            "setup" => calls.len() > 1,
            "__update-services" => calls[1].starts_with("get namespace adm-system"),
            _ => said.contains("http://127.0.0.1:9"),
        };
        assert!(next, "{command:?}: {said}\n{calls:?}");
    }
    let (_, report, _) = cluster.adm(&["doctor", "--json"]);
    let report: Value = serde_json::from_str(&report).unwrap();
    assert_eq!(report["helm"], json!({"owner":false}));
}
