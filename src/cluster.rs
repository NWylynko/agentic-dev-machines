//! ADM's connection to Kubernetes in the control plane, through kube-rs
//! (ADM-168). A command on a person's machine uses kubectl, which brings
//! their login plugins.

use crate::Cli;
use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use k8s_openapi::api::core::v1::Pod;
use kube::{
    Api, Client, Config,
    api::{ListParams, WatchEvent, WatchParams},
    config::{KubeConfigOptions, Kubeconfig},
    core::{ApiResource, GroupVersionKind},
};
use serde::de::DeserializeOwned;
use std::{fmt, future::Future, sync::Mutex, thread, time::Duration};
use tokio::{
    runtime::Handle,
    time::{Instant, timeout_at},
};

/// One thread's own, so what runs on it shares nothing with the rest.
pub fn runtime() -> Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("start the Kubernetes client")
}

pub async fn client(cli: &Cli) -> Result<Client> {
    let mut merged = Kubeconfig::default();
    for path in cli.kubeconfig_reference()?.split(':') {
        let file =
            Kubeconfig::read_from(path).with_context(|| format!("read kubeconfig {path}"))?;
        merged = merged.merge(file)?;
    }
    let mut config = Config::from_custom_kubeconfig(merged, &KubeConfigOptions::default())
        .await
        .context("read the Kubernetes connection")?;
    // From HTTPS_PROXY, which isn't for the API server next door.
    config.proxy_url = None;
    // Each caller knows how long it can wait and what may be sent twice.
    config.default_retry = false;
    Client::try_from(config).context("connect to Kubernetes")
}

/// A request that failed or wasn't answered in time. A write may have been
/// applied all the same.
pub async fn answered<T>(
    limit: Duration,
    request: impl Future<Output = kube::Result<T>>,
) -> Result<T> {
    match tokio::time::timeout(limit, request).await {
        Ok(answer) => Ok(answer?),
        Err(_) => bail!("the Kubernetes API didn't answer within {limit:?}"),
    }
}

/// How long a request from a workspace waits for Kubernetes.
pub const READ_LIMIT: Duration = Duration::from_secs(10);
/// How long `adm list` waits for one read of the cluster.
pub const LIST_READ_LIMIT: Duration = Duration::from_secs(5);

/// The lifecycle could not ask Kubernetes. Runners treat the 503 it becomes as
/// lifecycle unavailability and wait, rather than as a fence rejection.
#[derive(Debug)]
pub struct KubernetesApiUnavailable(String);

impl fmt::Display for KubernetesApiUnavailable {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for KubernetesApiUnavailable {}

/// The connection all of the lifecycle's blocking threads share, and the
/// runtime that drives it, on a thread of its own.
fn shared(cli: &Cli) -> Result<(Handle, Client)> {
    static SHARED: Mutex<Option<(Handle, Client)>> = Mutex::new(None);
    let mut shared = SHARED.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(shared) = &*shared {
        return Ok(shared.clone());
    }
    let runtime = runtime()?;
    let connected = (runtime.handle().clone(), runtime.block_on(client(cli))?);
    thread::spawn(move || runtime.block_on(std::future::pending::<()>()));
    *shared = Some(connected.clone());
    Ok(connected)
}

/// Asks Kubernetes from a blocking thread of the lifecycle, within `limit`.
/// Like every kubectl it runs, only while it holds its Lease.
pub fn ask<T>(
    cli: &Cli,
    limit: Duration,
    what: &str,
    request: impl AsyncFnOnce(Client) -> kube::Result<T>,
) -> Result<T> {
    cli.check_lifecycle_fence()?;
    let answer = shared(cli)
        .and_then(|(runtime, client)| runtime.block_on(answered(limit, request(client))))
        .map_err(|error| KubernetesApiUnavailable(format!("{what}: {error:#}")))?;
    cli.check_lifecycle_fence()?;
    Ok(answer)
}

/// The Pods with these labels: in `namespace`, or in all of them.
pub fn pods(cli: &Cli, limit: Duration, namespace: Option<&str>, labels: &str) -> Result<Vec<Pod>> {
    let list = ask(cli, limit, "list workspace Pods", async |client| {
        let pods: Api<Pod> = match namespace {
            Some(namespace) => Api::namespaced(client, namespace),
            None => Api::all(client),
        };
        pods.list(&ListParams::default().labels(labels)).await
    })?;
    Ok(list.items)
}

/// How long the API server keeps a watch open. A test sets a shorter time.
pub fn watch_length() -> Duration {
    let seconds = std::env::var("ADM_WATCH_SECONDS")
        .ok()
        .and_then(|seconds| seconds.parse().ok())
        .unwrap_or(240);
    Duration::from_secs(seconds)
}

/// Calls `changed` once it knows what there is, and then for each change, until
/// the API server ends the watch after `watch_length`. An error when it didn't:
/// a connection can die without a word, and then nothing says so but the time.
pub fn follow<K>(
    cli: &Cli,
    objects: impl Fn(Client) -> Api<K>,
    labels: &str,
    mut changed: impl FnMut() -> Result<()>,
) -> Result<()>
where
    K: Clone + fmt::Debug + DeserializeOwned,
{
    let there = ListParams::default().labels(labels);
    let there = ask(cli, READ_LIMIT, "list them", async |client| {
        objects(client).list_metadata(&there).await
    })?;
    changed()?;
    let version = there.metadata.resource_version.unwrap_or_default();
    let length = watch_length();
    let watch = WatchParams::default()
        .labels(labels)
        .timeout(length.as_secs() as u32);
    let deadline = Instant::now() + length + READ_LIMIT;
    let events = ask(cli, READ_LIMIT, "watch them", async |client| {
        objects(client).watch_metadata(&watch, &version).await
    })?;
    let mut events = std::pin::pin!(events);
    let (runtime, _) = shared(cli)?;
    loop {
        let event = runtime
            .block_on(async { timeout_at(deadline, events.next()).await })
            .context("the watch did not end in time, so its connection is dead")?;
        match event.transpose()? {
            None => return Ok(()),
            Some(WatchEvent::Bookmark(_)) => {}
            Some(WatchEvent::Error(error)) => bail!("{}", error.message),
            Some(_) => changed()?,
        }
    }
}

/// Kueue's objects, which have no Rust types.
pub fn kueue(kind: &str) -> ApiResource {
    ApiResource::from_gvk(&GroupVersionKind::gvk("kueue.x-k8s.io", "v1beta2", kind))
}
