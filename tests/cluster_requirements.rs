//! What ADM needs from a cluster (ADM-294): `adm doctor` shows each
//! requirement, and `adm setup` stops before it changes anything.
mod support;
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    net::TcpListener,
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Output, Stdio},
};
use support::adm_command;

/// Answers from the files beside it: an empty one is an object that isn't
/// there, one that isn't there itself an API that refuses.
const KUBECTL: &str = r#"#!/bin/sh
cd "$(dirname "$0")"
echo "$*" >> kubectl.log
answer() {
  [ -e "$1" ] || { echo "Error from server (Forbidden): $1 is forbidden" >&2; exit 1; }
  [ -s "$1" ] || { echo "Error from server (NotFound): $1 not found" >&2; exit 1; }
  cat "$1"
}
case "$*" in
  "get deployment adm-lifecycle "*" --ignore-not-found "*) ;; # nobody has installed ADM
  "get nodes -o json") answer nodes ;;
  "get pods -A -o json") answer pods ;;
  "get nodes,servicecidrs"*) answer network ;;
  "get configmap longhorn-default-setting"*) answer longhorn ;;
  "get csidriver driver.longhorn.io"*) answer csidriver ;;
  "get storageclass adm-scratch"*) answer scratch ;;
  "get storageclass "*) answer class ;;
  "get pvc adm-repository-bases"*) answer bases ;;
  *" exec adm-lifecycle-1 "*) answer from-lifecycle ;;
  *" exec adm-failover-1 "*) answer from-failover ;;
  *) echo "unexpected kubectl $*" >&2; exit 2 ;;
esac
"#;

fn node(name: &str) -> Value {
    json!({
        "metadata":{"name":name},
        "spec":{"podCIDRs":["10.42.0.0/24"]},
        "status":{
            "conditions":[{"type":"Ready","status":"True"}],
            "nodeInfo":{"kubeletVersion":"v1.36.5+k3s1","operatingSystem":"linux","architecture":"amd64","kernelVersion":"6.12.57+deb13-amd64","containerRuntimeVersion":"containerd://2.1.5-k3s1"},
            "runtimeHandlers":[{"name":"","features":{"userNamespaces":true}},{"name":"runc","features":{"userNamespaces":true}}],
        },
    })
}

fn pod(namespace: &str, name: &str, labels: Value) -> Value {
    json!({
        "metadata":{"namespace":namespace,"name":name,"labels":labels},
        "spec":{"nodeName":if name == "docker-2" { "k2" } else { "k1" }},
        "status":{"phase":"Running","podIP":"10.42.0.9","podIPs":[{"ip":"10.42.0.9"}],"conditions":[{"type":"Ready","status":"True"}]},
    })
}

/// A cluster that has everything, with one coding workspace. Each case then
/// changes one of these files.
fn healthy(root: &Path) {
    let service = |name: &str| {
        pod(
            "adm-system",
            &format!("{name}-1"),
            json!({"app.kubernetes.io/name":name}),
        )
    };
    let files = [
        ("nodes", json!({"items":[node("k1"), node("k2")]})),
        (
            "pods",
            json!({"items":[
                service("adm-lifecycle"),
                service("adm-failover"),
                pod("adm-w", "workspace-1", json!({"app.kubernetes.io/managed-by":"adm","adm.dev/workspace-id":"w","adm.dev/role":"coding"})),
                pod("adm-w", "docker-1", json!({"app.kubernetes.io/managed-by":"adm","adm.dev/docker-engine-of":"w"})),
                pod("adm-v", "docker-2", json!({"app.kubernetes.io/managed-by":"adm","adm.dev/docker-engine-of":"v"})),
            ]}),
        ),
        (
            "network",
            json!({"items":[
                {"kind":"Node","metadata":{"name":"k1"},"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"192.168.7.10"}]}},
                {"kind":"ServiceCIDR","metadata":{"name":"kubernetes"},"spec":{"cidrs":["10.43.0.0/16"]}},
                {"kind":"Service","metadata":{"name":"kubernetes"},"spec":{"clusterIPs":["10.43.0.1"],"ports":[{"port":443}]}},
            ]}),
        ),
        (
            "longhorn",
            json!({"metadata":{"name":"longhorn-default-setting"},"data":{}}),
        ),
        (
            "csidriver",
            json!({"metadata":{"name":"driver.longhorn.io"}}),
        ),
        (
            "scratch",
            json!({"metadata":{"name":"adm-scratch"},"provisioner":"driver.longhorn.io"}),
        ),
        (
            "class",
            json!({"metadata":{"name":"adm-replicated"},"provisioner":"driver.longhorn.io","parameters":{"numberOfReplicas":"3"}}),
        ),
        (
            "bases",
            json!({"status":{"phase":"Bound","accessModes":["ReadWriteMany"]}}),
        ),
    ];
    for (file, answer) in files {
        fs::write(root.join(file), answer.to_string()).unwrap();
    }
    fs::write(root.join("from-lifecycle"), "reached\n").unwrap();
    fs::write(root.join("from-failover"), "ECONNREFUSED\n").unwrap();
}

fn cluster() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(&kubectl, KUBECTL).unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(root.path().join("kubeconfig"), "fixture").unwrap();
    healthy(root.path());
    root
}

