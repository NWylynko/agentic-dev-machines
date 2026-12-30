//! ADM against a real Kubernetes API server (ADM-168). A path that has moved
//! from kubectl to kube-rs is tested here, not with a fake kubectl.
//! Linux only: Kubernetes publishes no API server for macOS.
#![cfg(target_os = "linux")]

mod support;

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Child, ExitStatus, Output, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use support::{
    adm_command,
    api_proxy::{ApiProxy, Fault},
    api_server::{ApiServer, ends_with_test},
};

#[track_caller]
fn wait_for<T>(what: &str, mut read: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(value) = read() {
            return value;
        }
        assert!(Instant::now() < deadline, "waited 30 s for {what}");
        thread::sleep(Duration::from_millis(50));
    }
}

const TOKEN: &str = "synthetic-lifecycle-token";

/// `adm lifecycle-serve`, killed when the test ends.
struct Lifecycle {
    child: Child,
    log: PathBuf,
}

impl Lifecycle {
    /// Its state is in `folder`, so the next one there has the same database.
    fn start(folder: &Path, kubeconfig: &Path) -> Self {
        Self::start_with(folder, kubeconfig, &[])
    }

    fn start_with(folder: &Path, kubeconfig: &Path, environment: &[(&str, &str)]) -> Self {
        fs::write(folder.join("token"), TOKEN).unwrap();
        let log = (1..)
            .map(|number| folder.join(format!("lifecycle-{number}.log")))
            .find(|log| !log.exists())
            .unwrap();
        let child = ends_with_test(&mut adm_command())
            .arg("--state-dir")
            .arg(folder.join("state"))
            .arg("--kubeconfig")
            .arg(kubeconfig)
            .arg("--lifecycle-token-file")
            .arg(folder.join("token"))
            .args(["lifecycle-serve", "--host", "127.0.0.1", "--port", "0"])
            .env("ADM_PROVIDER_AUTH_URL", support::logged_out_authority_url())
            .envs(environment.iter().copied())
            .stdout(Stdio::null())
            .stderr(fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        Self { child, log }
    }

    fn log(&self) -> String {
        fs::read_to_string(&self.log).unwrap()
    }

    /// What `/health` answers, once the lifecycle listens. 503 is a lifecycle
    /// that takes no more work because it may not be the owner.
    fn health(&self) -> u16 {
        self.ask("GET", "/health", TOKEN, Value::Null).0
    }

    fn ask(&self, method: &str, path: &str, token: &str, body: Value) -> (u16, Value) {
        let address = wait_for("the lifecycle to listen", || {
            let log = self.log();
            let (_, rest) = log.split_once("adm lifecycle ready on ")?;
            rest.split_once('\n').map(|(address, _)| address.to_owned())
        });
        let request = reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .request(method.parse().unwrap(), format!("http://{address}{path}"))
            .bearer_auth(token);
        let request = match body {
            Value::Null => request,
            body => request.json(&body),
        };
        let answer = request.send().unwrap();
        (answer.status().as_u16(), answer.json().unwrap_or_default())
    }

    /// Returns once it says that it waits for the Lease of another one.
    fn waiting(&self) {
        wait_for("the lifecycle to wait", || {
            self.log()
                .contains("held by another active owner")
                .then_some(())
        });
    }

    fn terminate(&self) {
        assert_eq!(
            unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) },
            0
        );
    }

    fn end(&mut self) -> ExitStatus {
        wait_for("the lifecycle's end", || self.child.try_wait().unwrap())
    }
}

impl Drop for Lifecycle {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if thread::panicking() {
            eprintln!("--- {} ---\n{}", self.log.display(), self.log());
        }
    }
}

/// An API server with the lifecycle's namespace, and a folder for its state.
fn cluster() -> (ApiServer, tempfile::TempDir) {
    let api = ApiServer::start();
    kubectl(&api, &["create", "namespace", "adm-system"]);
    (api, tempfile::tempdir().unwrap())
}

fn kubectl(api: &ApiServer, args: &[&str]) {
    let output = api.kubectl().args(args).output().unwrap();
    assert!(output.status.success(), "{output:?}");
}

fn lease(api: &ApiServer) -> Option<Value> {
    let output = api
        .kubectl()
        .args(["get", "lease", "adm-lifecycle-owner", "-n", "adm-system"])
        .args(["-o", "json"])
        .output()
        .unwrap();
    serde_json::from_slice(&output.stdout).ok()
}

fn fencing_token(lease: &Value) -> &str {
    lease["metadata"]["annotations"]["adm.dev/fencing-token"]
        .as_str()
        .unwrap()
}

/// The API server leaves an empty holder out or keeps it.
fn holder(lease: &Value) -> &str {
    lease["spec"]["holderIdentity"].as_str().unwrap_or("")
}

fn taken(api: &ApiServer, token: &str) -> Value {
    wait_for("a lifecycle to take the Lease", || {
        lease(api).filter(|now| fencing_token(now) == token && !holder(now).is_empty())
    })
}

/// The Lease once somebody wrote it after `before`.
fn written_after(api: &ApiServer, before: &Value) -> Value {
    wait_for("the next write of the Lease", || {
        lease(api).filter(|now| {
            now["metadata"]["resourceVersion"] != before["metadata"]["resourceVersion"]
        })
    })
}

/// The same owner still has it: the Lease was renewed, not taken again.
#[track_caller]
fn assert_renewed(before: &Value, after: &Value) {
    assert_eq!(holder(after), holder(before));
    assert_eq!(fencing_token(after), fencing_token(before));
    assert_eq!(after["spec"]["acquireTime"], before["spec"]["acquireTime"]);
    assert_ne!(after["spec"]["renewTime"], before["spec"]["renewTime"]);
}

