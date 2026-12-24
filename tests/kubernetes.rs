//! ADM against a real Kubernetes API server (ADM-168). A path that has moved
//! from kubectl to kube-rs is tested here, not with a fake kubectl.
//! Linux only: Kubernetes publishes no API server for macOS.
#![cfg(target_os = "linux")]

mod support;

use serde_json::Value;
use std::{
    fs,
    path::Path,
    process::{Child, Stdio},
    thread,
    time::{Duration, Instant},
};
use support::{
    adm_command,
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
struct Lifecycle(Child);

impl Lifecycle {
    /// Its stderr is added to `lifecycle.log` in `folder`.
    fn start(folder: &Path, api: &ApiServer) -> Self {
        fs::write(folder.join("token"), "synthetic-lifecycle-token").unwrap();
        let log = fs::File::options()
            .create(true)
            .append(true)
            .open(folder.join("lifecycle.log"))
            .unwrap();
        Self(
            ends_with_test(&mut adm_command())
                .arg("--state-dir")
                .arg(folder.join("state"))
                .arg("--kubeconfig")
                .arg(api.kubeconfig())
                .arg("--lifecycle-token-file")
                .arg(folder.join("token"))
                .args(["lifecycle-serve", "--host", "127.0.0.1", "--port", "0"])
                // provider-auth isn't running.
                .env("ADM_PROVIDER_AUTH_URL", "http://127.0.0.1:9")
                .stdout(Stdio::null())
                .stderr(log)
                .spawn()
                .unwrap(),
        )
    }
}

impl Drop for Lifecycle {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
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

/// ADM-243, with what a real API server makes of the Lease: it checks the
/// object and its resourceVersion on every write.
#[test]
fn a_lifecycle_takes_renews_and_hands_over_its_lease_on_a_real_api_server() {
    let api = ApiServer::start();
    let folder = tempfile::tempdir().unwrap();
    let namespace = api
        .kubectl()
        .args(["create", "namespace", "adm-system"])
        .output()
        .unwrap();
    assert!(namespace.status.success(), "{namespace:?}");
    let log = || fs::read_to_string(folder.path().join("lifecycle.log")).unwrap();

    let mut first = Lifecycle::start(folder.path(), &api);
    let taken = wait_for("the first lifecycle's Lease", || lease(&api));
    assert_eq!(fencing_token(&taken), "1");
    assert_ne!(taken["spec"]["holderIdentity"], "");
    let renewed = wait_for("a renewal", || {
        lease(&api).filter(|now| {
            now["metadata"]["resourceVersion"] != taken["metadata"]["resourceVersion"]
        })
    });
    assert_eq!(
        renewed["spec"]["holderIdentity"],
        taken["spec"]["holderIdentity"]
    );
    assert_eq!(fencing_token(&renewed), "1");

    unsafe { libc::kill(first.0.id() as i32, libc::SIGTERM) };
    let status = wait_for("the first lifecycle's end", || first.0.try_wait().unwrap());
    assert_eq!(status.code(), Some(0), "{}", log());
    // The API server leaves an empty holder out or keeps it.
    let free = lease(&api).unwrap();
    assert_eq!(
        free["spec"]["holderIdentity"].as_str().unwrap_or(""),
        "",
        "{free}"
    );

    // Started once: with the Lease still held it would exit.
    let _second = Lifecycle::start(folder.path(), &api);
    let next = wait_for("the second lifecycle's Lease", || {
        lease(&api).filter(|now| fencing_token(now) == "2")
    });
    assert_ne!(
        next["spec"]["holderIdentity"],
        taken["spec"]["holderIdentity"]
    );
    assert_ne!(next["spec"]["holderIdentity"], "");
}