fn adm(root: &Path, arguments: &[&str], input: &str) -> Output {
    // Nothing listens there: the lifecycle isn't needed to check a cluster.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let mut child = adm_command()
        .env("HOME", root)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .arg("--kubeconfig")
        .arg(root.join("kubeconfig"))
        .args(["--lifecycle-url", &url])
        .args(arguments)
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

/// `adm doctor`'s Requirements section.
fn doctor(root: &Path) -> String {
    let output = adm(root, &["doctor"], "");
    assert!(output.status.success(), "{output:?}");
    let text = String::from_utf8(output.stdout).unwrap();
    text.split_once("Requirements:\n")
        .unwrap_or_else(|| panic!("no Requirements section:\n{text}"))
        .1
        .split_inclusive('\n')
        .take_while(|line| line.starts_with("  "))
        .collect()
}

fn change(root: &Path, file: &str, pointer: &str, value: Value) {
    let path = root.join(file);
    let mut answer: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    *answer
        .pointer_mut(pointer)
        .unwrap_or_else(|| panic!("{file} has no {pointer}")) = value;
    fs::write(path, answer.to_string()).unwrap();
}

#[test]
fn doctor_shows_each_requirement_of_a_healthy_cluster_as_met() {
    let root = cluster();
    assert_eq!(
        doctor(root.path()),
        "  met: Kubernetes 1.33 or later: v1.36.5+k3s1
  met: Linux amd64 nodes: 2 of 2
  met: User namespaces for Pods: every node's kernel and container runtime have them
  met: Privileged Pods that can run rootless Docker: a workspace's Docker runs on k1, k2
  met: Pod and Service addresses that ADM can read: Pods (10.42.0.0/24), Services (10.43.0.0/16) and nodes (192.168.7.10/32)
  met: Network policy that is enforced: workspace adm-w turned away a Pod that may not reach it
  met: Longhorn: installed
  met: Storage that isn't tied to one node: adm-replicated keeps 3 copies
  met: A volume that several nodes can mount: the repository bases are on one
"
    );
    let output = adm(root.path(), &["doctor", "--json"], "");
    let report: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        report["requirements"][0],
        json!({"name":"Kubernetes 1.33 or later","status":"met","detail":"v1.36.5+k3s1"})
    );
}

