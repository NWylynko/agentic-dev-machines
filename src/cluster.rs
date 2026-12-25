//! ADM's connection to Kubernetes in the control plane, through kube-rs
//! (ADM-168). A command on a person's machine uses kubectl, which brings
//! their login plugins.

use crate::Cli;
use anyhow::{Context, Result, bail};
use kube::{
    Client, Config,
    config::{KubeConfigOptions, Kubeconfig},
    core::{ApiResource, GroupVersionKind},
};
use std::{future::Future, time::Duration};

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

/// Kueue's objects, which have no Rust types.
pub fn kueue(kind: &str) -> ApiResource {
    ApiResource::from_gvk(&GroupVersionKind::gvk("kueue.x-k8s.io", "v1beta2", kind))
}