/// ADM-243, with what a real API server makes of the Lease: it checks the
/// object and its resourceVersion on every write.
#[test]
fn a_lifecycle_takes_renews_and_hands_over_its_lease_on_a_real_api_server() {
    let (api, folder) = cluster();
    let mut first = Lifecycle::start(folder.path(), &api.kubeconfig());
    let owned = taken(&api, "1");
    assert_renewed(&owned, &written_after(&api, &owned));

    first.terminate();
    assert_eq!(first.end().code(), Some(0));
    let free = lease(&api).unwrap();
    assert_eq!(holder(&free), "", "{free}");

    // Started once: with the Lease still held it would exit.
    let _second = Lifecycle::start(folder.path(), &api.kubeconfig());
    assert_ne!(holder(&taken(&api, "2")), holder(&owned));
}

/// A restart of the API server takes seconds, and the Lease outlives it. Until
/// ADM-168 one failed renewal ended the lifecycle's work until its Pod was
/// restarted.
#[test]
fn a_lifecycle_keeps_its_lease_while_the_api_server_restarts() {
    let (mut api, folder) = cluster();
    let lifecycle = Lifecycle::start(folder.path(), &api.kubeconfig());
    let owned = taken(&api, "1");
    let renewed = written_after(&api, &owned);
    // The next renewal comes 5 s after this one, and finds nobody there.
    thread::sleep(Duration::from_secs(4));
    api.stop();
    thread::sleep(Duration::from_secs(2));
    api.start_again();
    assert_renewed(&renewed, &written_after(&api, &renewed));
    assert_eq!(lifecycle.health(), 200);
}

/// While nobody answers, the owner stops before another may start, and stays
/// stopped once the answers come back.
#[test]
fn a_lifecycle_stops_work_before_its_lease_runs_out_when_the_api_server_hangs() {
    let (api, folder) = cluster();
    let lifecycle = Lifecycle::start(folder.path(), &api.kubeconfig());
    let owned = taken(&api, "1");
    assert_eq!(lifecycle.health(), 200);
    written_after(&api, &owned);
    api.hang();
    let hung = Instant::now();
    while lifecycle.health() == 200 {
        assert!(
            hung.elapsed() < Duration::from_secs(15),
            "another lifecycle could have taken the Lease by now"
        );
        thread::sleep(Duration::from_millis(100));
    }
    api.resume();
    let last = lease(&api).unwrap();
    thread::sleep(Duration::from_secs(6));
    assert_eq!(lease(&api).unwrap(), last, "a lost Lease is not renewed");
    assert_eq!(lifecycle.health(), 503);
}

/// The database still knows the
/// last token. Until ADM-168 every new lifecycle took token 1 and was refused.
#[test]
fn a_deleted_lease_is_taken_again_with_a_higher_token_after_one_lease_time() {
    let (api, folder) = cluster();
    let first = Lifecycle::start(folder.path(), &api.kubeconfig());
    taken(&api, "1");
    assert_eq!(first.health(), 200);
    kubectl(
        &api,
        &["delete", "lease", "adm-lifecycle-owner", "-n", "adm-system"],
    );
    wait_for("the owner to see it", || {
        (first.health() == 503).then_some(())
    });
    assert!(lease(&api).is_none(), "only a new owner may create it");
    drop(first);

    let started = Instant::now();
    let second = Lifecycle::start(folder.path(), &api.kubeconfig());
    taken(&api, "2");
    assert!(
        started.elapsed() >= Duration::from_secs(15),
        "an owner nobody can see may work for one more Lease time"
    );
    assert_eq!(second.health(), 200);
}

/// A crashed lifecycle never frees its Lease. The next one waits for it to run
/// out in its own process, and until then opens no database and no port. The
/// API server restarts meanwhile.
#[test]
fn the_next_lifecycle_waits_for_the_lease_of_a_crashed_one_and_takes_over_when_it_runs_out() {
    let (mut api, folder) = cluster();
    let first = Lifecycle::start(folder.path(), &api.kubeconfig());
    let owned = taken(&api, "1");
    assert_eq!(first.health(), 200);
    drop(first);
    let crashed = Instant::now();
    let left = lease(&api).unwrap();
    assert_eq!(holder(&left), holder(&owned));
    // Nothing can open a database that is a folder.
    let database = folder.path().join("state/workspaces.sqlite");
    let aside = folder.path().join("aside.sqlite");
    fs::rename(&database, &aside).unwrap();
    fs::create_dir(&database).unwrap();

    let mut stopped = Lifecycle::start(folder.path(), &api.kubeconfig());
    stopped.waiting();
    stopped.terminate();
    assert_eq!(stopped.end().code(), Some(0));

    let mut next = Lifecycle::start(folder.path(), &api.kubeconfig());
    next.waiting();
    api.stop();
    thread::sleep(Duration::from_secs(2));
    api.start_again();
    assert_eq!(lease(&api).unwrap(), left, "a held Lease is not touched");
    assert!(!next.log().contains("adm lifecycle ready on"));
    assert!(next.child.try_wait().unwrap().is_none(), "it waits");
    fs::remove_dir(&database).unwrap();
    fs::rename(&aside, &database).unwrap();

    let second = taken(&api, "2");
    assert_ne!(holder(&second), holder(&owned));
    assert_eq!(next.health(), 200);
    let took = crashed.elapsed();
    assert!(took < Duration::from_secs(20), "took over after {took:?}");
}

