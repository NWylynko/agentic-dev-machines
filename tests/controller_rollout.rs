//! `adm setup` and `adm update` replacing the controller of an installed
//! release, against a real Kubernetes API server (ADM-308). It has no kubelet:
//! `Kubelet` makes the DaemonSet's Pods and says how their pulls went.
#![cfg(target_os = "linux")]

mod support;

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Output, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use support::{
    adm_command,
    api_server::{ApiServer, ends_with_test},
};

const TOKEN: &str = "synthetic-lifecycle-token";
const OLD: &str = "registry.example/adm-control:old";
const NEW: &str = "registry.example/adm-control:new";
const PULLER: &str = "adm-control-image";

/// The real kubectl on the test's API server, except for a port-forward, which
/// needs a kubelet: that goes to the lifecycle's own port. The first one is cut
/// once the pull has begun, as a long quiet connection may be.
const KUBECTL: &str = r#"#!/usr/bin/python3
import os,pathlib,select,socket,subprocess,sys,threading
root=pathlib.Path(__file__).parent
if 'port-forward' not in sys.argv: os.execvp('kubectl',['kubectl']+sys.argv[1:])
with (root/'forwards').open('a+') as log:
    log.write('x'); log.flush(); log.seek(0); first=len(log.read())==1
listener=socket.create_server(('127.0.0.1',0))
print('Forwarding from 127.0.0.1:%d -> 7433'%listener.getsockname()[1],flush=True)
def pipe(source,target):
    while data:=source.recv(65536): target.sendall(data)
    target.shutdown(socket.SHUT_WR)
while True:
    client=listener.accept()[0]
    if first and (root/'pull-seen').exists(): os._exit(1)
    server=socket.create_connection(('127.0.0.1',int((root/'lifecycle-port').read_text())))
    for pair in ((client,server),(server,client)): threading.Thread(target=pipe,args=pair,daemon=True).start()
"#;

fn kubectl(kubeconfig: &Path, arguments: &[&str], input: Option<&Value>) -> Output {
    let mut command = std::process::Command::new("kubectl");
    support::without_host_adm_environment(&mut command);
    let mut child = command
        .arg("--kubeconfig")
        .arg(kubeconfig)
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    if let Some(input) = input {
        stdin.write_all(input.to_string().as_bytes()).unwrap();
    }
    drop(stdin);
    child.wait_with_output().unwrap()
}

#[track_caller]
fn done(output: Output) -> Vec<u8> {
    assert!(output.status.success(), "{output:?}");
    output.stdout
}

struct Cluster {
    api: ApiServer,
    folder: tempfile::TempDir,
    lifecycle: Child,
}

impl Drop for Cluster {
    fn drop(&mut self) {
        let _ = self.lifecycle.kill();
        let _ = self.lifecycle.wait();
    }
}

