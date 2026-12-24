//! An installation has one owner, `adm` or Helm (ADM-310). What `adm` applies
//! over a Helm installation makes the next `helm upgrade` fail, so every
//! command that changes the control plane from a person's computer asks
//! `owned_by_helm` before anything else (ADM-312).

use crate::{Cli, workspaces::kubectl};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

/// Set by the chart on the Deployment adm-lifecycle. Helm's own annotations
/// aren't there when Argo CD applies the chart.
const INSTALLED_BY: &str = "adm.dev/installed-by";

pub struct HelmInstall {
    /// The release the cluster runs.
    pub release: String,
}

/// The installation if Helm owns it; None if `adm` does or there is none yet.
/// Whatever leaves that open is an error, never a no.
pub fn owned_by_helm(cli: &Cli) -> Result<Option<HelmInstall>> {
    read(cli).context("can't tell whether Helm installed ADM in this cluster")
}

fn read(cli: &Cli) -> Result<Option<HelmInstall>> {
    let installed = kubectl(
        cli,
        &[
            "get",
            "deployment",
            "adm-lifecycle",
            "-n",
            &cli.lifecycle_namespace,
            "--ignore-not-found",
            "-o",
            "json",
        ],
        None,
    )?;
    if installed.trim_ascii().is_empty() {
        return Ok(None);
    }
    let lifecycle: Value =
        serde_json::from_slice(&installed).context("decode the adm-lifecycle Deployment")?;
    match &lifecycle["metadata"]["annotations"][INSTALLED_BY] {
        Value::Null => return Ok(None),
        owner if owner == "helm" => {}
        owner => bail!(
            "the annotation {INSTALLED_BY} of the Deployment adm-lifecycle is {owner}, which this release of adm doesn't know"
        ),
    }
    let release = lifecycle["spec"]["template"]["spec"]["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|container| container["name"] == "lifecycle")
        .flat_map(|container| container["env"].as_array().into_iter().flatten())
        .find(|variable| variable["name"] == "ADM_RELEASE")
        .and_then(|variable| variable["value"].as_str())
        .context("Helm installed ADM, but its Deployment adm-lifecycle names no ADM_RELEASE")?
        .to_owned();
    Ok(Some(HelmInstall { release }))
}

/// Ends a command that would change the control plane; `instead` says what to do.
pub fn refuse_if_helm_owns(cli: &Cli, instead: &str) -> Result<()> {
    if let Some(HelmInstall { release }) =
        owned_by_helm(cli).context("Nothing was changed in the cluster")?
    {
        bail!(
            "Helm installed ADM {release} in this cluster, so its control plane is changed only with Helm. Nothing was changed. {instead}"
        );
    }
    Ok(())
}

/// All that `adm update` does when Helm owns the installation: installs the
/// client of the release that the cluster runs.
pub fn update_only_the_client(
    cli: &Cli,
    HelmInstall { release }: &HelmInstall,
    version: Option<&str>,
    base_url: Option<&str>,
) -> Result<()> {
    ensure!(
        version.is_none_or(|version| version == release),
        "Helm installed ADM {release} in this cluster, and this client has to be on the same release. Nothing was changed. Run adm update without --version"
    );
    eprintln!("adm: update: Helm installed ADM {release} in this cluster; installing its client");
    let way_back = || {
        format!(
            "The cluster was not changed. To install the client that matches it: curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh | sh -s -- --version {release} --no-setup"
        )
    };
    let (command, installed) =
        crate::update::install_client(Some(release), base_url).with_context(way_back)?;
    ensure!(
        installed == *release,
        "this client is ADM {installed} now, but the cluster runs {release}. {}",
        way_back()
    );
    let mut client = cli.clone_for_lifecycle();
    client.project_dir = crate::update::installed_release_dir(&command)?;
    crate::update::advance_saved_release_images(&client)?;
    println!(
        "This client is on ADM {release}, the release the cluster runs. The cluster was not changed: Helm installed ADM there, so upgrade it with Helm, then run adm update on each client."
    );
    Ok(())
}

/// For `adm doctor`.
pub fn report(cli: &Cli) -> Value {
    match owned_by_helm(cli) {
        Ok(Some(HelmInstall { release })) => json!({"owner":true,"release":release}),
        Ok(None) => json!({"owner":false}),
        Err(error) => json!({"status":"unavailable","error":format!("{error:#}")}),
    }
}

/// Nothing for an installation of `adm`'s own.
pub fn print(report: &Value) {
    if let Some(release) = report["release"].as_str() {
        println!(
            "Helm:\n  Helm installed ADM {release}: change and upgrade it with Helm, not with adm setup"
        );
    } else if let Some(error) = report["error"].as_str() {
        println!("Helm:\n  unavailable: {error}");
    }
}