/// The state folder's files and what is in them.
fn state(folder: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut files: Vec<_> = fs::read_dir(folder.join("state"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .map(|path| (path.clone(), fs::read(&path).unwrap()))
        .collect();
    files.sort();
    files
}

/// ADM-308: `adm update` puts the previous controller back when the Lease's
/// token hasn't changed. That is safe only while a lifecycle writes nothing to
/// the database before it has raised the token.
#[test]
fn a_lifecycle_without_the_lease_leaves_the_database_and_the_token_unchanged() {
    let (api, folder) = cluster();
    let mut first = Lifecycle::start(folder.path(), &api.kubeconfig());
    let owned = taken(&api, "1");
    assert_eq!(first.health(), 200);
    first.terminate();
    assert_eq!(first.end().code(), Some(0));
    // Stopped while one of its threads had the database open, it leaves SQLite's
    // -wal and -shm there, which the next one to close the database removes.
    let database = folder.path().join("state/workspaces.sqlite");
    let settled = rusqlite::Connection::open(database).unwrap();
    settled
        .query_row("SELECT COUNT(*) FROM workspaces", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap();
    settled.close().unwrap();
    let before = state(folder.path());
    assert!(
        before
            .iter()
            .any(|(path, _)| path.ends_with("workspaces.sqlite"))
    );

    // Another one holds the Lease.
    let hold = |holder: &str| {
        let until = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 600;
        let patch = json!({"metadata":{"annotations":{"adm.dev/renew-unix":until.to_string()}},"spec":{"holderIdentity":holder}});
        kubectl(
            &api,
            &[
                "patch",
                "lease",
                "adm-lifecycle-owner",
                "-n",
                "adm-system",
                "--type=merge",
                "-p",
                &patch.to_string(),
            ],
        );
    };
    hold("somebody-else");
    let mut waits = Lifecycle::start(folder.path(), &api.kubeconfig());
    waits.waiting();
    thread::sleep(Duration::from_secs(2));
    assert!(waits.child.try_wait().unwrap().is_none(), "it waits");
    assert_eq!(state(folder.path()), before);
    drop(waits);

    // The Lease is free, and the write that would take it never arrives.
    hold("");
    let proxy = ApiProxy::start(&api);
    proxy.set(Fault::HoldAll);
    let mut refused = Lifecycle::start(folder.path(), &proxy.kubeconfig);
    wait_for("it to ask for the Lease", || {
        (proxy.held() > 0).then_some(())
    });
    assert!(!refused.end().success());
    assert_eq!(state(folder.path()), before);
    assert_eq!(fencing_token(&lease(&api).unwrap()), fencing_token(&owned));

    // The next owner has a higher one.
    let _next = Lifecycle::start(folder.path(), &api.kubeconfig());
    taken(&api, "2");
}

/// The write is in the cluster, so the next try finds a newer Lease that is
/// its own.
#[test]
fn a_renewal_whose_answer_got_lost_does_not_lose_the_lease() {
    let (api, folder) = cluster();
    let proxy = ApiProxy::start(&api);
    let lifecycle = Lifecycle::start(folder.path(), &proxy.kubeconfig);
    let owned = taken(&api, "1");
    proxy.set(Fault::LoseAnswer);
    let applied = written_after(&api, &owned);
    assert_eq!(proxy.held(), 1);
    assert_renewed(&owned, &applied);
    assert_renewed(&owned, &written_after(&api, &applied));
    assert!(lifecycle.log().contains("didn't answer within"));
    assert_eq!(lifecycle.health(), 200);
}

/// A renewal arrives late, after the lifecycle gave up on it and just before
/// its next one, which then conflicts with the lifecycle's own write.
#[test]
fn a_conflict_with_the_lifecycles_own_late_renewal_does_not_lose_the_lease() {
    let (api, folder) = cluster();
    let proxy = ApiProxy::start(&api);
    let lifecycle = Lifecycle::start(folder.path(), &proxy.kubeconfig);
    let owned = taken(&api, "1");
    proxy.set(Fault::Overtake);
    let late = written_after(&api, &owned);
    assert_renewed(&owned, &late);
    assert_renewed(&owned, &written_after(&api, &late));
    assert_eq!(proxy.overtaken(), Some(409));
    assert_eq!(lifecycle.health(), 200);
}

/// The renewal in flight when the lifecycle is stopped arrives after the Lease
/// was freed, and must not take it back.
#[test]
fn a_renewal_that_arrives_after_the_clean_stop_does_not_take_the_lease_back() {
    let (api, folder) = cluster();
    let proxy = ApiProxy::start(&api);
    let mut first = Lifecycle::start(folder.path(), &proxy.kubeconfig);
    taken(&api, "1");
    proxy.set(Fault::HoldAll);
    wait_for("a renewal in flight", || (proxy.held() == 1).then_some(()));
    // The writes from here on pass; the one in flight still waits.
    proxy.set(Fault::None);
    first.terminate();
    assert_eq!(first.end().code(), Some(0));
    let free = lease(&api).unwrap();
    assert_eq!(holder(&free), "");
    assert_eq!(proxy.deliver(), [409]);
    assert_eq!(lease(&api).unwrap(), free);

    let _second = Lifecycle::start(folder.path(), &api.kubeconfig());
    taken(&api, "2");
}

/// Kubernetes kills the Pod 30 s after it asked it to stop.
#[test]
fn a_stop_while_no_write_is_answered_leaves_the_lease_to_run_out() {
    let (api, folder) = cluster();
    let proxy = ApiProxy::start(&api);
    let mut lifecycle = Lifecycle::start(folder.path(), &proxy.kubeconfig);
    taken(&api, "1");
    proxy.set(Fault::HoldAll);
    wait_for("a renewal in flight", || (proxy.held() == 1).then_some(()));
    let held = lease(&api).unwrap();
    let asked = Instant::now();
    lifecycle.terminate();
    lifecycle.end();
    assert!(
        asked.elapsed() < Duration::from_secs(15),
        "{:?}",
        asked.elapsed()
    );
    assert_eq!(lease(&api).unwrap(), held);
}

// --- What the lifecycle asks for a request -----------------------------------------

/// A Pod of this workspace, and a token only that Pod has.
fn runtime(api: &ApiServer, namespace: &str, id: &str, pod_name: &str) -> (String, String) {
    let mut runtime = pod(namespace, pod_name, "node-a", workspace_labels(id));
    runtime["spec"]["serviceAccountName"] = "adm-runtime".into();
    create_all(api, &[runtime]);
    let uid = read(api, &["pod", pod_name, "-n", namespace])["metadata"]["uid"].clone();
    let uid = uid.as_str().unwrap().to_owned();
    let token = api
        .kubectl()
        .args(["create", "token", "adm-runtime", "-n", namespace])
        .args(["--audience", "adm-lifecycle", "--bound-object-kind", "Pod"])
        .args(["--bound-object-name", pod_name, "--bound-object-uid", &uid])
        .output()
        .unwrap();
    assert!(token.status.success(), "{token:?}");
    let token = String::from_utf8(token.stdout).unwrap().trim().to_owned();
    (uid, token)
}

/// A machine that has joined the cluster, with this Pod range.
fn machine(name: &str, address: &str, pods: &str) -> Value {
    let mut machine = node(name, "True", 86_400);
    machine["spec"] = json!({"podCIDR":pods,"podCIDRs":[pods]});
    machine["status"]["addresses"] = json!([{"type":"InternalIP","address":address}]);
    machine
}

fn workspace_operation(name: &str) -> Value {
    json!({"operationId":"7c0e8f1a-94b3-4d27-8a55-1f6b3c9d2e40","kind":"create","spec":{
        "name":name,"role":"coding","image":"registry.test/image","storage_class":"test-storage",
        "storage_size":"1Gi","cpu":"1","memory":"1Gi","agent_enabled":true,"repositories":false,
        "catalog":{"repositories":[]},"repository":null,"cwd":"/repos","model":null,"herdr_space":null}})
}

/// Creates one through the lifecycle, on a first machine `node-a`; its ID and
/// namespace, once its objects are there. Nothing starts its Pods here.
fn workspace(api: &ApiServer, lifecycle: &Lifecycle) -> (String, String) {
    let class = |name: &str| {
        json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass","metadata":{"name":name},
            "provisioner":"registry.test/disk"})
    };
    create_all(
        api,
        &[
            machine("node-a", "203.0.113.1", "10.42.0.0/24"),
            class("adm-scratch"),
            class("test-storage"),
        ],
    );
    let (status, created) =
        lifecycle.ask("POST", "/v1/operations", TOKEN, workspace_operation("real"));
    assert_eq!(status, 202, "{created}");
    let id = created["workspaceId"].as_str().unwrap().to_owned();
    let list = || lifecycle.ask("GET", "/v1/workspaces", TOKEN, Value::Null).1;
    let namespace = wait_for("the workspace", || {
        Some(list()[0]["namespace"].as_str()?.to_owned())
    });
    wait_for("its Pods' account", || {
        let account = ["get", "serviceaccount", "adm-runtime", "-n", &namespace];
        let found = api.kubectl().args(account).output().unwrap();
        found.status.success().then_some(())
    });
    (id, namespace)
}

/// A runtime shows who it is with its Pod's token, which Kubernetes checks,
/// and a second Pod gets the lease only once the first is gone. While the API
/// server is away the answer is 503, which a runner waits out.
#[test]
fn a_runtime_is_known_by_its_pods_token_and_an_api_outage_is_no_refusal() {
    let (mut api, folder) = cluster();
    let lifecycle = Lifecycle::start(folder.path(), &api.kubeconfig());
    let (id, namespace) = workspace(&api, &lifecycle);
    let list = || lifecycle.ask("GET", "/v1/workspaces", TOKEN, Value::Null).1;
    let claim = |(uid, token): &(String, String)| {
        let path = format!("/v1/workspaces/{id}/runtime/lease");
        lifecycle.ask("POST", &path, token, json!({"holder":uid}))
    };

    let old = runtime(&api, &namespace, &id, "old");
    let (status, lease) = claim(&old);
    assert_eq!(status, 200, "{lease}");
    let shown = &list()[0]["runtime_status"];
    assert_eq!(shown["podName"], "old", "{shown}");
    assert_eq!(shown["nodeName"], "node-a", "{shown}");
    // This cluster has no metrics-server, and the list says so.
    let error = shown["usageError"].as_str().unwrap();
    assert!(error.contains("read Pod metrics"), "{error}");

    let (status, refused) = lifecycle.ask(
        "POST",
        &format!("/v1/workspaces/{id}/runtime/lease"),
        "no-token-of-this-cluster",
        json!({"holder":old.0}),
    );
    assert_eq!(status, 403, "{refused}");
    let new = runtime(&api, &namespace, &id, "new");
    let (status, refused) = claim(&new);
    assert_eq!(status, 403, "{refused}");
    kubectl(
        &api,
        &[
            "delete",
            "pod",
            "old",
            "-n",
            &namespace,
            "--force",
            "--grace-period=0",
        ],
    );

    // Away for less than the lifecycle's own Lease lasts.
    api.stop();
    let (status, unknown) = claim(&new);
    api.start_again();
    assert_eq!(status, 503, "{unknown}");
    assert_eq!(unknown["error"]["code"], "KUBERNETES_API_UNAVAILABLE");

    let (status, lease) = claim(&new);
    assert_eq!(status, 200, "{lease}");
    let (status, revoked) = claim(&old);
    assert_eq!(status, 403, "{revoked}");
}

/// Workspaces are kept from every machine of the cluster, so the lifecycle
/// follows which there are (ADM-161), also after the API server was away.
#[test]
fn a_machine_that_joins_is_closed_to_the_workspaces() {
    let (mut api, folder) = cluster();
    let lifecycle = Lifecycle::start(folder.path(), &api.kubeconfig());
    let (_, namespace) = workspace(&api, &lifecycle);
    let closed = |api: &ApiServer| {
        let policy = ["networkpolicy", "workspace-isolation", "-n", &namespace];
        read(api, &policy)["spec"]["egress"].to_string()
    };
    assert!(closed(&api).contains("203.0.113.1/32"), "{}", closed(&api));

    create_all(&api, &[machine("node-b", "203.0.113.2", "10.42.1.0/24")]);
    wait_for("the second machine to be closed", || {
        closed(&api).contains("203.0.113.2/32").then_some(())
    });

    api.stop();
    api.start_again();
    create_all(&api, &[machine("node-c", "203.0.113.3", "10.42.2.0/24")]);
    wait_for("the third machine to be closed", || {
        closed(&api).contains("203.0.113.3/32").then_some(())
    });
}

/// A connection can die without a word, and then its watch never ends. The
/// lifecycle notices by the time, says so, and looks again.
#[test]
fn a_machine_that_joins_is_closed_also_when_the_watch_has_gone_silent() {
    let (api, folder) = cluster();
    let proxy = ApiProxy::start(&api);
    let lifecycle = Lifecycle::start_with(
        folder.path(),
        &proxy.kubeconfig,
        &[("ADM_WATCH_SECONDS", "8")],
    );
    let (_, namespace) = workspace(&api, &lifecycle);
    let closed = |address: &str| {
        let policy = ["networkpolicy", "workspace-isolation", "-n", &namespace];
        let egress = read(&api, &policy)["spec"]["egress"].to_string();
        egress.contains(address).then_some(())
    };
    create_all(&api, &[machine("node-b", "203.0.113.2", "10.42.1.0/24")]);
    wait_for("the second machine to be closed", || {
        closed("203.0.113.2/32")
    });

    proxy.silence_watches();
    create_all(&api, &[machine("node-c", "203.0.113.3", "10.42.2.0/24")]);
    wait_for("the third machine to be closed", || {
        closed("203.0.113.3/32")
    });
    let log = lifecycle.log();
    assert!(log.contains("its connection is dead"), "{log}");
}

/// A create is refused while Longhorn's machines are full, and a list has what
/// Longhorn's volumes hold (TASK-87). Without Longhorn neither is asked.
#[test]
fn the_lifecycle_reads_disks_from_longhorn_only_with_longhorn() {
    let (api, folder) = cluster();
    let lifecycle = Lifecycle::start(folder.path(), &api.kubeconfig());
    let (_, namespace) = workspace(&api, &lifecycle);
    let list = || lifecycle.ask("GET", "/v1/workspaces", TOKEN, Value::Null).1;
    let shown = list();
    let status = &shown[0]["runtime_status"];
    assert_eq!(status["diskUnavailable"], "needs Longhorn", "{status}");

    create_all(
        &api,
        &["Node", "Volume"].map(|kind| custom_kind("longhorn.io", kind, "Namespaced")),
    );
    wait_for("Longhorn's kinds", || {
        let kinds = ["get", "nodes.longhorn.io,volumes.longhorn.io", "-A"];
        let known = api.kubectl().args(kinds).output().unwrap();
        known.status.success().then_some(())
    });
    kubectl(&api, &["create", "namespace", "longhorn-system"]);
    kubectl(&api, &["delete", "storageclass", "adm-scratch"]);
    let longhorn = |kind: &str, name: &str, status: Value| {
        json!({"apiVersion":"longhorn.io/v1beta2","kind":kind,
            "metadata":{"name":name,"namespace":"longhorn-system"},"status":status})
    };
    create_all(
        &api,
        &[
            json!({"apiVersion":"storage.k8s.io/v1","kind":"StorageClass",
                "metadata":{"name":"adm-scratch"},"provisioner":"driver.longhorn.io"}),
            longhorn(
                "Node",
                "node-a",
                json!({"diskStatus":{"d":{"storageMaximum":100_u64 << 30,"storageAvailable":1_u64 << 30}}}),
            ),
            longhorn(
                "Volume",
                "pvc-1",
                json!({"actualSize":3_u64 << 30,
                    "kubernetesStatus":{"namespace":namespace,"pvcName":"work"}}),
            ),
        ],
    );
    let shown = list();
    let status = &shown[0]["runtime_status"];
    assert_eq!(status["diskBytes"], 3_u64 << 30, "{status}");
    assert!(status["diskUnavailable"].is_null(), "{status}");

    let mut second = workspace_operation("second");
    second["operationId"] = "e2b7c1d4-5a60-4f38-9b1e-7d3a8c6f0215".into();
    let (status, created) = lifecycle.ask("POST", "/v1/operations", TOKEN, second);
    assert_eq!(status, 202, "{created}");
    wait_for("the second workspace to be refused", || {
        let refused = "no room for a new workspace: node-a is 99% used";
        lifecycle.log().contains(refused).then_some(())
    });
    let log = lifecycle.log();
    assert!(log.contains("Biggest workspaces: real 3.0Gi"), "{log}");
}

// --- adm-failover ----------------------------------------------------------------

/// An API server with what `adm setup` gives `adm-failover`: its account and
/// that account's rights, from the manifest.
fn failover_cluster() -> (ApiServer, tempfile::TempDir) {
    let (api, folder) = cluster();
    let manifest = include_str!("../deploy/lifecycle/control-plane.yaml");
    let rights: Vec<&str> = manifest
        .split("\n---\n")
        .filter(|document| {
            document.contains("\nkind: ClusterRole")
                && document.contains("\n  name: adm-failover\n")
        })
        .collect();
    assert_eq!(rights.len(), 2, "its ClusterRole and the binding");
    create(&api, &rights.join("\n---\n"));
    let mut config: Value = serde_json::from_slice(&fs::read(api.kubeconfig()).unwrap()).unwrap();
    config["users"][0]["user"]["as"] = "system:serviceaccount:adm-system:adm-failover".into();
    fs::write(folder.path().join("failover"), config.to_string()).unwrap();
    (api, folder)
}

fn create(api: &ApiServer, objects: &str) {
    let mut child = api
        .kubectl()
        .args(["create", "-f", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input.write_all(objects.as_bytes()).unwrap();
    drop(input);
    let output = child.wait_with_output().unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{error}");
}

fn create_all(api: &ApiServer, items: &[Value]) {
    let list = json!({"apiVersion":"v1","kind":"List","items":items});
    create(api, &list.to_string());
}

fn read(api: &ApiServer, what: &[&str]) -> Value {
    let output = api
        .kubectl()
        .arg("get")
        .args(what)
        .args(["-o", "json"])
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

/// As `namespace/name`, sorted.
fn names(api: &ApiServer, what: &[&str]) -> Vec<String> {
    read(api, what)["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let metadata = &item["metadata"];
            let name = metadata["name"].as_str().unwrap();
            match metadata["namespace"].as_str() {
                Some(namespace) => format!("{namespace}/{name}"),
                None => name.to_owned(),
            }
        })
        .collect()
}

fn start_sweep(kubeconfig: &Path) -> Child {
    ends_with_test(&mut adm_command())
        .arg("--kubeconfig")
        .arg(kubeconfig)
        // It must not need one.
        .args(["--kubectl", "/nonexistent/kubectl"])
        .args(["--lifecycle-namespace", "adm-system"])
        .args(["failover-serve", "--once"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

/// Its log.
#[track_caller]
fn swept(sweep: Child) -> String {
    let Output { status, stderr, .. } = sweep.wait_with_output().unwrap();
    let log = String::from_utf8(stderr).unwrap();
    assert!(status.success(), "{log}");
    log
}

/// A node in that Ready status for so many seconds.
fn node(name: &str, ready: &str, seconds: u64) -> Value {
    let since =
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap() - Duration::from_secs(seconds);
    let since = std::process::Command::new("date")
        .args(["-u", "+%Y-%m-%dT%H:%M:%SZ", "-d"])
        .arg(format!("@{}", since.as_secs()))
        .output()
        .unwrap();
    let since = String::from_utf8(since.stdout).unwrap();
    json!({"apiVersion":"v1","kind":"Node","metadata":{"name":name},"status":{"conditions":[
        {"type":"Ready","status":ready,"lastTransitionTime":since.trim()}]}})
}

/// A namespace, with the account Pods in it run as.
fn namespace(name: &str, labels: Value) -> [Value; 2] {
    [
        json!({"apiVersion":"v1","kind":"Namespace","metadata":{"name":name,"labels":labels}}),
        service_account(name),
    ]
}

fn service_account(namespace: &str) -> Value {
    json!({"apiVersion":"v1","kind":"ServiceAccount","metadata":{"name":"default","namespace":namespace}})
}

fn pod(namespace: &str, name: &str, node: &str, labels: Value) -> Value {
    json!({"apiVersion":"v1","kind":"Pod","metadata":{"name":name,"namespace":namespace,"labels":labels},
        "spec":{"nodeName":node,"containers":[{"name":"main","image":"registry.test/image"}]}})
}

fn volume(name: &str, namespace: &str) -> Value {
    json!({"apiVersion":"v1","kind":"PersistentVolume","metadata":{"name":name},"spec":{
        "capacity":{"storage":"1Gi"},"accessModes":["ReadWriteOnce"],"hostPath":{"path":"/nonexistent"},
        "claimRef":{"namespace":namespace,"name":"work"}}})
}

fn attachment(name: &str, volume: &str, node: &str) -> Value {
    json!({"apiVersion":"storage.k8s.io/v1","kind":"VolumeAttachment","metadata":{"name":name},
        "spec":{"attacher":"driver.longhorn.io","nodeName":node,"source":{"persistentVolumeName":volume}}})
}

fn workspace_labels(id: &str) -> Value {
    json!({"app.kubernetes.io/managed-by":"adm","adm.dev/workspace-id":id})
}

fn engine_labels(id: &str) -> Value {
    json!({"app.kubernetes.io/managed-by":"adm","adm.dev/docker-engine-of":id})
}

/// TASK-91 scope 2: the stateless `adm-failover` sweep moves ADM workspace
/// Pods and the lifecycle Pod off a node NotReady for over 180 s and releases
/// only their VolumeAttachments there, so their RWO volumes attach elsewhere.
/// Two replicas sweep without a lock, so two concurrent sweeps must converge.
/// The cluster has no Kueue.
#[test]
fn failover_moves_adm_pods_and_the_lifecycle_off_a_dead_node_and_releases_only_their_volumes() {
    let (api, folder) = failover_cluster();
    let mut objects = vec![
        // Down for four minutes: past the three-minute move threshold.
        node("dead-node", "Unknown", 240),
        // Down for one minute: not moved yet.
        node("flapping-node", "Unknown", 60),
        node("healthy-node", "True", 86_400),
        service_account("adm-system"),
    ];
    // Stopped (ADM-68) has no Pods, so nothing to move, but the dead node may
    // still hold its volume, which its next start needs.
    for id in ["dead", "flapping", "healthy", "stopped"] {
        let labels = workspace_labels(&format!("ws-{id}"));
        objects.extend(namespace(&format!("adm-ws-{id}"), labels));
    }
    objects.extend(namespace("other-app", json!({})));
    objects.extend([
        pod(
            "adm-system",
            "adm-lifecycle-1",
            "dead-node",
            json!({"app.kubernetes.io/name":"adm-lifecycle"}),
        ),
        pod(
            "adm-system",
            "adm-failover-1",
            "dead-node",
            json!({"app.kubernetes.io/name":"adm-failover"}),
        ),
        pod(
            "adm-ws-dead",
            "workspace-1",
            "dead-node",
            workspace_labels("ws-dead"),
        ),
        pod(
            "adm-ws-dead",
            "docker-1",
            "dead-node",
            engine_labels("ws-dead"),
        ),
        pod(
            "adm-ws-healthy",
            "docker-3",
            "healthy-node",
            engine_labels("ws-healthy"),
        ),
        pod(
            "adm-ws-flapping",
            "workspace-2",
            "flapping-node",
            workspace_labels("ws-flapping"),
        ),
        pod(
            "adm-ws-healthy",
            "workspace-3",
            "healthy-node",
            workspace_labels("ws-healthy"),
        ),
        pod(
            "other-app",
            "database-0",
            "dead-node",
            json!({"app":"database"}),
        ),
        volume("pv-lifecycle", "adm-system"),
        volume("pv-dead", "adm-ws-dead"),
        volume("pv-flapping", "adm-ws-flapping"),
        volume("pv-healthy", "adm-ws-healthy"),
        volume("pv-stopped", "adm-ws-stopped"),
        volume("pv-database", "other-app"),
        attachment("csi-lifecycle", "pv-lifecycle", "dead-node"),
        attachment("csi-dead", "pv-dead", "dead-node"),
        attachment("csi-flapping", "pv-flapping", "flapping-node"),
        attachment("csi-healthy", "pv-healthy", "healthy-node"),
        attachment("csi-stopped", "pv-stopped", "dead-node"),
        attachment("csi-database", "pv-database", "dead-node"),
    ]);
    create_all(&api, &objects);

    let kubeconfig = folder.path().join("failover");
    let sweeps = [start_sweep(&kubeconfig), start_sweep(&kubeconfig)];
    let logs = sweeps.map(swept).concat();
    let pods = || names(&api, &["pods", "--all-namespaces"]);
    let attachments = || names(&api, &["volumeattachments"]);
    let left = (pods(), attachments());
    assert_eq!(
        left.0,
        [
            "adm-system/adm-failover-1",
            "adm-ws-flapping/workspace-2",
            "adm-ws-healthy/docker-3",
            "adm-ws-healthy/workspace-3",
            "other-app/database-0",
        ],
        "{logs}"
    );
    assert_eq!(
        left.1,
        ["csi-database", "csi-flapping", "csi-healthy"],
        "{logs}"
    );
    assert!(!logs.contains("failed"), "{logs}");
    assert!(!logs.contains("agent slots"), "{logs}");
    // Every action names the workspace (or adm-lifecycle), node, PV and how
    // long the node has been NotReady.
    for action in [
        "adm failover: node dead-node NotReady for 24",
        "force deleting Pod adm-ws-dead/workspace-1 of workspace ws-dead",
        "force deleting Pod adm-ws-dead/docker-1 of docker engine of workspace ws-dead",
        "force deleting Pod adm-system/adm-lifecycle-1 of adm-lifecycle",
        "deleting VolumeAttachment csi-dead of PV pv-dead (workspace ws-dead)",
        "deleting VolumeAttachment csi-lifecycle of PV pv-lifecycle (adm-lifecycle)",
    ] {
        assert!(logs.contains(action), "no {action:?} in {logs}");
    }
    // One more changes nothing.
    let again = swept(start_sweep(&kubeconfig));
    assert!(!again.contains("deleting"), "{again}");
    assert_eq!((pods(), attachments()), left);
}

/// ADM-295: a workspace whose files are on the dead node's own disk keeps its
/// Pods, unless it was stopped or destroyed, which waits for them to go.
#[test]
fn failover_leaves_a_workspace_alone_whose_files_are_on_the_dead_node() {
    let (api, folder) = failover_cluster();
    let mut dead = node("dead-node", "Unknown", 240);
    dead["metadata"]["labels"] = json!({"kubernetes.io/hostname":"dead-node"});
    let mut objects = vec![dead, node("healthy-node", "True", 86_400)];
    for (id, replicas) in [
        ("waits", Some(1)),
        ("stopped", Some(0)),
        ("destroyed", None),
        ("being-destroyed", Some(1)),
    ] {
        let name = format!("adm-ws-{id}");
        let labels = workspace_labels(&format!("ws-{id}"));
        objects.extend(namespace(&name, labels.clone()));
        let mut volume = volume(&format!("pv-{id}"), &name);
        volume["spec"]["nodeAffinity"] = json!({"required":{"nodeSelectorTerms":[{"matchExpressions":[
            {"key":"kubernetes.io/hostname","operator":"In","values":["dead-node"]}]}]}});
        objects.extend([
            volume,
            attachment(&format!("csi-{id}"), &format!("pv-{id}"), "dead-node"),
            pod(&name, "workspace-1", "dead-node", labels.clone()),
            pod(
                &name,
                "docker-1",
                "dead-node",
                engine_labels(&format!("ws-{id}")),
            ),
        ]);
        if let Some(replicas) = replicas {
            objects.push(json!({"apiVersion":"apps/v1","kind":"Deployment",
                "metadata":{"name":"workspace","namespace":name},
                "spec":{"replicas":replicas,"selector":{"matchLabels":labels},"template":{
                    "metadata":{"labels":labels},
                    "spec":{"containers":[{"name":"main","image":"registry.test/image"}]}}}}));
        }
    }
    create_all(&api, &objects);
    // Kubernetes deletes the Pods of such a namespace first, and keeps its
    // Deployment as it is until they are gone. An evicted Pod is being deleted
    // too, and stays.
    let delete = ["delete", "--wait=false"];
    kubectl(
        &api,
        &[&delete[..], &["namespace", "adm-ws-being-destroyed"]].concat(),
    );
    for namespace in ["adm-ws-being-destroyed", "adm-ws-waits"] {
        kubectl(
            &api,
            &[&delete[..], &["pods", "--all", "-n", namespace]].concat(),
        );
    }
    assert_eq!(names(&api, &["pods", "--all-namespaces"]).len(), 8);
    let log = swept(start_sweep(&folder.path().join("failover")));
    assert_eq!(
        names(&api, &["pods", "--all-namespaces"]),
        ["adm-ws-waits/docker-1", "adm-ws-waits/workspace-1"],
        "{log}"
    );
    assert_eq!(names(&api, &["volumeattachments"]), ["csi-waits"], "{log}");
    assert!(!log.contains("failed"), "{log}");
}

/// A replica is cut off just as it deletes something. By the time its request
/// arrives, the same name is something else, which has to stay.
#[test]
fn a_late_delete_of_failover_leaves_what_has_taken_the_name_since() {
    let (api, _folder) = cluster();
    let mut objects = vec![
        node("dead-node", "Unknown", 240),
        node("healthy-node", "True", 86_400),
        volume("pv-1", "adm-ws-1"),
    ];
    objects.extend(namespace("adm-ws-1", workspace_labels("ws-1")));
    create_all(&api, &objects);
    let on = |node: &str| {
        [
            (
                vec!["pod", "workspace-0", "-n", "adm-ws-1"],
                pod("adm-ws-1", "workspace-0", node, workspace_labels("ws-1")),
            ),
            (
                vec!["volumeattachment", "csi-1"],
                attachment("csi-1", "pv-1", node),
            ),
        ]
    };
    for ((name, old), (_, new)) in on("dead-node").into_iter().zip(on("healthy-node")) {
        create_all(&api, &[old]);
        let proxy = ApiProxy::start(&api);
        proxy.set(Fault::HoldAll);
        let sweep = start_sweep(&proxy.kubeconfig);
        wait_for("the delete", || (proxy.held() == 1).then_some(()));
        kubectl(
            &api,
            &[&["delete", "--force", "--grace-period=0"], &name[..]].concat(),
        );
        create_all(&api, &[new]);
        let replacement = read(&api, &name);
        assert_eq!(proxy.deliver(), [409]);
        let log = swept(sweep);
        assert!(!log.contains("failed"), "{log}");
        assert_eq!(
            read(&api, &name)["metadata"]["uid"],
            replacement["metadata"]["uid"]
        );
    }
}

/// Kueue's kinds, as far as ADM uses them.
fn kueue_kinds() -> [Value; 2] {
    [("Cohort", "Cluster"), ("Workload", "Namespaced")]
        .map(|(kind, scope)| custom_kind("kueue.x-k8s.io", kind, scope))
}

fn custom_kind(group: &str, kind: &str, scope: &str) -> Value {
    let singular = kind.to_lowercase();
    json!({"apiVersion":"apiextensions.k8s.io/v1","kind":"CustomResourceDefinition",
        "metadata":{"name":format!("{singular}s.{group}"),
            "annotations":{"api-approved.kubernetes.io":"unapproved, for a test"}},
        "spec":{"group":group,"scope":scope,
            "names":{"kind":kind,"plural":format!("{singular}s"),"singular":singular},
            "versions":[{"name":"v1beta2","served":true,"storage":true,"schema":{"openAPIV3Schema":
                {"type":"object","x-kubernetes-preserve-unknown-fields":true}}}]}})
}

/// ADM-250 on real objects: the slots follow the live nodes, the dead node's
/// agent that holds one is scaled to 0 and marked before its Pod goes, and a
/// replica that was cut off can't put back the number it worked out before.
#[test]
fn failover_lowers_the_slots_and_holds_a_dead_nodes_agent_on_a_real_api_server() {
    let (api, folder) = failover_cluster();
    create_all(&api, &kueue_kinds());
    for kind in ["cohorts", "workloads"] {
        let definition = format!("crd/{kind}.kueue.x-k8s.io");
        kubectl(
            &api,
            &[
                "wait",
                "--for=condition=Established",
                &definition,
                "--timeout=30s",
            ],
        );
    }
    let labels = workspace_labels("ws-1");
    let mut objects = vec![
        json!({"apiVersion":"kueue.x-k8s.io/v1beta2","kind":"Cohort","metadata":{"name":"adm-coding-agents",
            "annotations":{"adm.dev/slots-per-node":"3","adm.dev/slot-resource":"claude-slots"}},"spec":{}}),
        node("node-a", "True", 86_400),
        node("node-b", "True", 86_400),
        node("node-c", "Unknown", 240),
    ];
    objects.extend(namespace("adm-ws-1", labels.clone()));
    objects.extend([
        json!({"apiVersion":"kueue.x-k8s.io/v1beta2","kind":"Workload",
            "metadata":{"name":"agent","namespace":"adm-ws-1","labels":labels},
            "status":{"conditions":[{"type":"Admitted","status":"True"}]}}),
        json!({"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"workspace","namespace":"adm-ws-1","labels":labels},
            "spec":{"replicas":1,"selector":{"matchLabels":labels},"template":{"metadata":{"labels":labels},
                "spec":{"containers":[{"name":"dev","image":"registry.test/image"}]}}}}),
        pod("adm-ws-1", "workspace-1", "node-c", labels.clone()),
    ]);
    create_all(&api, &objects);
    let cohort = || read(&api, &["cohorts.kueue.x-k8s.io", "adm-coding-agents"]);
    let slots = |cohort: &Value| {
        cohort["spec"]["resourceGroups"][0]["flavors"][0]["resources"][0]["nominalQuota"].clone()
    };

    // Cut off with 6 slots worked out; meanwhile somebody else writes.
    let proxy = ApiProxy::start(&api);
    proxy.set(Fault::HoldAll);
    let stale = start_sweep(&proxy.kubeconfig);
    wait_for("the write of the slots", || {
        (proxy.held() == 1).then_some(())
    });
    kubectl(
        &api,
        &[
            "annotate",
            "cohorts.kueue.x-k8s.io",
            "adm-coding-agents",
            "test=1",
        ],
    );
    assert_eq!(proxy.deliver(), [409]);
    let log = swept(stale);
    assert!(log.contains("agent slots not updated"), "{log}");
    assert_eq!(slots(&cohort()), Value::Null);
    let deployment = || read(&api, &["deployment", "workspace", "-n", "adm-ws-1"]);
    assert_eq!(deployment()["spec"]["replicas"], 1, "{log}");
    assert_eq!(names(&api, &["pods", "-n", "adm-ws-1"]).len(), 1, "{log}");

    let kubeconfig = folder.path().join("failover");
    let log = swept(start_sweep(&kubeconfig));
    assert!(
        log.contains("6 agent slots, 3 for each of 2 live nodes"),
        "{log}"
    );
    assert_eq!(slots(&cohort()), "6");
    let held = deployment();
    assert_eq!(held["spec"]["replicas"], 0, "{log}");
    assert_eq!(held["metadata"]["labels"]["adm.dev/node-lost"], "true");
    assert_eq!(
        held["metadata"]["annotations"]["adm.dev/lost-node"],
        "node-c"
    );
    assert_eq!(names(&api, &["pods", "-n", "adm-ws-1"]), [] as [&str; 0]);

    // Nothing changed since: nothing is written.
    let before = cohort();
    swept(start_sweep(&kubeconfig));
    assert_eq!(cohort(), before);
}

/// The API server hangs: the sweep gives up, instead of standing still for as
/// long as the connection lasts.
#[test]
fn a_sweep_ends_when_the_api_server_answers_nothing() {
    let (api, folder) = failover_cluster();
    api.hang();
    let started = Instant::now();
    let mut sweep = start_sweep(&folder.path().join("failover"));
    let status = wait_for("the sweep to give up", || sweep.try_wait().unwrap());
    assert!(!status.success());
    assert!(started.elapsed() >= Duration::from_secs(10));
    api.resume();
    swept(start_sweep(&folder.path().join("failover")));
}