#[test]
fn doctor_says_what_is_missing_and_what_to_do() {
    let root = cluster();
    let root = root.path();
    let info = |field: &str| format!("/items/1/status/nodeInfo/{field}");
    for (file, pointer, value, expected) in [
        (
            "nodes",
            info("kubeletVersion"),
            json!("v1.32.9"),
            "  Missing: Kubernetes 1.33 or later: k2 runs v1.32.9\n    Next: upgrade Kubernetes on these nodes\n",
        ),
        (
            "nodes",
            info("architecture"),
            json!("arm64"),
            "  Missing: Linux amd64 nodes: k2 is linux/arm64\n    Next: ADM's images are linux/amd64 only: taint these nodes",
        ),
        (
            "nodes",
            info("kernelVersion"),
            json!("6.1.0-41-amd64"),
            "  Missing: User namespaces for Pods: k2 has Linux 6.1.0-41-amd64\n    Next: these nodes need Linux 6.3 or later",
        ),
        (
            "nodes",
            "/items/1/status/runtimeHandlers/0/features/userNamespaces".to_owned(),
            json!(false),
            "  Missing: User namespaces for Pods: k2 has containerd://2.1.5-k3s1, which reports no support for them\n",
        ),
        (
            "network",
            "/items/0/spec/podCIDRs".to_owned(),
            json!([]),
            "Pod and Service addresses that ADM can read: can't read the cluster's Pod range",
        ),
        (
            "pods",
            "/items/0/status/podIPs/0/ip".to_owned(),
            json!("11.99.0.7"),
            "  Missing: Pod and Service addresses that ADM can read: Pod adm-system/adm-lifecycle-1 has the address 11.99.0.7",
        ),
        (
            "pods",
            "/items/4/status/conditions".to_owned(),
            json!([]),
            "  not checked: Privileged Pods that can run rootless Docker: a workspace's Docker runs on k1, but none does on k2 now\n",
        ),
        (
            "class",
            "/provisioner".to_owned(),
            json!("rancher.io/local-path"),
            "  Missing: Storage that isn't tied to one node: StorageClass adm-replicated uses node-local rancher.io/local-path\n    Next: choose a StorageClass",
        ),
        (
            "class",
            "/provisioner".to_owned(),
            json!("ebs.csi.aws.com"),
            "  not checked: Storage that isn't tied to one node: StorageClass adm-replicated uses ebs.csi.aws.com",
        ),
        (
            "bases",
            "/status".to_owned(),
            json!({"phase":"Pending"}),
            "  Missing: A volume that several nodes can mount: PersistentVolumeClaim adm-repository-bases is Pending\n    Next: its StorageClass must support ReadWriteMany",
        ),
    ] {
        healthy(root);
        change(root, file, &pointer, value);
        let section = doctor(root);
        assert!(section.contains(expected), "{expected:?} in:\n{section}");
    }

    for (file, answer, expected) in [
        (
            "from-failover",
            "reached\n",
            "  Missing: Network policy that is enforced: Pod adm-failover-1 reached workspace adm-w, which that workspace's network policy forbids\n    Next: workspaces can reach each other",
        ),
        // Nobody reached it: that isn't the policy's doing.
        (
            "from-lifecycle",
            "timeout\n",
            "  not checked: Network policy that is enforced: the lifecycle couldn't reach workspace adm-w either (timeout)",
        ),
        (
            "longhorn",
            "",
            "  Missing: Longhorn: the cluster has no longhorn-system/longhorn-default-setting, but has Longhorn's CSI driver\n    Next: ADM requires Longhorn's settings. Install it first",
        ),
        (
            "pods",
            r#"{"items":[]}"#,
            "  not checked: Privileged Pods that can run rootless Docker: shows once a coding workspace runs.",
        ),
        (
            "pods",
            r#"{"items":[]}"#,
            "  not checked: Network policy that is enforced: shows once a workspace runs.",
        ),
    ] {
        healthy(root);
        fs::write(root.join(file), answer).unwrap();
        let section = doctor(root);
        assert!(section.contains(expected), "{expected:?} in:\n{section}");
    }
}

/// ADM-295: what `adm setup` was told to do without is neither met nor missing.
#[test]
fn an_installation_without_longhorn_leaves_out_what_only_longhorn_gives() {
    let root = cluster();
    let root = root.path();
    let copy = |name: &str, node_local: Value| {
        json!({"metadata":{"name":name,"annotations":{"adm.dev/copied-from":"local-path","adm.dev/node-local":node_local}},"provisioner":"rancher.io/local-path"}).to_string()
    };
    for file in ["longhorn", "csidriver"] {
        fs::write(root.join(file), "").unwrap();
    }
    // The disks are still Longhorn's, so it is gone, not left out.
    let section = doctor(root);
    assert!(
        section.contains("  Missing: Longhorn: this installation uses it, and it is no longer in the cluster\n    Next: Install it first"),
        "{section}"
    );
    fs::write(root.join("scratch"), copy("adm-scratch", Value::Null)).unwrap();
    fs::write(
        root.join("class"),
        copy("adm-replicated", json!("accepted")),
    )
    .unwrap();
    fs::write(
        root.join("bases"),
        json!({"spec":{"accessModes":["ReadWriteOnce"]},"status":{"phase":"Bound","accessModes":["ReadWriteOnce"]}}).to_string(),
    )
    .unwrap();
    let section = doctor(root);
    for line in [
        "  left out: Longhorn: ADM runs without it: no disk reports",
        "  left out: Storage that isn't tied to one node: adm-replicated is a copy of local-path",
        "  left out: A volume that several nodes can mount: each workspace keeps its own copy",
    ] {
        assert!(section.contains(line), "{line:?} in:\n{section}");
    }
    assert!(!section.contains("Missing"), "{section}");
    // And doctor doesn't ask for an option that a create no longer needs.
    let human = String::from_utf8(adm(root, &["doctor"], "").stdout).unwrap();
    assert!(
        human.contains("Note: Each workspace stays on one node, as accepted in adm setup.")
            && !human.contains("--allow-node-local-storage"),
        "{human}"
    );
    fs::write(root.join("class"), copy("adm-replicated", Value::Null)).unwrap();
    assert!(doctor(root).contains("  Missing: Storage that isn't tied to one node: "));
    // Longhorn installed since: nothing changes until setup is run again.
    fs::write(root.join("longhorn"), "{}").unwrap();
    let section = doctor(root);
    assert!(
        section.contains("  left out: Longhorn: installed, but ADM was set up without it\n    Next: run adm setup"),
        "{section}"
    );
}