impl Cluster {
    /// The real manifest with the controller on `OLD`, a real lifecycle, and
    /// nodes of which only `good` and `slow` could take the controller.
    fn start() -> Self {
        let api = ApiServer::start();
        let folder = tempfile::tempdir().unwrap();
        let kubeconfig = api.kubeconfig();
        let manifest = fs::read_to_string("deploy/lifecycle/control-plane.yaml")
            .unwrap()
            .replace("ghcr.io/nwylynko/agentic-dev-machines:latest", OLD);
        fs::write(folder.path().join("old.yaml"), manifest).unwrap();
        let old = folder.path().join("old.yaml");
        done(kubectl(
            &kubeconfig,
            &["apply", "-f", old.to_str().unwrap()],
            None,
        ));
        for command in [
            &["create", "serviceaccount", "default", "-n", "adm-system"][..],
            &["create", "secret", "generic", "adm-lifecycle-token"][..],
        ] {
            let mut command = command.to_vec();
            let token = format!("--from-literal=token={TOKEN}");
            if command[1] == "secret" {
                command.extend(["-n", "adm-system", &token]);
            }
            done(kubectl(&kubeconfig, &command, None));
        }
        // Enough of Longhorn for setup to begin; it has no nodes of Longhorn's.
        for command in [
            &["create", "namespace", "longhorn-system"][..],
            &[
                "create",
                "configmap",
                "longhorn-default-setting",
                "-n",
                "longhorn-system",
            ][..],
        ] {
            done(kubectl(&kubeconfig, command, None));
        }
        for (index, (name, ready, spec)) in [
            ("good", "True", json!({"taints":null})),
            ("slow", "True", json!({"taints":null})),
            ("other-platform", "True", json!({"taints":null})),
            (
                "cordoned",
                "True",
                json!({"taints":null,"unschedulable":true}),
            ),
            (
                "tainted",
                "True",
                json!({"taints":[{"key":"dedicated","value":"gpu","effect":"NoSchedule"}]}),
            ),
            ("down", "Unknown", json!({"taints":null})),
        ]
        .into_iter()
        .enumerate()
        {
            let node = json!({"apiVersion":"v1","kind":"Node","metadata":{"name":name},"spec":{"podCIDRs":[format!("10.42.{index}.0/24")],"podCIDR":format!("10.42.{index}.0/24")}});
            done(kubectl(&kubeconfig, &["create", "-f", "-"], Some(&node)));
            // Admission taints every new node as not ready.
            let spec = json!({"spec":spec}).to_string();
            done(kubectl(
                &kubeconfig,
                &["patch", "node", name, "--type=merge", "-p", &spec],
                None,
            ));
            // What `adm setup` asks of a node (ADM-294).
            let status = json!({"status":{"nodeInfo":{"kubeletVersion":"v1.36.5+k3s1","operatingSystem":"linux","architecture":"amd64","kernelVersion":"6.12.57+deb13-amd64","containerRuntimeVersion":"containerd://2.1.5-k3s1"},"runtimeHandlers":[{"name":"","features":{"userNamespaces":true}}],"addresses":[{"type":"InternalIP","address":format!("192.168.7.{}", index + 10)}],"conditions":[{"type":"Ready","status":ready,"reason":"Test","message":"","lastHeartbeatTime":null,"lastTransitionTime":null}]}}).to_string();
            done(kubectl(
                &kubeconfig,
                &[
                    "patch",
                    "node",
                    name,
                    "--subresource=status",
                    "--type=merge",
                    "-p",
                    &status,
                ],
                None,
            ));
        }

        let root = folder.path();
        fs::write(root.join("token"), TOKEN).unwrap();
        fs::write(root.join("kubectl"), KUBECTL).unwrap();
        fs::set_permissions(root.join("kubectl"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(root.join("release")).unwrap();
        for (file, content) in [
            ("VERSION", "new"),
            ("CONTROL_IMAGE", NEW),
            ("CODE_IMAGE", "registry.example/adm-code:new"),
            ("BOT_IMAGE", "registry.example/adm-bot:new"),
            ("WORKSPACE_IMAGE", "registry.example/adm-workspace:new"),
            (
                "REPOSITORIES_IMAGE",
                "registry.example/adm-repositories:new",
            ),
        ] {
            fs::write(root.join("release").join(file), content).unwrap();
        }
        std::os::unix::fs::symlink(
            std::env::current_dir().unwrap().join("deploy"),
            root.join("release/deploy"),
        )
        .unwrap();
        let log = fs::File::create(root.join("lifecycle.log")).unwrap();
        let lifecycle = ends_with_test(&mut adm_command())
            .arg("--state-dir")
            .arg(root.join("lifecycle-state"))
            .arg("--kubeconfig")
            .arg(&kubeconfig)
            .arg("--lifecycle-token-file")
            .arg(root.join("token"))
            .args(["lifecycle-serve", "--host", "127.0.0.1", "--port", "0"])
            .env("ADM_PROVIDER_AUTH_URL", "http://127.0.0.1:9")
            .stdout(Stdio::null())
            .stderr(log)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let log = fs::read_to_string(root.join("lifecycle.log")).unwrap();
            // Up to its newline: the line is written in pieces (ADM-331).
            if let Some((port, _)) = log
                .split_once("adm lifecycle ready on 127.0.0.1:")
                .and_then(|(_, rest)| rest.split_once('\n'))
            {
                fs::write(root.join("lifecycle-port"), port).unwrap();
                break;
            }
            assert!(Instant::now() < deadline, "{log}");
            thread::sleep(Duration::from_millis(50));
        }
        Self {
            api,
            folder,
            lifecycle,
        }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.folder.path().join(name)
    }

    fn get(&self, arguments: &[&str]) -> Value {
        let mut all = vec![
            "-n",
            "adm-system",
            "get",
            "-o",
            "json",
            "--ignore-not-found",
        ];
        all.extend(arguments);
        serde_json::from_slice(&done(kubectl(&self.api.kubeconfig(), &all, None)))
            .unwrap_or(Value::Null)
    }

    fn controller(&self) -> Value {
        self.get(&["deployment", "adm-lifecycle"])["spec"].clone()
    }

    /// Runs `adm` of the release on `NEW`; its stderr.
    fn adm(&self, arguments: &[&str]) -> String {
        let mut child = adm_command()
            .env("HOME", self.path("home"))
            .env("XDG_CONFIG_HOME", self.path("config"))
            .env("XDG_DATA_HOME", self.path("data"))
            .arg("--state-dir")
            .arg(self.path("client-state"))
            .arg("--kubectl")
            .arg(self.path("kubectl"))
            .arg("--kubeconfig")
            .arg(self.api.kubeconfig())
            .arg("--project-dir")
            .arg(self.path("release"))
            .args(arguments)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        // Setup's questions; an update asks none and may be gone already.
        let _ = stdin.write_all(b"\n\n\n\n");
        drop(stdin);
        let output = child.wait_with_output().unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        // This cluster's Longhorn has no nodes, so every run ends there at the latest.
        assert!(!output.status.success(), "{stderr}");
        stderr
    }
}

/// How the pulls go on this cluster.
#[derive(Clone, Copy, PartialEq)]
enum Pulls {
    /// `good` is refused by the registry.
    Refused,
    /// `good` gets it, `other-platform` can't have it, and `slow` never gets
    /// it but is cordoned meanwhile.
    Work,
}

/// Until it is dropped.
struct Kubelet(Arc<AtomicBool>, Option<thread::JoinHandle<Vec<Value>>>);

impl Kubelet {
    fn start(cluster: &Cluster, pulls: Pulls) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let (kubeconfig, root) = (cluster.api.kubeconfig(), cluster.folder.path().to_owned());
        let stopped = stop.clone();
        Self(
            stop,
            Some(thread::spawn(move || {
                let mut seen: Vec<Value> = Vec::new();
                while !stopped.load(Ordering::SeqCst) {
                    let found = kubectl(
                        &kubeconfig,
                        &[
                            "-n",
                            "adm-system",
                            "get",
                            "daemonset",
                            PULLER,
                            "-o",
                            "json",
                            "--ignore-not-found",
                        ],
                        None,
                    );
                    if let Ok(set) = serde_json::from_slice::<Value>(&found.stdout)
                        && !set["metadata"]["labels"]["left-over"].is_string()
                        && !seen
                            .iter()
                            .any(|old| old["metadata"]["uid"] == set["metadata"]["uid"])
                    {
                        fs::write(root.join("pull-seen"), "").unwrap();
                        run_pods(&kubeconfig, &set, pulls);
                        seen.push(set);
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                seen
            })),
        )
    }

    /// Every DaemonSet it has seen.
    fn stop(mut self) -> Vec<Value> {
        self.0.store(true, Ordering::SeqCst);
        self.1.take().unwrap().join().unwrap()
    }
}

/// The nodes a DaemonSet names, one term each.
fn nodes_of(set: &Value) -> Vec<String> {
    set["spec"]["template"]["spec"]["affinity"]["nodeAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"]["nodeSelectorTerms"]
        .as_array()
        .unwrap()
        .iter()
        .map(|term| term["matchFields"][0]["values"][0].as_str().unwrap().to_owned())
        .collect()
}

fn run_pods(kubeconfig: &Path, set: &Value, pulls: Pulls) {
    let template = &set["spec"]["template"];
    let image = &template["spec"]["containers"][0]["image"];
    for node in nodes_of(set) {
        let name = format!("{PULLER}-{node}");
        let mut pod = json!({"apiVersion":"v1","kind":"Pod","metadata":template["metadata"],"spec":template["spec"]});
        pod["metadata"]["name"] = json!(name);
        pod["metadata"]["namespace"] = json!("adm-system");
        pod["metadata"]["ownerReferences"] = json!([{"apiVersion":"apps/v1","kind":"DaemonSet","name":PULLER,"uid":set["metadata"]["uid"],"controller":true}]);
        pod["spec"]["nodeName"] = json!(node);
        kubectl(
            kubeconfig,
            &[
                "delete",
                "pod",
                &name,
                "-n",
                "adm-system",
                "--force",
                "--ignore-not-found",
            ],
            None,
        );
        let made: Value = serde_json::from_slice(&done(kubectl(
            kubeconfig,
            &["create", "-o", "json", "-f", "-"],
            Some(&pod),
        )))
        .unwrap();
        let reason = match (node.as_str(), pulls) {
            ("good", Pulls::Refused) => Some("denied: made-up refusal"),
            ("other-platform", _) => Some("no match for platform in manifest: not found"),
            _ => None,
        };
        let state = match reason {
            Some(reason) => {
                let event = json!({"apiVersion":"v1","kind":"Event","metadata":{"name":format!("{name}.failed"),"namespace":"adm-system"},
                    "involvedObject":{"kind":"Pod","name":name,"namespace":"adm-system","uid":made["metadata"]["uid"]},
                    "reason":"Failed","type":"Warning","count":3,"message":format!("Failed to pull image {image}: {reason}")});
                kubectl(
                    kubeconfig,
                    &[
                        "delete",
                        "event",
                        &format!("{name}.failed"),
                        "-n",
                        "adm-system",
                        "--ignore-not-found",
                    ],
                    None,
                );
                done(kubectl(kubeconfig, &["create", "-f", "-"], Some(&event)));
                json!({"waiting":{"reason":"ImagePullBackOff","message":"Back-off pulling image"}})
            }
            None if node == "slow" => json!({"waiting":{"reason":"ContainerCreating"}}),
            None => json!({"running":{"startedAt":"2026-12-24T00:00:00Z"}}),
        };
        let running = state["running"].is_object();
        let status = json!({"status":{"containerStatuses":[{"name":template["spec"]["containers"][0]["name"],"image":image,"imageID":"","ready":running,"restartCount":0,"state":state}]}}).to_string();
        done(kubectl(
            kubeconfig,
            &[
                "patch",
                "pod",
                &name,
                "-n",
                "adm-system",
                "--subresource=status",
                "--type=merge",
                "-p",
                &status,
            ],
            None,
        ));
    }
    if pulls == Pulls::Work {
        done(kubectl(
            kubeconfig,
            &[
                "patch",
                "node",
                "slow",
                "--type=merge",
                "-p",
                r#"{"spec":{"unschedulable":true}}"#,
            ],
            None,
        ));
    }
}

/// ADM-308: the new image is on every node that could take the controller
/// before anything stops, and a pull that can't work stops nothing.
#[test]
fn a_new_controller_image_is_pulled_before_the_running_controller_stops() {
    let cluster = Cluster::start();
    let before = cluster.controller();

    // No pull, no change: neither to the controller nor to the leases.
    for command in ["__update-services", "setup"] {
        let kubelet = Kubelet::start(&cluster, Pulls::Refused);
        let told = cluster.adm(&[command]);
        let sets = kubelet.stop();
        assert_eq!(sets.len(), 1, "{told}");
        for text in [
            NEW,
            "good",
            "denied: made-up refusal",
            "Nothing was stopped or changed",
        ] {
            assert!(told.contains(text), "{text}: {told}");
        }
        // The client of an update is put back, or the way to do it is named.
        assert_eq!(told.contains("--version old"), command != "setup", "{told}");
        assert!(!told.contains("active workspace leases"), "{told}");
        assert!(
            !cluster
                .path("client-state/update-maintenance.json")
                .exists()
        );
        assert_eq!(cluster.controller(), before);
        assert_eq!(cluster.get(&["daemonset", PULLER]), Value::Null, "{told}");

        assert_eq!(nodes_of(&sets[0]), ["good", "other-platform", "slow"]);
        let pod = &sets[0]["spec"]["template"]["spec"];
        assert_eq!(pod["automountServiceAccountToken"], false);
        let container = &pod["containers"][0];
        assert_eq!(
            container["securityContext"]["capabilities"]["drop"],
            json!(["ALL"])
        );
        assert_eq!(container["securityContext"]["runAsNonRoot"], true);
    }

    // Without Longhorn setup has storage of its own to install (ADM-295), and that
    // waits for the pull too.
    let kubeconfig = cluster.api.kubeconfig();
    let settings = [
        "configmap",
        "longhorn-default-setting",
        "-n",
        "longhorn-system",
    ];
    done(kubectl(
        &kubeconfig,
        &[&["delete"], &settings[..]].concat(),
        None,
    ));
    let class = json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"name":"cloud"},"provisioner":"ebs.csi.aws.com"});
    done(kubectl(&kubeconfig, &["create", "-f", "-"], Some(&class)));
    let kubelet = Kubelet::start(&cluster, Pulls::Refused);
    let told = cluster.adm(&[
        "setup",
        "--without-longhorn",
        "--work-storage-class",
        "cloud",
        "--scratch-storage-class",
        "cloud",
    ]);
    assert_eq!(kubelet.stop().len(), 1, "{told}");
    assert!(told.contains("Nothing was stopped or changed"), "{told}");
    assert_eq!(cluster.controller(), before);
    let classes = cluster.get(&["storageclass"]);
    assert_eq!(classes["items"].as_array().unwrap().len(), 1, "{classes}");
    done(kubectl(
        &kubeconfig,
        &["delete", "storageclass", "cloud"],
        None,
    ));
    done(kubectl(
        &kubeconfig,
        &[&["create"], &settings[..]].concat(),
        None,
    ));

    // What a command that was cut off left behind.
    let mut left_over = json!({"apiVersion":"apps/v1","kind":"DaemonSet","metadata":{"name":PULLER,"namespace":"adm-system","labels":{"left-over":"yes"}},
        "spec":{"selector":{"matchLabels":{"old":"run"}},"template":{"metadata":{"labels":{"old":"run"}},"spec":{"containers":[{"name":"image","image":"registry.example/adm-control:abandoned"}]}}}});
    let leave_one = |set: &Value| {
        done(kubectl(
            &cluster.api.kubeconfig(),
            &["create", "-f", "-"],
            Some(set),
        ));
    };
    leave_one(&left_over);

    // The image arrives. `slow` is cordoned meanwhile, so nothing waits for it
    // any more, and the first port-forward is cut during the pull.
    for name in ["forwards", "pull-seen"] {
        let _ = fs::remove_file(cluster.path(name));
    }
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let told = cluster.adm(&["__update-services"]);
    assert_eq!(kubelet.stop().len(), 1, "{told}");
    let at = |text: &str| told.find(text).unwrap_or_else(|| panic!("{text}: {told}"));
    assert!(at("slow: ") < at("has the new controller image"), "{told}");
    assert!(
        at("has the new controller image") < at("active workspace leases"),
        "{told}"
    );
    assert!(told.contains("other-platform"), "{told}");
    // Only then the controller's turn, which ends at Longhorn's nodes.
    assert!(
        at("active workspace leases") < at("count Longhorn nodes"),
        "{told}"
    );
    assert!(
        told.contains("released controller maintenance window"),
        "{told}"
    );
    assert_eq!(cluster.get(&["daemonset", PULLER]), Value::Null, "{told}");

    // The controller runs this image already: nothing to pull or wait for.
    let same = json!({"spec":{"template":{"spec":{
        "initContainers":[{"name":"prepare-state","image":NEW}],
        "containers":[{"name":"lifecycle","image":NEW},{"name":"provider-auth","image":NEW}]}}}});
    done(kubectl(
        &cluster.api.kubeconfig(),
        &[
            "-n",
            "adm-system",
            "patch",
            "deployment",
            "adm-lifecycle",
            "-p",
            &same.to_string(),
        ],
        None,
    ));
    left_over["metadata"]["labels"] = json!({"left-over":"again"});
    leave_one(&left_over);
    let kubelet = Kubelet::start(&cluster, Pulls::Refused);
    let told = cluster.adm(&["setup"]);
    assert!(kubelet.stop().is_empty(), "{told}");
    assert!(told.contains("count Longhorn nodes"), "{told}");
    assert!(!told.contains("controller image"), "{told}");
    assert_eq!(cluster.get(&["daemonset", PULLER]), Value::Null, "{told}");
}
