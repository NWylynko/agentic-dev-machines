//! ADM against a real Kubernetes API server (ADM-168). A path that has moved
//! from kubectl to kube-rs is tested here, not with a fake kubectl.
//! Linux only: Kubernetes publishes no API server for macOS.
#![cfg(target_os = "linux")]

mod support;

use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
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

/// `adm lifecycle-serve`, killed when the test ends.
struct Lifecycle {
    child: Child,
    log: PathBuf,
}

impl Lifecycle {
    /// Its state is in `folder`, so the next one there has the same database.
    fn start(folder: &Path, kubeconfig: &Path) -> Self {
        fs::write(folder.join("token"), "synthetic-lifecycle-token").unwrap();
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
            // provider-auth isn't running.
            .env("ADM_PROVIDER_AUTH_URL", "http://127.0.0.1:9")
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
        let address = wait_for("the lifecycle to listen", || {
            let log = self.log();
            let (_, rest) = log.split_once("adm lifecycle ready on ")?;
            rest.split_once('\n').map(|(address, _)| address.to_owned())
        });
        reqwest::blocking::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{address}/health"))
            .send()
            .unwrap()
            .status()
            .as_u16()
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
