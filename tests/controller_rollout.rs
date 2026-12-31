//! `adm setup` and `adm update` replacing the controller of an installed
//! release, against a real Kubernetes API server (ADM-308). It has no kubelet:
//! `Kubelet` makes the DaemonSets' Pods and says how their pulls went, and
//! `Controller` runs the Deployment's Pod.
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
        Arc, Mutex,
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
const PREVIOUS_PULLER: &str = "adm-control-image-previous";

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

/// The temporary DaemonSets that are there now.
fn pullers(kubeconfig: &Path) -> Vec<String> {
    let names = done(kubectl(
        kubeconfig,
        &["get", "daemonset", "-n", "adm-system", "-o", "name"],
        None,
    ));
    String::from_utf8(names)
        .unwrap()
        .lines()
        .filter_map(|name| name.strip_prefix("daemonset.apps/"))
        .filter(|name| name.starts_with(PULLER))
        .map(str::to_owned)
        .collect()
}

struct Cluster {
    api: ApiServer,
    folder: tempfile::TempDir,
    /// Until a `Controller` takes it.
    lifecycle: Option<Lifecycle>,
}

/// A real `adm lifecycle-serve` on the cluster's one state folder.
struct Lifecycle(Child);

impl Drop for Lifecycle {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Lifecycle {
    /// Returns once it answers, on the port that port-forwards go to.
    fn start(root: &Path, kubeconfig: &Path) -> Self {
        let path = root.join("lifecycle.log");
        let log = fs::File::create(&path).unwrap();
        let lifecycle = Self(
            ends_with_test(&mut adm_command())
                .arg("--state-dir")
                .arg(root.join("lifecycle-state"))
                .arg("--kubeconfig")
                .arg(kubeconfig)
                .arg("--lifecycle-token-file")
                .arg(root.join("token"))
                .args(["lifecycle-serve", "--host", "127.0.0.1", "--port", "0"])
                .env("ADM_PROVIDER_AUTH_URL", "http://127.0.0.1:9")
                .stdout(Stdio::null())
                .stderr(log)
                .spawn()
                .unwrap(),
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let log = fs::read_to_string(&path).unwrap();
            // Up to its newline: the line is written in pieces (ADM-331).
            if let Some((port, _)) = log
                .split_once("adm lifecycle ready on 127.0.0.1:")
                .and_then(|(_, rest)| rest.split_once('\n'))
            {
                fs::write(root.join("lifecycle-port"), port).unwrap();
                return lifecycle;
            }
            assert!(Instant::now() < deadline, "{log}");
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// As Kubernetes stops a Pod.
    fn stop(mut self) {
        unsafe { libc::kill(self.0.id() as i32, libc::SIGTERM) };
        self.0.wait().unwrap();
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
            .replace("ghcr.io/nwylynko/agentic-dev-machines:latest", OLD)
            // What else a release may change: a right, a ConfigMap, a Pod.
            .replace(
                "resources: [\"limitranges\"]",
                "resources: [\"limitranges\", \"of-the-old-release\"]",
            )
            .replace(
                "current-context: lifecycle",
                "current-context: lifecycle # old",
            )
            .replace(
                "terminationGracePeriodSeconds: 30",
                "terminationGracePeriodSeconds: 29",
            );
        for old in ["of-the-old-release", "lifecycle # old", "Seconds: 29"] {
            assert!(
                manifest.contains(old),
                "the manifest has no place for {old}"
            );
        }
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
        let lifecycle = Lifecycle::start(root, &kubeconfig);
        Self {
            api,
            folder,
            lifecycle: Some(lifecycle),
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

    fn pullers(&self) -> Vec<String> {
        pullers(&self.api.kubeconfig())
    }

    fn controller(&self) -> Value {
        self.get(&["deployment", "adm-lifecycle"])["spec"].clone()
    }

    /// Starts `adm` of the release on `NEW`.
    fn start_adm(&self, arguments: &[&str]) -> Child {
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
        child
    }

    /// Runs it to its end, which must be a failure; its stderr.
    #[track_caller]
    fn adm(&self, arguments: &[&str]) -> String {
        let output = self.start_adm(arguments).wait_with_output().unwrap();
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(!output.status.success(), "{stderr}");
        stderr
    }

    /// Storage as `adm setup --without-longhorn` leaves it, so that setup and
    /// update get past it.
    fn without_longhorn(self) -> Self {
        let kubeconfig = self.api.kubeconfig();
        done(kubectl(
            &kubeconfig,
            &["delete", "namespace", "longhorn-system", "--wait=false"],
            None,
        ));
        done(kubectl(
            &kubeconfig,
            &[
                "delete",
                "configmap",
                "longhorn-default-setting",
                "-n",
                "longhorn-system",
            ],
            None,
        ));
        for name in ["cloud", "adm-replicated", "adm-scratch"] {
            let mut class = json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"name":name},"provisioner":"ebs.csi.aws.com"});
            if name != "cloud" {
                class["metadata"]["annotations"] = json!({"adm.dev/copied-from":"cloud"});
            }
            done(kubectl(&kubeconfig, &["create", "-f", "-"], Some(&class)));
        }
        self
    }

    /// Everything a release installs, without what Kubernetes counts.
    fn release(&self) -> Vec<Value> {
        let list = self.get(&["-f", self.path("old.yaml").to_str().unwrap()]);
        let kept = |object: &Value| {
            json!({"kind":object["kind"],"name":object["metadata"]["name"],
                "spec":object["spec"],"data":object["data"],"rules":object["rules"]})
        };
        list["items"].as_array().unwrap().iter().map(kept).collect()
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
    /// As `Work`, but the running controller's image can't be had any more.
    WorkButNotPrevious,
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
                        &["-n", "adm-system", "get", "daemonset", "-o", "json"],
                        None,
                    );
                    let sets = serde_json::from_slice::<Value>(&found.stdout).unwrap_or_default();
                    for set in sets["items"].as_array().into_iter().flatten() {
                        let name = set["metadata"]["name"].as_str().unwrap();
                        if ![PULLER, PREVIOUS_PULLER].contains(&name)
                            || set["metadata"]["labels"]["left-over"].is_string()
                            || seen
                                .iter()
                                .any(|old| old["metadata"]["uid"] == set["metadata"]["uid"])
                        {
                            continue;
                        }
                        fs::write(root.join("pull-seen"), "").unwrap();
                        run_pods(&kubeconfig, set, pulls);
                        seen.push(set.clone());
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
    let puller = set["metadata"]["name"].as_str().unwrap();
    let image = &template["spec"]["containers"][0]["image"];
    for node in nodes_of(set) {
        let name = format!("{puller}-{node}");
        let mut pod = json!({"apiVersion":"v1","kind":"Pod","metadata":template["metadata"],"spec":template["spec"]});
        pod["metadata"]["name"] = json!(name);
        pod["metadata"]["namespace"] = json!("adm-system");
        pod["metadata"]["ownerReferences"] = json!([{"apiVersion":"apps/v1","kind":"DaemonSet","name":puller,"uid":set["metadata"]["uid"],"controller":true}]);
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
            ("good", Pulls::WorkButNotPrevious) if puller == PREVIOUS_PULLER => {
                Some("made-up expiry")
            }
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
    if pulls != Pulls::Refused {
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
        assert!(cluster.pullers().is_empty(), "{told}");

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
    // Then the image that runs now, on the nodes that are left.
    let sets = kubelet.stop();
    let images: Vec<_> = sets
        .iter()
        .map(|set| set["spec"]["template"]["spec"]["containers"][0]["image"].clone())
        .collect();
    assert_eq!(images, [NEW, OLD], "{told}");
    assert_eq!(nodes_of(&sets[1]), ["good", "other-platform"]);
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
    assert!(cluster.pullers().is_empty(), "{told}");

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
    assert!(cluster.pullers().is_empty(), "{told}");
}

/// What the controller of a release does in its Pod.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Runs {
    Works,
    /// Its container keeps ending before it asks for the Lease.
    Crashes,
    /// As `Crashes`, but it takes the Lease just as it is stopped.
    TakesTheLeaseWhenStopped,
    /// It runs without ever asking for the Lease.
    NeverReady,
    /// It takes the Lease and opens the database, and is never ready.
    OpensTheDatabase,
}

/// A Pod's image, and the DaemonSets that were there when it started.
type Started = (String, Vec<String>);

/// The Deployment controller and the kubelet for the controller's one Pod.
struct Controller {
    stop: Arc<AtomicBool>,
    new: Arc<Mutex<Runs>>,
    /// Pods that are asked to stop stay for as long as this is set.
    hold: Arc<AtomicBool>,
    started: Arc<Mutex<Vec<Started>>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Drop for Controller {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let ended = self.thread.take().unwrap().join();
        assert!(thread::panicking() || ended.is_ok(), "{ended:?}");
    }
}

impl Controller {
    /// `previous` is what the image `OLD` does once it is started again.
    fn start(cluster: &mut Cluster, previous: Runs, new: Runs) -> Self {
        let (kubeconfig, root) = (cluster.api.kubeconfig(), cluster.folder.path().to_owned());
        let stop = Arc::new(AtomicBool::new(false));
        let hold = Arc::new(AtomicBool::new(false));
        let new = Arc::new(Mutex::new(new));
        let started = Arc::new(Mutex::new(Vec::new()));
        let (stopped, held, now, log) = (stop.clone(), hold.clone(), new.clone(), started.clone());
        let mut lifecycle = cluster.lifecycle.take();
        let mut pod = Some((run_controller(&kubeconfig, 0, Runs::Works), Runs::Works));
        let thread = thread::spawn(move || {
            let mut number = 0;
            while !stopped.load(Ordering::SeqCst) {
                thread::sleep(Duration::from_millis(100));
                let read = kubectl(
                    &kubeconfig,
                    &[
                        "get",
                        "deployment",
                        "adm-lifecycle",
                        "-n",
                        "adm-system",
                        "-o",
                        "json",
                    ],
                    None,
                );
                let deployment: Value = serde_json::from_slice(&read.stdout).unwrap();
                let wanted = deployment["spec"]["replicas"] != 0;
                let template = &deployment["spec"]["template"]["spec"];
                let same = pod
                    .as_ref()
                    .is_some_and(|((_, running), _)| running == template);
                if !(same && wanted)
                    && let Some(((name, _), runs)) = pod.as_ref()
                {
                    if held.load(Ordering::SeqCst) {
                        continue;
                    }
                    if let Some(lifecycle) = lifecycle.take() {
                        lifecycle.stop();
                    }
                    if *runs == Runs::TakesTheLeaseWhenStopped {
                        let taken =
                            json!({"metadata":{"annotations":{"adm.dev/fencing-token":"7"}}});
                        done(kubectl(
                            &kubeconfig,
                            &[
                                "patch",
                                "lease",
                                "adm-lifecycle-owner",
                                "-n",
                                "adm-system",
                                "--type=merge",
                                "-p",
                                &taken.to_string(),
                            ],
                            None,
                        ));
                    }
                    done(kubectl(
                        &kubeconfig,
                        &["delete", "pod", name, "-n", "adm-system", "--force"],
                        None,
                    ));
                    pod = None;
                }
                if wanted && pod.is_none() {
                    let image = template["containers"][0]["image"].as_str().unwrap();
                    log.lock()
                        .unwrap()
                        .push((image.to_owned(), pullers(&kubeconfig)));
                    let runs = if image == NEW {
                        *now.lock().unwrap()
                    } else {
                        previous
                    };
                    number += 1;
                    let made = run_controller(&kubeconfig, number, runs);
                    if matches!(runs, Runs::Works | Runs::OpensTheDatabase) {
                        lifecycle = Some(Lifecycle::start(&root, &kubeconfig));
                    }
                    pod = Some((made, runs));
                }
                let replicas = u8::from(pod.is_some());
                let ready = u8::from(pod.as_ref().is_some_and(|(_, runs)| *runs == Runs::Works));
                let status = json!({"status":{"observedGeneration":deployment["metadata"]["generation"],
                    "replicas":replicas,"updatedReplicas":replicas,"readyReplicas":ready,"availableReplicas":ready}});
                if deployment["status"]["observedGeneration"]
                    != status["status"]["observedGeneration"]
                    || deployment["status"]["replicas"].as_u64().unwrap_or(0) != u64::from(replicas)
                    || deployment["status"]["readyReplicas"].as_u64().unwrap_or(0)
                        != u64::from(ready)
                {
                    done(kubectl(
                        &kubeconfig,
                        &[
                            "patch",
                            "deployment",
                            "adm-lifecycle",
                            "-n",
                            "adm-system",
                            "--subresource=status",
                            "--type=merge",
                            "-p",
                            &status.to_string(),
                        ],
                        None,
                    ));
                }
            }
        });
        Self {
            stop,
            new,
            hold,
            started,
            thread: Some(thread),
        }
    }

    fn images(&self) -> Vec<String> {
        let started = self.started.lock().unwrap();
        started.iter().map(|(image, _)| image.clone()).collect()
    }
}

/// Makes the Deployment's Pod as it is now; its name and the template it is of.
fn run_controller(kubeconfig: &Path, number: u32, runs: Runs) -> (String, Value) {
    let deployment: Value = serde_json::from_slice(&done(kubectl(
        kubeconfig,
        &[
            "get",
            "deployment",
            "adm-lifecycle",
            "-n",
            "adm-system",
            "-o",
            "json",
        ],
        None,
    )))
    .unwrap();
    let template = &deployment["spec"]["template"];
    let name = format!("adm-lifecycle-{number}");
    let mut pod = json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":name,"namespace":"adm-system","labels":template["metadata"]["labels"]},"spec":template["spec"]});
    pod["spec"]["nodeName"] = json!("good");
    done(kubectl(kubeconfig, &["create", "-f", "-"], Some(&pod)));
    let (restarts, state, last) = match runs {
        Runs::Crashes | Runs::TakesTheLeaseWhenStopped => (
            3,
            json!({"waiting":{"reason":"CrashLoopBackOff"}}),
            json!({"terminated":{"exitCode":128,"reason":"StartError","message":"made-up crash"}}),
        ),
        _ => (
            0,
            json!({"running":{"startedAt":"2026-12-24T00:00:00Z"}}),
            json!({}),
        ),
    };
    let status = json!({"status":{"phase":"Running","containerStatuses":[{"name":"lifecycle","image":template["spec"]["containers"][0]["image"],"imageID":"","ready":runs == Runs::Works,"restartCount":restarts,"state":state,"lastState":last}]}});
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
            &status.to_string(),
        ],
        None,
    ));
    (name, template["spec"].clone())
}

#[track_caller]
fn wait_for(what: &str, mut there: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(60);
    while !there() {
        assert!(Instant::now() < deadline, "waited 60 s for {what}");
        thread::sleep(Duration::from_millis(50));
    }
}

#[track_caller]
fn assert_tells(told: &str, texts: &[&str]) {
    for text in texts {
        assert!(told.contains(text), "{text}: {told}");
    }
}

/// ADM-308: a new controller that never got the Lease can't have changed the
/// database, so the whole previous release comes back, and agents keep working.
#[test]
fn an_update_whose_controller_never_gets_ready_puts_the_previous_release_back() {
    let mut cluster = Cluster::start().without_longhorn();
    let before = cluster.release();
    let controller = Controller::start(&mut cluster, Runs::Works, Runs::NeverReady);
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let told = cluster.adm(&["__update-services"]);
    kubelet.stop();
    assert_tells(
        &told,
        &[
            "active workspace leases",
            "waiting for its containers to report ready",
            "adm update` again, or: kubectl -n adm-system scale deployment adm-lifecycle --replicas=1",
            "--version old --no-setup && adm setup",
            "the previous controller is ready, ",
            "released controller maintenance window",
            "The previous release was put back, and its controller (registry.example/adm-control:old) is ready",
            // And the client that matches it, or how to get that.
            "put back the client that matches the cluster",
        ],
    );
    assert!(
        !cluster
            .path("client-state/update-maintenance.json")
            .exists()
    );
    assert_eq!(cluster.release(), before);
    // Both images were kept on the nodes until the end, and only until then.
    assert_eq!(controller.images(), [NEW, OLD]);
    for (image, there) in controller.started.lock().unwrap().iter() {
        assert_eq!(there, &[PULLER, PREVIOUS_PULLER], "{image}");
    }
    assert!(cluster.pullers().is_empty());
}

/// A cluster can refuse one object of a release and take the others. What it
/// took is put back too, whether or not the controller was replaced by then.
#[test]
fn a_release_that_the_cluster_refuses_partway_is_taken_back() {
    let mut cluster = Cluster::start().without_longhorn();
    let before = cluster.release();
    let controller = Controller::start(&mut cluster, Runs::Works, Runs::NeverReady);
    let kubeconfig = cluster.api.kubeconfig();
    for refused in ["adm-lifecycle", "adm-failover"] {
        let policy = json!({"apiVersion":"admissionregistration.k8s.io/v1","kind":"ValidatingAdmissionPolicy","metadata":{"name":"refuse"},"spec":{
            "matchConstraints":{"resourceRules":[{"apiGroups":["apps"],"apiVersions":["v1"],"operations":["CREATE","UPDATE"],"resources":["deployments"]}]},
            "validations":[{"expression":format!("object.metadata.name != '{refused}' || object.spec.template.spec.containers.all(c, c.image != '{NEW}')"),"message":format!("made-up refusal of {refused}")}]}});
        let binding = json!({"apiVersion":"admissionregistration.k8s.io/v1","kind":"ValidatingAdmissionPolicyBinding","metadata":{"name":"refuse"},"spec":{"policyName":"refuse","validationActions":["Deny"]}});
        for object in [&policy, &binding] {
            done(kubectl(&kubeconfig, &["apply", "-f", "-"], Some(object)));
        }
        // The API server takes a moment to go by a new policy.
        let mut try_new = cluster.get(&["deployment", refused]);
        try_new["metadata"]
            .as_object_mut()
            .unwrap()
            .remove("resourceVersion");
        try_new["spec"]["template"]["spec"]["containers"][0]["image"] = json!(NEW);
        let refusal = format!("made-up refusal of {refused}");
        wait_for("the refusal", || {
            let tried = kubectl(
                &kubeconfig,
                &["replace", "--dry-run=server", "-f", "-"],
                Some(&try_new),
            );
            String::from_utf8_lossy(&tried.stderr).contains(&refusal)
        });

        let kubelet = Kubelet::start(&cluster, Pulls::Work);
        let told = cluster.adm(&["__update-services"]);
        kubelet.stop();
        assert_tells(
            &told,
            &[
                &refusal,
                "The previous release was put back, and its controller (registry.example/adm-control:old) is ready",
                "released controller maintenance window",
            ],
        );
        assert_eq!(cluster.release(), before, "{told}");
        assert!(cluster.pullers().is_empty(), "{told}");
        let replaced = refused != "adm-lifecycle";
        assert_eq!(told.contains("stopping it"), replaced, "{told}");
        // The new one may be stopped before its Pod starts.
        assert_eq!(
            controller.images().last().map(String::as_str),
            replaced.then_some(OLD),
            "{told}"
        );
    }
}

/// Once the new controller may have opened the database it stays: an older one
/// would drop what it doesn't know. It is never left at 0 replicas.
#[test]
fn a_controller_that_took_the_lease_while_it_was_stopped_is_started_again() {
    let mut cluster = Cluster::start().without_longhorn();
    let controller = Controller::start(&mut cluster, Runs::Works, Runs::TakesTheLeaseWhenStopped);
    let kubelet = Kubelet::start(&cluster, Pulls::WorkButNotPrevious);
    let told = cluster.adm(&["setup"]);
    kubelet.stop();
    assert_tells(
        &told,
        &[
            // An image that nobody can pull any more is no reason to stop.
            "warning: the running controller's image registry.example/adm-control:old can't be kept on the nodes: node good: ",
            "made-up expiry",
            "putting this one back may fail",
            "container lifecycle keeps crashing (3 restarts): exit code 128 (StartError): made-up crash",
            "It stays, and the previous controller (registry.example/adm-control:old) was not put back: it has taken over ADM's database",
        ],
    );
    let now = cluster.controller();
    assert_eq!(now["replicas"], 1, "{told}");
    assert_eq!(now["template"]["spec"]["containers"][0]["image"], NEW);
    wait_for("the new controller's second Pod", || {
        controller.images() == [NEW, NEW]
    });
}

/// It is only slow, or broken in a way that the previous release can't mend.
#[test]
fn a_controller_that_opened_the_database_is_waited_for_and_never_stopped() {
    let mut cluster = Cluster::start().without_longhorn();
    let controller = Controller::start(&mut cluster, Runs::Works, Runs::OpensTheDatabase);
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let started = Instant::now();
    let told = cluster.adm(&["__update-services"]);
    kubelet.stop();
    assert!(started.elapsed() > Duration::from_secs(180), "{told}");
    assert_tells(
        &told,
        &[
            "may have opened the database, so it stays",
            "was not put back: it has taken over ADM's database",
        ],
    );
    assert!(!told.contains("stopping it"), "{told}");
    assert_eq!(controller.images(), [NEW]);
    assert_eq!(cluster.controller()["replicas"], 1);
}

/// The previous controller fails too: both reasons, and it isn't left at 0.
#[test]
fn an_error_names_both_reasons_when_the_previous_controller_fails_too() {
    let mut cluster = Cluster::start().without_longhorn();
    let _controller = Controller::start(&mut cluster, Runs::Crashes, Runs::Crashes);
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let told = cluster.adm(&["__update-services"]);
    kubelet.stop();
    assert_tells(
        &told,
        &[
            "the new controller (registry.example/adm-control:new) didn't start: container lifecycle keeps crashing",
            "The previous controller (registry.example/adm-control:old) was put back and didn't start either: container lifecycle keeps crashing",
            "kubectl -n adm-system describe pods",
            "could not release controller maintenance window",
        ],
    );
    assert_eq!(cluster.controller()["replicas"], 1);
    assert!(
        cluster
            .path("client-state/update-maintenance.json")
            .exists()
    );
}

/// Nothing runs when the command is cut off between stopping the new controller
/// and putting the previous one back. The next `adm update` starts one first.
#[test]
fn an_update_starts_the_controller_that_a_cut_off_one_left_stopped() {
    let mut cluster = Cluster::start().without_longhorn();
    let controller = Controller::start(&mut cluster, Runs::Works, Runs::Crashes);
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let mut cut_off = cluster.start_adm(&["__update-services"]);
    wait_for("the new controller to start", || {
        controller.images() == [NEW]
    });
    controller.hold.store(true, Ordering::SeqCst);
    wait_for("the new controller to be stopped", || {
        cluster.controller()["replicas"] == 0
    });
    cut_off.kill().unwrap();
    let output = cut_off.wait_with_output().unwrap();
    assert_tells(
        &String::from_utf8(output.stderr).unwrap(),
        &[
            "If this command is cut off",
            "adm update` again, or: kubectl -n adm-system scale",
        ],
    );
    kubelet.stop();
    *controller.new.lock().unwrap() = Runs::Works;
    controller.hold.store(false, Ordering::SeqCst);
    // kubectl prints nothing for an empty list with --ignore-not-found.
    wait_for("its Pod to go", || {
        cluster.get(&["pods", "-l", "app.kubernetes.io/name=adm-lifecycle"]) == Value::Null
    });
    thread::sleep(Duration::from_secs(1));
    assert_eq!(
        cluster.controller()["replicas"],
        0,
        "nothing else starts it"
    );

    // It ends at the download of a client, after it has asked the controller.
    let told = cluster.adm(&["update", "--base-url", "http://127.0.0.1:9/none"]);
    assert_tells(
        &told,
        &[
            "no controller runs, it is scaled to 0; starting it",
            "managed ADM client update failed",
        ],
    );
    assert_eq!(cluster.controller()["replicas"], 1);
    assert_eq!(controller.images(), [NEW, NEW]);
}

/// ADM-393 (piece 5e): an installation from before adm-agy-gateway gets it on
/// its next `adm update` with the release's image, and the update returns
/// without waiting for gateway Pods to finish their 25-minute drain.
#[test]
fn an_update_installs_adm_agy_gateway_without_waiting_for_its_rollout() {
    let mut cluster = Cluster::start().without_longhorn();
    let kubeconfig = cluster.api.kubeconfig();
    // Simulate an installation from before adm-agy-gateway existed.
    for kind in ["deployment", "service", "networkpolicy", "serviceaccount"] {
        done(kubectl(
            &kubeconfig,
            &[
                "-n",
                "adm-system",
                "delete",
                kind,
                "adm-agy-gateway",
                "--ignore-not-found",
            ],
            None,
        ));
    }
    assert_eq!(cluster.get(&["deployment", "adm-agy-gateway"]), Value::Null);

    // Controller only makes Pods for adm-lifecycle; adm-agy-gateway stays at
    // 0 ready replicas, so an update that waited on it would time out.
    let _controller = Controller::start(&mut cluster, Runs::Works, Runs::Works);
    let kubelet = Kubelet::start(&cluster, Pulls::Work);
    let output = cluster
        .start_adm(&["__update-services"])
        .wait_with_output()
        .unwrap();
    kubelet.stop();
    let told = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.status.success(), "{told}");

    let gateway = cluster.get(&["deployment", "adm-agy-gateway"]);
    assert_eq!(
        gateway["spec"]["template"]["spec"]["containers"][0]["image"], NEW,
        "{gateway}"
    );
    assert_ne!(
        cluster.get(&["serviceaccount", "adm-agy-gateway"]),
        Value::Null
    );
    assert_ne!(cluster.get(&["service", "adm-agy-gateway"]), Value::Null);
    assert_ne!(
        cluster.get(&["networkpolicy", "adm-agy-gateway"]),
        Value::Null
    );
}