#[test]
fn a_check_that_fails_is_neither_met_nor_missing() {
    let root = cluster();
    let root = root.path();
    for (file, name) in [
        ("nodes", "Kubernetes 1.33 or later"),
        ("pods", "Privileged Pods that can run rootless Docker"),
        ("network", "Pod and Service addresses that ADM can read"),
        ("from-failover", "Network policy that is enforced"),
        ("longhorn", "Longhorn"),
        ("class", "Storage that isn't tied to one node"),
        ("bases", "A volume that several nodes can mount"),
    ] {
        healthy(root);
        fs::remove_file(root.join(file)).unwrap();
        let section = doctor(root);
        assert!(
            section.contains(&format!("  couldn't check: {name}: ")),
            "{name} in:\n{section}"
        );
    }
    // One line, not nine, when the cluster doesn't answer at all.
    for file in ["nodes", "pods", "network", "longhorn", "class", "bases"] {
        let _ = fs::remove_file(root.join(file));
    }
    let section = doctor(root);
    assert_eq!(section.lines().count(), 1, "{section}");
    assert!(
        section.contains("couldn't check any of them: "),
        "{section}"
    );
}

#[test]
fn a_node_that_its_owner_keeps_workspaces_off_needs_nothing() {
    let root = cluster();
    let mut control_plane = node("arm-control");
    control_plane["status"]["nodeInfo"]["architecture"] = json!("arm64");
    control_plane["spec"]["taints"] =
        json!([{"key":"node-role.kubernetes.io/control-plane","effect":"NoSchedule"}]);
    change(root.path(), "nodes", "/items/1", control_plane);
    let section = doctor(root.path());
    assert!(
        section.contains("  met: Linux amd64 nodes: 1 of 1\n"),
        "{section}"
    );
    // Cordoned is for now: the node comes back.
    change(
        root.path(),
        "nodes",
        "/items/1/spec/taints",
        json!([{"key":"node.kubernetes.io/unschedulable","effect":"NoSchedule"}]),
    );
    let section = doctor(root.path());
    assert!(
        section.contains("  Missing: Linux amd64 nodes: arm-control is linux/arm64\n"),
        "{section}"
    );
}

#[test]
fn setup_names_everything_that_is_missing_at_once_and_changes_nothing() {
    let root = cluster();
    let root = root.path();
    change(
        root,
        "nodes",
        "/items/0/status/nodeInfo/kubeletVersion",
        json!("v1.31.2"),
    );
    fs::write(root.join("longhorn"), "").unwrap();
    // Not installed yet, so no workspace proves anything either.
    fs::write(root.join("pods"), r#"{"items":[]}"#).unwrap();
    fs::write(root.join("bases"), "").unwrap();
    // A check that fails is no proof that all is well.
    fs::remove_file(root.join("class")).unwrap();
    let output = adm(root, &["setup"], "\n\n\n\n");
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success(), "{error}");
    for expected in [
        "not checked: Network policy that is enforced: ",
        "not checked: Privileged Pods that can run rootless Docker: ",
        "not checked: A volume that several nodes can mount: ",
        "Nothing was changed.",
        "  Missing: Kubernetes 1.33 or later: k1 runs v1.31.2",
        "  Missing: Longhorn: ",
        "  couldn't check: Storage that isn't tied to one node: ",
        "docs/installation.md",
    ] {
        assert!(error.contains(expected), "{expected:?} in:\n{error}");
    }
    let calls = fs::read_to_string(root.join("kubectl.log")).unwrap();
    assert!(
        calls.lines().all(|call| call.starts_with("get ")),
        "{calls}"
    );
    assert!(!root.join("config/adm/config.json").exists());
}

#[test]
fn setup_goes_on_when_only_the_network_policy_check_cannot_run() {
    let root = cluster();
    let root = root.path();
    let setup = || {
        let output = adm(root, &["setup"], "\n\n\n\n");
        String::from_utf8_lossy(&output.stderr).into_owned()
    };
    let past_the_checks = |error: &str| !error.contains("doesn't have everything ADM needs");
    // The Pods that would prove it are ADM's own, and setup may be repairing them.
    for file in ["from-failover", "from-lifecycle"] {
        healthy(root);
        fs::remove_file(root.join(file)).unwrap();
        let error = setup();
        assert!(
            error.contains("warning: couldn't check: Network policy that is enforced: "),
            "{error}"
        );
        assert!(past_the_checks(&error), "{error}");
    }
    // A Pod that got in is a finding, whatever the other one says.
    healthy(root);
    fs::remove_file(root.join("from-lifecycle")).unwrap();
    fs::write(root.join("from-failover"), "reached\n").unwrap();
    let error = setup();
    assert!(!past_the_checks(&error), "{error}");
    assert!(
        error.contains("  Missing: Network policy that is enforced: "),
        "{error}"
    );
}
