use crate::{
    Cli,
    dev_images::{PinnedUpdate, pinned_update},
    helm_install,
    image_builds::{ImageBuild, latest_build, split_image},
    lifecycle, setup, setup_connection, setup_control_plane,
    update_check::{UpdateCheck, check_update},
    workspaces,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::Write,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const MANAGED_INSTALLER: &str = include_str!("../install.sh");
const MAINTENANCE_SECONDS: u64 = 300;
/// How long `adm update` waits for the replaced lifecycle's API after rollout.
const UPDATED_LIFECYCLE_WAIT: Duration = Duration::from_secs(60);
const UPDATED_LIFECYCLE_RETRY: Duration = Duration::from_secs(1);
/// What the controller rollout may still need of the maintenance window once
/// every runtime acknowledged it (`rollout status --timeout=180s`): completing
/// a window that expired meanwhile is refused.
const ROLLOUT_SECONDS: u64 = 180;

struct WorkspaceImages {
    code: String,
    bot: String,
    workspace: String,
    repositories: String,
}

impl WorkspaceImages {
    /// The release's stock image for this workspace's role.
    fn role(&self, workspace: &workspaces::Workspace) -> &str {
        if workspace.role == "bot" {
            &self.bot
        } else {
            &self.code
        }
    }
}

pub fn run(
    cli: &Cli,
    version: Option<&str>,
    base_url: Option<&str>,
    workspaces: &[String],
    operation_id: Option<&str>,
) -> Result<()> {
    refuse_workspace_selection(workspaces, operation_id)?;
    if let Some(helm) = helm_install::owned_by_helm(cli).context("Nothing was changed")? {
        return helm_install::update_only_the_client(cli, &helm, version, base_url);
    }
    crate::controller_rollout::start_if_stopped(cli)?;
    // Before the installer, so a blocked update leaves the client matching
    // the cluster and `adm destroy` still works.
    let blocking = {
        let mut connected = cli.clone_for_lifecycle();
        let _connection = if cli.lifecycle_forward {
            let connection = setup_connection::connect(cli)
                .context("connect to lifecycle service to check workspaces before updating")?;
            connected.lifecycle_url = connection.url.clone();
            Some(connection)
        } else {
            None
        };
        workspaces_blocking_update(&connected)?
    };
    ensure!(
        blocking.is_empty(),
        "{}\nNothing was changed.",
        blocked_update_message(&blocking)
    );
    let old_client = env!("CARGO_PKG_VERSION");
    let (managed_command, target_version) = install_client(version, base_url)?;
    let mut command = Command::new(&managed_command);
    command.env_remove("ADM_PROJECT_DIR");
    if let Some(path) = &cli.state_dir {
        command.args(["--state-dir", &path.to_string_lossy()]);
    }
    command.args(["--kubectl", &cli.kubectl]);
    if let Some(kubeconfig) = &cli.kubeconfig {
        command.args(["--kubeconfig", kubeconfig]);
    }
    command.args(["--lifecycle-namespace", &cli.lifecycle_namespace]);
    if cli.lifecycle_url_explicit {
        command.args(["--lifecycle-url", &cli.lifecycle_url]);
    }
    if let Some(token_file) = &cli.lifecycle_token_file {
        command.args(["--lifecycle-token-file", &token_file.to_string_lossy()]);
    }
    command.arg("__update-services");
    let status = command
        .status()
        .context("invoke the newly activated managed ADM release")?;
    let mut retry = String::from("adm update");
    retry.push_str(&format!(" --version {target_version}"));
    if let Some(base_url) = base_url {
        retry.push_str(&format!(" --base-url {base_url}"));
    }
    ensure!(
        status.success(),
        "ADM client updated from {old_client}, but the controller update failed; retry the same update with `{retry}`"
    );
    Ok(())
}

/// Installs the client `version`, or the latest; its command and its release.
pub(crate) fn install_client(
    version: Option<&str>,
    base_url: Option<&str>,
) -> Result<(PathBuf, String)> {
    let mut installer = Command::new("sh");
    installer.args(["-s", "--", "--no-setup"]);
    if let Some(version) = version {
        installer.args(["--version", version]);
    }
    if let Some(base_url) = base_url {
        installer.args(["--base-url", base_url]);
    }
    let mut child = installer
        .stdin(Stdio::piped())
        .spawn()
        .context("start the embedded managed ADM installer")?;
    child
        .stdin
        .take()
        .context("open managed installer input")?
        .write_all(MANAGED_INSTALLER.as_bytes())
        .context("send embedded installer to sh")?;
    let status = child.wait().context("wait for managed installer")?;
    ensure!(
        status.success(),
        "managed ADM client update failed before service updates; the current command remains available"
    );

    let managed_command = std::env::var_os("HOME")
        .map(PathBuf::from)
        .context("HOME must be set to invoke the managed ADM command")?
        .join(".local/bin/adm");
    ensure!(
        managed_command.is_file(),
        "client archive installed, but managed command is missing at {}; install ADM with install.sh before retrying `adm update`",
        managed_command.display()
    );
    let target_version = installed_version(&managed_command)?;
    Ok((managed_command, target_version))
}

struct BlockingWorkspace {
    line: String,
    pods_unread: bool,
}

/// Whether `status` means nobody read the workspace's Pod (ADM-317, ADM-337),
/// not that the agent itself failed to answer or waits on a down node.
fn pods_not_read(status: &Value) -> bool {
    !status["waitsForNodes"].is_array()
        && status["podPhase"].is_null()
        && status["error"].as_str().is_some()
}

fn blocking_workspace(workspace: &workspaces::Workspace) -> Option<BlockingWorkspace> {
    // Claude and none (TASK-268) run one harness or none by spec.
    // A queued agent (ADM-184) has no runtime yet; it starts on
    // whatever images it was created with.
    // Nor has a stopped one (ADM-68), whose next start runs one
    // harness; one stopping or starting counts while it can be read.
    let pod_missing = workspace
        .runtime_status
        .as_ref()
        .is_some_and(|status| matches!(status["podPhase"].as_str(), Some("Missing" | "Pending")));
    if workspace.phase == "deleting"
        || workspace.phase == crate::agent_queue::QUEUED
        || workspace.phase == crate::workspace_power::STOPPED
        || (pod_missing
            && matches!(
                workspace.phase.as_str(),
                crate::workspace_power::STOPPING | crate::workspace_power::STARTING
            ))
        || matches!(
            workspace.harness.as_deref(),
            Some(
                crate::claude_agents::CLAUDE_HARNESS
                    | crate::claude_agents::AGY_HARNESS
                    | crate::claude_agents::NO_AGENT_HARNESS
            )
        )
    {
        return None;
    }
    let label = format!("{} ({})", workspace.name, workspace.id);
    let status = workspace.runtime_status.as_ref();
    let activity = status.map(|status| &status["activity"]);
    if !matches!(
        workspace.phase.as_str(),
        "ready" | crate::workspace_power::STOPPING | crate::workspace_power::STARTING
    ) {
        Some(BlockingWorkspace {
            line: format!(
                "  {label}: unknown, it is {} so its harness can't be checked",
                workspace.phase
            ),
            pods_unread: false,
        })
    } else if status.is_some_and(|status| status["claudeCode"] == true) {
        Some(BlockingWorkspace {
            line: format!(
                "  {label}: claude+pi, Claude Code runs next to Pi; copy what you need from it, then adm destroy {} and recreate it with adm create {} --harness claude or pi",
                workspace.name, workspace.name
            ),
            pods_unread: false,
        })
    } else if activity.is_none_or(|activity| activity["status"] == "unavailable") {
        let pods_unread = status.is_some_and(pods_not_read);
        let reason = activity
            .and_then(|activity| activity["error"].as_str())
            .or_else(|| {
                pods_unread
                    .then(|| status.and_then(|status| status["error"].as_str()))
                    .flatten()
            })
            .unwrap_or("no runtime status");
        let advice = if pods_unread {
            "run `adm update` again"
        } else {
            "wait until it answers, or destroy it"
        };
        Some(BlockingWorkspace {
            line: format!(
                "  {label}: unknown, its runtime could not be checked ({reason}); {advice}"
            ),
            pods_unread,
        })
    } else {
        None
    }
}

/// One harness per workspace (TASK-255): the workspaces `adm update` must not
/// run past, one line each with name and ID. A workspace whose runtime reports
/// `claudeCode` while its spec harness is Pi runs Claude Code next to Pi
/// (`claude+pi`, made by the removed `adm claude`/`--claude`). One whose
/// runtime can't be read (not ready, Pod missing, runner unreachable) could be
/// one too, so it blocks as unknown rather than slipping through. A Claude
/// Code agent runs one harness by its spec, a workspace with no agent (harness
/// none, TASK-268) runs none, and a workspace being deleted is on its way out,
/// so none of these needs checking.
fn workspaces_blocking_update(cli: &Cli) -> Result<Vec<BlockingWorkspace>> {
    let blocking = cli
        .workspaces(false)
        .context("list workspaces to check that each runs one harness before updating")?
        .into_iter()
        .filter_map(|workspace| blocking_workspace(&workspace))
        .collect();
    Ok(blocking)
}

fn blocked_update_message(blocking: &[BlockingWorkspace]) -> String {
    let lines = blocking
        .iter()
        .map(|entry| entry.line.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "adm update is blocked: ADM runs one harness per workspace now, so it can't update while these workspaces remain:\n{lines}"
    )
}

/// `adm update` updated workspaces with `--workspace` until TASK-226; that
/// moved to `adm update-workspace`, which installs nothing.
fn refuse_workspace_selection(workspaces: &[String], operation_id: Option<&str>) -> Result<()> {
    if workspaces.is_empty() && operation_id.is_none() {
        return Ok(());
    }
    let mut retry = String::from("adm update-workspace");
    if workspaces.is_empty() {
        retry.push_str(" NAME");
    }
    for workspace in workspaces {
        retry.push(' ');
        retry.push_str(workspace);
    }
    if let Some(operation_id) = operation_id {
        retry.push_str(&format!(" --operation-id {operation_id}"));
    }
    anyhow::bail!(
        "adm update no longer updates workspaces: run `adm update` to update ADM and the controller, then `{retry}` to move workspaces to the installed release"
    )
}

/// `adm update-workspace NAME|ID...` (TASK-226): moves each selected workspace
/// to the installed release's images, in order. No installer, no maintenance
/// window, no controller change. Every selector is resolved before the first
/// update, so a typo updates nothing.
///
/// ADM-193: `--image IMAGE` (one workspace only) runs IMAGE as the role image.
/// Without it a workspace on a custom role image moves to that image's own
/// `latest` build (ADM-215), never to stock.
pub fn update_workspaces(
    cli: &Cli,
    selected: &[String],
    operation_id: Option<&str>,
    image: Option<&str>,
    browser: bool,
) -> Result<()> {
    validate_selection(selected, operation_id)?;
    if let Some(image) = image {
        ensure!(
            selected.len() == 1,
            "--image requires exactly one workspace: images are per workspace"
        );
        ensure!(
            !image.is_empty() && !image.chars().any(char::is_whitespace),
            "invalid --image {image:?}"
        );
    }
    let images = release_workspace_images(cli)?;
    let selected = select_ready_workspaces(cli, selected)?;
    if browser {
        for workspace in &selected {
            ensure!(
                workspace.role == "bot",
                "--browser is only for bots: {} ({}) is a coding workspace (coding workspaces already have a built-in browser)",
                workspace.name,
                workspace.id
            );
        }
    }
    // Resuming an operation repeats its request, whose image is the recorded one.
    if image.is_some() || operation_id.is_some() {
        let workspace = &selected[0];
        let image = image.unwrap_or(if custom_role_image(workspace, &images) {
            &workspace.image
        } else {
            images.role(workspace)
        });
        let update = RoleImageUpdate {
            browser,
            ..RoleImageUpdate::new(workspace, image)
        };
        return upgrade_selected(cli, &[update], &images, operation_id);
    }
    let (mut updates, left_alone) = pick_role_images(cli, &selected, &images)?;
    if browser {
        for update in &mut updates {
            update.browser = true;
        }
    }
    upgrade_selected(cli, &updates, &images, None)?;
    ensure!(
        left_alone.is_empty(),
        "{} of {} selected workspaces were not updated, for the reasons above: {}",
        left_alone.len(),
        selected.len(),
        left_alone.join(", ")
    );
    Ok(())
}

/// One workspace and the role image to run in it.
struct RoleImageUpdate {
    workspace_id: String,
    image: String,
    /// The recorded and the new image as printed, with a custom build's
    /// readable name.
    from: String,
    to: String,
    /// Named by the workspace's repository (ADM-303), so its digest matters.
    from_repository: bool,
    /// Give a bot a browser Pod of its own (`--browser`, ADM-405).
    browser: bool,
}

impl RoleImageUpdate {
    fn new(workspace: &workspaces::Workspace, image: &str) -> Self {
        Self {
            workspace_id: workspace.id.clone(),
            image: image.to_owned(),
            from: workspace.image.clone(),
            to: image.to_owned(),
            from_repository: false,
            browser: false,
        }
    }
}

/// Picks each workspace's role image, in the order selected: the release's for
/// a stock one, the `latest` build of its own image's repository for a custom
/// one (ADM-215), looked up once per repository and pinned to its digest. A
/// custom workspace whose latest build can't be looked up is left alone, never
/// moved to stock; those are the second list. A workspace that runs a build of
/// the image its repository names (ADM-303) moves to the one named there, and
/// is left alone when that is older.
fn pick_role_images(
    cli: &Cli,
    selected: &[workspaces::Workspace],
    images: &WorkspaceImages,
) -> Result<(Vec<RoleImageUpdate>, Vec<String>)> {
    let mut recorded = BTreeMap::<&str, Vec<&str>>::new();
    let mut pinned = BTreeMap::new();
    for workspace in selected {
        if workspace.repository.is_some() {
            let found = pinned_update(cli, workspace).unwrap_or_else(|error| PinnedUpdate {
                left_alone: Some(format!(
                    "whether its repository names an image could not be checked: {error:#}"
                )),
                ..Default::default()
            });
            for warning in &found.warnings {
                eprintln!("adm: update: warning: {warning}");
            }
            if found.image.is_some() || found.left_alone.is_some() {
                pinned.insert(workspace.id.as_str(), found);
                continue;
            }
        }
        if custom_role_image(workspace, images) {
            recorded
                .entry(split_image(&workspace.image).0)
                .or_default()
                .push(&workspace.image);
        }
    }
    let builds = recorded
        .into_iter()
        .map(|(repository, images)| (repository, latest_build(cli, &images)))
        .collect::<BTreeMap<_, _>>();
    let installed_release = packaged_value(cli, "VERSION")?;
    let mut updates = Vec::with_capacity(selected.len());
    let mut left_alone = Vec::new();
    let mut leave_alone = |workspace: &workspaces::Workspace, reason: &str| {
        let label = format!("{} ({})", workspace.name, workspace.id);
        eprintln!(
            "adm: update: left workspace {label} alone on {}: {reason}. To move it to a build you name, run `adm update-workspace {} --image IMAGE`",
            workspace.image, workspace.name
        );
        left_alone.push(label);
    };
    for workspace in selected {
        if let Some(found) = pinned.get(workspace.id.as_str()) {
            match &found.image {
                Some(image) => updates.push(RoleImageUpdate {
                    from_repository: true,
                    ..RoleImageUpdate::new(workspace, image)
                }),
                None => leave_alone(workspace, found.left_alone.as_deref().unwrap_or_default()),
            }
            continue;
        }
        if !custom_role_image(workspace, images) {
            updates.push(RoleImageUpdate::new(workspace, images.role(workspace)));
            continue;
        }
        let label = format!("{} ({})", workspace.name, workspace.id);
        let repository = split_image(&workspace.image).0;
        let found = match &builds[repository] {
            Ok(found) => found,
            Err(error) => {
                leave_alone(workspace, &format!("{error:#}"));
                continue;
            }
        };
        let latest = &found.latest;
        // Built on another ADM release, `latest` brings that release's runtime.
        // The release's image tag counts too: a `v*` release's images carry
        // their commit's `sha-` release.
        if let Some(base) = latest.adm_release.as_deref().filter(|base| {
            *base != installed_release
                && Some(*base) != crate::workspace_release(images.role(workspace))
        }) {
            eprintln!(
                "adm: update: warning: the latest build of {repository} is built on ADM {base}, not the installed {installed_release}, so workspace {label} gets that release's runtime; rebuild the image on the installed release and run this again"
            );
        }
        let image = format!("{repository}@{}", latest.digest);
        updates.push(RoleImageUpdate {
            from: found
                .recorded
                .get(&workspace.image)
                .map_or(workspace.image.clone(), |build| {
                    with_build(&workspace.image, build)
                }),
            to: with_build(&image, latest),
            ..RoleImageUpdate::new(workspace, &image)
        });
    }
    Ok((updates, left_alone))
}

fn with_build(image: &str, build: &ImageBuild) -> String {
    match &build.build {
        Some(name) if !image.ends_with(&format!(":{name}")) => format!("{image} ({name})"),
        _ => image.to_owned(),
    }
}

fn release_workspace_images(cli: &Cli) -> Result<WorkspaceImages> {
    Ok(WorkspaceImages {
        code: packaged_value(cli, "CODE_IMAGE")?,
        bot: packaged_value(cli, "BOT_IMAGE")?,
        workspace: packaged_value(cli, "WORKSPACE_IMAGE")?,
        repositories: packaged_value(cli, "REPOSITORIES_IMAGE")?,
    })
}

/// A role image outside the release's own repository for that role (e.g.
/// `ghcr.io/nwylynko/homelab-workspace`, or `adm-dev`) is the user's choice.
/// Read from the lifecycle's record, which every workspace has, so workspaces
/// created before ADM-193 are covered too.
fn custom_role_image(workspace: &workspaces::Workspace, images: &WorkspaceImages) -> bool {
    !release_owned(&workspace.image, images.role(workspace))
}

/// Ready workspaces for `requested` (names or IDs), in order.
fn select_ready_workspaces(cli: &Cli, requested: &[String]) -> Result<Vec<workspaces::Workspace>> {
    let workspaces = cli.workspaces(false)?;
    let mut selected = Vec::with_capacity(requested.len());
    for selector in requested {
        let workspace = workspaces
            .iter()
            .find(|workspace| workspace.id == *selector || workspace.name == *selector)
            .with_context(|| format!("workspace not found: {selector}"))?;
        ensure!(
            matches!(
                workspace.phase.as_str(),
                "ready" | crate::workspace_power::STOPPED
            ),
            "workspace {} ({}) is not ready for an image update",
            workspace.name,
            workspace.id
        );
        selected.push(workspace.clone());
    }
    Ok(selected)
}

/// The release directory of an installed command.
pub(crate) fn installed_release_dir(managed_command: &std::path::Path) -> Result<PathBuf> {
    std::fs::canonicalize(managed_command)
        .context("resolve managed ADM executable after installation")?
        .parent()
        .and_then(std::path::Path::parent)
        .map(PathBuf::from)
        .context("managed ADM executable is not inside a release directory")
}

fn installed_version(managed_command: &std::path::Path) -> Result<String> {
    let release = installed_release_dir(managed_command)?;
    let version = std::fs::read_to_string(release.join("VERSION"))
        .context("read the newly installed release version")?;
    let version = version.trim();
    ensure!(
        !version.is_empty(),
        "newly installed release has no VERSION"
    );
    Ok(version.to_owned())
}

pub fn update_services(cli: &Cli, selected: &[String], operation_id: Option<&str>) -> Result<()> {
    validate_selection(selected, operation_id)?;
    // An older client's `adm update` never asked, and has installed this
    // release already.
    if let Some(helm) = helm_install::owned_by_helm(cli).context("The cluster was not changed")? {
        return helm_install::update_only_the_client(cli, &helm, None, None);
    }
    let target_version = packaged_value(cli, "VERSION")?;
    let target_image = packaged_value(cli, "CONTROL_IMAGE")?;
    ensure!(
        cli.lifecycle_namespace == "adm-system",
        "automatic controller updates require lifecycle namespace adm-system; install a custom control plane manually"
    );
    let old = controller_images(cli)?;
    let mut old_images = old.clone();
    old_images.dedup();
    let old_image = old_images.join(", ");
    let storage_class = controller_storage_class(cli)?;
    eprintln!(
        "adm: update: controller image {old_image} -> {target_image} (release {target_version})"
    );
    setup_connection::preflight(cli)?;
    let connect = || -> Result<(Cli, Option<setup_connection::Connection>)> {
        let mut connected = cli.clone_for_lifecycle();
        if !cli.lifecycle_forward {
            return Ok((connected, None));
        }
        let connection = setup_connection::connect(cli)
            .context("connect to lifecycle service before controller maintenance")?;
        connected.lifecycle_url = connection.url.clone();
        Ok((connected, Some(connection)))
    };
    let (connected, connection) = connect()?;
    // An older client's `adm update` reaches this release only here, after
    // installing it, so this check is what guards the cluster on the update
    // that brings it.
    let blocking = workspaces_blocking_update(&connected)?;
    if !blocking.is_empty() {
        let all_pods_unread = blocking.iter().all(|entry| entry.pods_unread);
        let way_back = put_back_the_clusters_client(
            &old,
            if all_pods_unread {
                "use ADM until then"
            } else {
                "destroy these workspaces first"
            },
        )?;
        let next = if all_pods_unread {
            "Run `adm update` again."
        } else {
            "Destroy these workspaces, then run `adm update` again."
        };
        anyhow::bail!(
            "{}\nThe cluster was not changed. {way_back} {next}",
            blocked_update_message(&blocking)
        );
    }
    let api_workspaces = match crate::workspace_egress::before_update(cli, &connected) {
        Ok(workspaces) => workspaces,
        Err(error) => {
            let way_back = put_back_the_clusters_client(&old, "use ADM until then")?;
            anyhow::bail!("{error:#}\nThe cluster was not changed. {way_back}");
        }
    };
    // Before the window opens, so that a slow pull takes nothing from it.
    let images = match crate::controller_rollout::pull_first(cli, &target_image) {
        Ok(images) => images,
        Err(error) => {
            let way_back = put_back_the_clusters_client(&old, "use ADM until then")?;
            anyhow::bail!("{error:#} {way_back}");
        }
    };
    // The pull may have outlasted the first connection.
    drop(connection);
    let (connected, maintenance_connection) = connect()?;
    let maintenance_id = open_update_maintenance_id(cli)?;
    let extension = connected.request_lifecycle(
        "POST",
        "/v1/runtime/maintenance/extend",
        Some(&json!({
            "maintenanceId":maintenance_id,
            "durationSeconds":MAINTENANCE_SECONDS,
        })),
    )?;
    let maintenance_expires_at = extension["expiresAt"]
        .as_u64()
        .context("maintenance extension omitted its authoritative expiry")?;
    eprintln!(
        "adm: update: extended {} active workspace leases through {} (controller maintenance window {maintenance_id})",
        extension["workspaceIds"].as_array().map_or(0, Vec::len),
        maintenance_expires_at,
    );
    // From here on every failure releases the window before returning, so the
    // runtimes that acknowledged it are not left to restart when it expires.
    let updated = await_runtime_maintenance(
        cli,
        connected,
        maintenance_connection,
        &maintenance_id,
        maintenance_expires_at,
    )
    .context("cannot interrupt the controller until every active workspace runtime acknowledges the planned lease extension")
    .and_then(|()| {
        update_controller_during_maintenance(
            cli,
            &maintenance_id,
            &target_image,
            &storage_class,
            &target_version,
        )
    });
    let (connected, connection) = match updated {
        Ok(updated) => updated,
        Err(error) => {
            cancel_update_maintenance(cli, &maintenance_id, maintenance_expires_at);
            if error.is::<crate::controller_rollout::PutBack>() {
                let way_back = put_back_the_clusters_client(&old, "use ADM until then")?;
                anyhow::bail!("{error:#} {way_back}");
            }
            return Err(error);
        }
    };
    drop(images);
    crate::installation_defaults::move_defaults(&connected)?;
    crate::workspace_egress::finish_update(&connected, api_workspaces)?;
    crate::agent_slots::install(&connected)?;
    advance_saved_release_images(cli)?;
    // Only an older released client's `adm update --workspace` selects
    // workspaces here; this release's `adm update` never does (TASK-226).
    // ADM-193: such a selection skips custom-image workspaces, saying so,
    // rather than reverting them to stock or failing after the controller
    // was replaced.
    if !selected.is_empty() {
        let images = release_workspace_images(cli)?;
        let mut stock = Vec::with_capacity(selected.len());
        for selector in selected {
            let workspace = connected.active_workspace(selector)?;
            if custom_role_image(&workspace, &images) {
                eprintln!(
                    "adm: update: skipping workspace {} ({}): it runs custom image {}; move it to its latest build with `adm update-workspace {}`",
                    workspace.name, workspace.id, workspace.image, workspace.id
                );
            } else {
                stock.push(RoleImageUpdate::new(&workspace, images.role(&workspace)));
            }
        }
        upgrade_selected(&connected, &stock, &images, operation_id)?;
    }
    drop(connection);
    Ok(())
}

/// After a refusal: puts back the client that matches the cluster, or says how.
fn put_back_the_clusters_client(controller_images: &[String], to: &str) -> Result<String> {
    let release = controller_images
        .iter()
        .find_map(|image| crate::workspace_release(image));
    let restored = match release {
        Some(release) => restore_installed_release(release)?,
        None => false,
    };
    Ok(if restored {
        format!(
            "Put back ADM {}, the release the cluster runs, as this client, so every adm command works again.",
            release.unwrap_or_default()
        )
    } else {
        format!(
            "Other adm commands answer `run adm update` until the cluster matches this client; to {to}, put back the client that matches the cluster: curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh | sh -s -- --version {} --no-setup.",
            release.unwrap_or("<the cluster's release>")
        )
    })
}

/// Replaces the controller once every runtime acknowledged window
/// `maintenance_id`, waits for its authenticated API and completes the window.
/// Returns a client connected to the updated controller.
fn update_controller_during_maintenance(
    cli: &Cli,
    maintenance_id: &str,
    target_image: &str,
    storage_class: &str,
    target_version: &str,
) -> Result<(Cli, Option<setup_connection::Connection>)> {
    setup_control_plane::install(
        cli,
        target_image,
        storage_class,
        &crate::storage_classes::Storage::AsInstalled,
    )
    .context("apply the selected release controller and shared provider-auth service")?;
    let observed = controller_images(cli)?;
    ensure!(
        observed.iter().all(|image| image == target_image),
        "controller rollout reported ready, but observed images are {} (target {target_image})",
        observed.join(", ")
    );
    eprintln!(
        "adm: update: controller release {target_version} observed on all owned service containers"
    );
    let (connected, connection) = wait_for_updated_lifecycle_api(cli)?;
    connected
        .request_lifecycle(
            "POST",
            "/v1/runtime/maintenance/complete",
            Some(&json!({"maintenanceId":maintenance_id})),
        )
        .with_context(|| {
            format!(
                "controller is healthy, but completing maintenance window {maintenance_id} failed"
            )
        })?;
    forget_update_maintenance_id(cli);
    eprintln!("adm: update: completed controller maintenance window {maintenance_id}");
    Ok((connected, connection))
}

/// Waits for every runtime to acknowledge window `maintenance_id`. The window
/// and its acknowledgements outlive a lifecycle restart, so an unreachable
/// lifecycle or a runtime that hasn't answered yet is asked again, on a new
/// connection, for as long as the window leaves time for the rollout (ADM-200).
fn await_runtime_maintenance(
    cli: &Cli,
    mut connected: Cli,
    mut connection: Option<setup_connection::Connection>,
    maintenance_id: &str,
    expires_at: u64,
) -> Result<()> {
    let give_up_at = Instant::now()
        + Duration::from_secs(expires_at.saturating_sub(workspaces::now() + ROLLOUT_SECONDS));
    loop {
        let Err(error) = connected.request_lifecycle(
            "POST",
            "/v1/runtime/maintenance/await",
            Some(&json!({"maintenanceId":maintenance_id})),
        ) else {
            return Ok(());
        };
        if !may_still_acknowledge(&error) || Instant::now() >= give_up_at {
            return Err(error);
        }
        eprintln!("adm: update: still waiting for workspace runtimes: {error:#}");
        std::thread::sleep(UPDATED_LIFECYCLE_RETRY);
        if cli.lifecycle_forward {
            drop(connection.take());
            match setup_connection::connect(cli) {
                Ok(reconnected) => {
                    connected.lifecycle_url = reconnected.url.clone();
                    connection = Some(reconnected);
                }
                // The next request fails on the closed forward and comes back here.
                Err(error) => eprintln!("adm: update: could not reconnect yet: {error:#}"),
            }
        }
    }
}

/// Whether waiting for the acknowledgements failed only for now: no answer, a
/// lifecycle without its Lease (503), or runtimes that haven't renewed yet.
/// The lifecycle being asked is the old release, so its words are all there is.
fn may_still_acknowledge(error: &anyhow::Error) -> bool {
    let message = format!("{error:#}");
    error
        .chain()
        .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some())
        || message.starts_with("lifecycle service 503 ")
        || message.contains("did not acknowledge controller update maintenance")
}

/// A rollout replaces the lifecycle Pod, which always breaks existing
/// port-forwards, including a separate `adm lifecycle-forward` behind an
/// explicit URL. Connection failures are retried until `UPDATED_LIFECYCLE_WAIT`
/// has passed; an answer from the lifecycle, even an error, is final.
fn wait_for_updated_lifecycle_api(
    cli: &Cli,
) -> Result<(Cli, Option<setup_connection::Connection>)> {
    let rolled_out = Instant::now();
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut connected = cli.clone_for_lifecycle();
        let connection = if cli.lifecycle_forward {
            match setup_connection::connect(cli) {
                Ok(connection) => {
                    connected.lifecycle_url = connection.url.clone();
                    Some(connection)
                }
                Err(error) => {
                    retry_updated_lifecycle_api(rolled_out, attempt, error, true)?;
                    continue;
                }
            }
        } else {
            None
        };
        match connected.request_lifecycle("GET", "/v1/workspaces", None) {
            Ok(_) => {
                eprintln!(
                    "adm: update: updated lifecycle API answered an authenticated request (attempt {attempt}, {:.1}s after rollout)",
                    rolled_out.elapsed().as_secs_f64()
                );
                return Ok((connected, connection));
            }
            Err(error) => {
                let unreachable = error
                    .chain()
                    .any(|cause| cause.downcast_ref::<reqwest::Error>().is_some());
                retry_updated_lifecycle_api(rolled_out, attempt, error, unreachable)?;
            }
        }
    }
}

/// Logs a failed verification attempt and pauses before the next one, or
/// returns the error once it is final or the wait is over.
fn retry_updated_lifecycle_api(
    rolled_out: Instant,
    attempt: u32,
    error: anyhow::Error,
    unreachable: bool,
) -> Result<()> {
    let elapsed = rolled_out.elapsed().as_secs_f64();
    if !unreachable || rolled_out.elapsed() >= UPDATED_LIFECYCLE_WAIT {
        return Err(error).with_context(|| {
            format!(
                "verify authenticated lifecycle API after controller update (attempt {attempt}, {elapsed:.1}s after rollout)"
            )
        });
    }
    eprintln!(
        "adm: update: updated lifecycle API not reachable yet (attempt {attempt}, {elapsed:.1}s after rollout): {error:#}"
    );
    std::thread::sleep(UPDATED_LIFECYCLE_RETRY);
    Ok(())
}

/// The client's record of the controller maintenance window its update opened,
/// kept until the window is completed or cancelled. A retry reuses the ID, so
/// `extend` resumes that window instead of being refused because another one is
/// active (TASK-92).
/// An older client's `adm update` installs this release before
/// `__update-services` can refuse, leaving a client every lifecycle request
/// turns away (426), so `adm destroy` can't clear what blocks the update.
/// Repoints `install.sh`'s `current` at the installed release `release`, if it
/// is still there; false when it isn't.
fn restore_installed_release(release: &str) -> Result<bool> {
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share")))
        .context("HOME must be set to find installed ADM releases")?;
    let prefix = data_home.join("adm/install");
    let Ok(entries) = std::fs::read_dir(prefix.join("releases")) else {
        return Ok(false);
    };
    for entry in entries {
        let entry = entry.context("list installed ADM releases")?;
        let path = entry.path();
        let installed = std::fs::read_to_string(path.join("VERSION")).unwrap_or_default();
        if installed.trim() != release || !path.join(".adm-release-sha256").is_file() {
            continue;
        }
        let temporary = prefix.join(format!(".current-restore-{}", std::process::id()));
        std::os::unix::fs::symlink(
            PathBuf::from("releases").join(entry.file_name()),
            &temporary,
        )
        .context("link the installed release that matches the cluster")?;
        std::fs::rename(&temporary, prefix.join("current"))
            .context("put back the installed release that matches the cluster")?;
        return Ok(true);
    }
    Ok(false)
}

fn update_maintenance_state_path(cli: &Cli) -> PathBuf {
    cli.state_path().join("update-maintenance.json")
}

fn open_update_maintenance_id(cli: &Cli) -> Result<String> {
    let path = update_maintenance_state_path(cli);
    match std::fs::read(&path) {
        Ok(bytes) => {
            let saved: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("decode {}", path.display()))?;
            let maintenance_id = saved["maintenanceId"]
                .as_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                .with_context(|| format!("{} has no valid maintenanceId", path.display()))?
                .to_owned();
            eprintln!(
                "adm: update: resuming controller maintenance window {maintenance_id} left open by an earlier update ({})",
                path.display()
            );
            Ok(maintenance_id)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let maintenance_id = uuid::Uuid::new_v4().to_string();
            std::fs::create_dir_all(cli.state_path())
                .with_context(|| format!("create {}", cli.state_path().display()))?;
            std::fs::write(&path, json!({"maintenanceId":maintenance_id}).to_string())
                .with_context(|| format!("record the maintenance window in {}", path.display()))?;
            Ok(maintenance_id)
        }
        Err(error) => Err(error).with_context(|| format!("read {}", path.display())),
    }
}

fn forget_update_maintenance_id(cli: &Cli) {
    let path = update_maintenance_state_path(cli);
    if let Err(error) = std::fs::remove_file(&path) {
        eprintln!(
            "adm: update: warning: could not remove {}: {error}; the next update resumes an ID whose window has ended, which opens a new window",
            path.display()
        );
    }
}

/// Releases window `maintenance_id` after a failed update. If that fails too,
/// the window lasts until `expires_at`, and a retry meanwhile resumes it.
fn cancel_update_maintenance(cli: &Cli, maintenance_id: &str, expires_at: u64) {
    let mut connected = cli.clone_for_lifecycle();
    let cancelled = (|| {
        let _connection = if cli.lifecycle_forward {
            let connection = setup_connection::connect(cli)
                .context("connect to lifecycle service to release the maintenance window")?;
            connected.lifecycle_url = connection.url.clone();
            Some(connection)
        } else {
            None
        };
        connected.request_lifecycle(
            "POST",
            "/v1/runtime/maintenance/cancel",
            Some(&json!({"maintenanceId":maintenance_id})),
        )
    })();
    match cancelled {
        Ok(_) => {
            forget_update_maintenance_id(cli);
            eprintln!(
                "adm: update: released controller maintenance window {maintenance_id} after the failed update"
            );
        }
        Err(error) => {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs());
            eprintln!(
                "adm: update: could not release controller maintenance window {maintenance_id}: {error:#}. It expires at {expires_at} (unix seconds, in {}s). Workspaces that acknowledged it restart then, unless `adm update` is retried first: a retry resumes this window",
                expires_at.saturating_sub(now)
            );
        }
    }
}

/// `adm setup` saves the release's own image as an explicit reference, so new
/// workspaces would keep the setup-time runner forever. A saved image from the
/// release's repository follows the update; an image from any other repository
/// is the user's own choice and is kept. Before TASK-110 every role ran one image
/// whose repository is the parent of the per-role ones, so it follows too.
pub(crate) fn advance_saved_release_images(cli: &Cli) -> Result<()> {
    let mut config = setup::read_config()?;
    for (saved, filename) in [
        (&mut config.image, "CODE_IMAGE"),
        (&mut config.bot_image, "BOT_IMAGE"),
    ] {
        let Some(saved_image) = saved.as_deref() else {
            continue;
        };
        let target_image = packaged_value(cli, filename)?;
        if saved_image != target_image && release_owned(saved_image, &target_image) {
            eprintln!("adm: update: new workspaces now use {target_image} (was {saved_image})");
            *saved = Some(target_image);
        }
    }
    setup::save_config(&config).context("save the updated workspace image default")?;
    Ok(())
}

/// Whether `image` comes from the release's repository for `release_image`.
/// Before TASK-110 every role ran one image whose repository is the parent of
/// the per-role ones, so that counts too.
fn release_owned(image: &str, release_image: &str) -> bool {
    let repository = split_image(image).0;
    let release_repository = split_image(release_image).0;
    repository == release_repository
        || release_repository
            .strip_prefix(repository)
            .is_some_and(|role| role.starts_with("/adm-"))
}

fn packaged_value(cli: &Cli, filename: &str) -> Result<String> {
    let value = std::fs::read_to_string(cli.project_dir.join(filename))
        .with_context(|| format!("read selected release {filename}"))?;
    let value = value.trim();
    ensure!(
        !value.is_empty() && !value.chars().any(char::is_whitespace),
        "invalid release {filename}"
    );
    Ok(value.to_owned())
}

fn validate_selection(workspaces: &[String], operation_id: Option<&str>) -> Result<()> {
    let mut seen = std::collections::HashSet::new();
    ensure!(
        workspaces.iter().all(|workspace| seen.insert(workspace)),
        "a workspace was selected more than once"
    );
    ensure!(
        operation_id.is_none() || workspaces.len() == 1,
        "--operation-id requires exactly one workspace"
    );
    Ok(())
}

fn controller_images(cli: &Cli) -> Result<Vec<String>> {
    let namespace: Value = serde_json::from_slice(&workspaces::kubectl(
        cli,
        &["get", "namespace", "adm-system", "-o", "json"],
        None,
    )?)
    .context("decode lifecycle namespace ownership")?;
    ensure!(
        namespace["metadata"]["labels"]["app.kubernetes.io/part-of"] == "adm",
        "namespace adm-system is not labeled as an ADM-owned control plane; refusing automatic update"
    );
    let bytes = workspaces::kubectl(
        cli,
        &[
            "get",
            "deployment",
            "adm-lifecycle",
            "-n",
            &cli.lifecycle_namespace,
            "-o",
            "json",
        ],
        None,
    )
    .context("read the currently installed lifecycle controller before updating")?;
    let deployment: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        deployment["metadata"]["name"] == "adm-lifecycle"
            && deployment["metadata"]["namespace"] == "adm-system"
            && deployment["spec"]["selector"]["matchLabels"]["app.kubernetes.io/name"]
                == "adm-lifecycle"
            && deployment["spec"]["template"]["spec"]["serviceAccountName"] == "adm-lifecycle"
            && deployment["spec"]["template"]["spec"]["volumes"]
                .as_array()
                .is_some_and(|volumes| {
                    volumes.iter().any(|volume| {
                        volume["name"] == "state"
                            && volume["persistentVolumeClaim"]["claimName"] == "adm-lifecycle-state"
                    })
                }),
        "deployment adm-system/adm-lifecycle does not match the owned ADM lifecycle control plane; refusing automatic update"
    );
    let pod_spec = &deployment["spec"]["template"]["spec"];
    let containers = pod_spec["containers"]
        .as_array()
        .context("lifecycle deployment has no containers")?;
    let images = containers
        .iter()
        .filter_map(|container| container["image"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    let images = pod_spec["initContainers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|container| container["image"].as_str().map(str::to_owned))
        .chain(images)
        .collect::<Vec<_>>();
    ensure!(
        !images.is_empty(),
        "lifecycle deployment has no container images"
    );
    Ok(images)
}

fn controller_storage_class(cli: &Cli) -> Result<String> {
    let bytes = workspaces::kubectl(
        cli,
        &[
            "get",
            "pvc",
            "adm-lifecycle-state",
            "-n",
            "adm-system",
            "-o",
            "json",
        ],
        None,
    )
    .context("read the existing lifecycle PVC before updating the controller")?;
    let claim: Value = serde_json::from_slice(&bytes).context("decode lifecycle PVC")?;
    ensure!(
        claim["metadata"]["name"] == "adm-lifecycle-state"
            && claim["metadata"]["namespace"] == "adm-system",
        "PVC adm-system/adm-lifecycle-state does not match the owned lifecycle state claim"
    );
    claim["spec"]["storageClassName"]
        .as_str()
        .filter(|storage_class| !storage_class.is_empty())
        .map(str::to_owned)
        .context(
            "existing lifecycle PVC has no storageClassName; refusing to change its storage policy",
        )
}

fn upgrade_selected(
    cli: &Cli,
    updates: &[RoleImageUpdate],
    images: &WorkspaceImages,
    operation_id: Option<&str>,
) -> Result<()> {
    for update in updates {
        let workspace = cli.active_workspace(&update.workspace_id)?;
        let stopped = workspace.phase == crate::workspace_power::STOPPED;
        ensure!(
            workspace.phase == "ready" || stopped,
            "workspace {} is not ready for an image update",
            workspace.name
        );
        let mut request = lifecycle::OperationRequest::Update {
            operation_id: operation_id
                .map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned),
            workspace_id: workspace.id.clone(),
            image: update.image.clone(),
            workspace_image: Some(images.workspace.clone()),
            repositories_image: Some(images.repositories.clone()),
            // Absent keeps the workspace's own timezone; the lifecycle fills
            // default-timezone only when the workspace has none (ADM-383).
            timezone: None,
            browser: update.browser,
        };
        // A resumed operation always runs; it isn't a new update to weigh.
        if operation_id.is_none()
            && !announce_update(cli, &workspace, update, images, &mut request)?
        {
            continue;
        }
        if stopped {
            eprintln!(
                "adm: update: {} ({}) is stopped and stays stopped; its next start runs the new images",
                workspace.name, workspace.id
            );
        } else {
            eprintln!(
                "adm: update: selected workspace {} ({}) will be interrupted while its role image is applied; identity, repository files, and agent history remain on its existing workspace volume",
                workspace.name, workspace.id
            );
        }
        eprintln!(
            "adm: update: workspace operation {} targets immutable ID {}",
            request.operation_id(),
            workspace.id
        );
        let receipt = cli.request_lifecycle(
            "POST",
            "/v1/operations",
            Some(&serde_json::to_value(request)?),
        )?;
        let accepted_id = receipt["operationId"]
            .as_str()
            .context("update receipt omitted operationId")?;
        let workspace_id = receipt["workspaceId"]
            .as_str()
            .context("update receipt omitted workspaceId")?;
        // Update forward (TASK-163): this update replaced older unfinished or
        // failed ones, which will not run again.
        for replaced in receipt["supersedes"].as_array().into_iter().flatten() {
            if let Some(replaced) = replaced.as_str() {
                eprintln!(
                    "adm: update: workspace operation {accepted_id} replaces update operation {replaced}, which will not run again"
                );
            }
        }
        let browser_flag = if update.browser { " --browser" } else { "" };
        let updated = cli
            .wait_for_lifecycle_workspace(accepted_id, workspace_id, "update", &workspace.name)
            .with_context(|| {
                format!(
                    "workspace update operation {accepted_id} failed; resume it against immutable workspace ID {} with `adm update-workspace {}{browser_flag} --operation-id {accepted_id}`",
                    workspace.id,
                    workspace.id,
                )
            })?;
        println!(
            "Updated workspace {} ({}) to {}",
            updated.name, updated.id, updated.image
        );
    }
    Ok(())
}

/// Prints what an update will change and returns true, or says that the
/// workspace is already current and returns false: it is left running
/// (ADM-215). A check that fails never stops an update.
fn announce_update(
    cli: &Cli,
    workspace: &workspaces::Workspace,
    update: &RoleImageUpdate,
    images: &WorkspaceImages,
    request: &mut lifecycle::OperationRequest,
) -> Result<bool> {
    let release_image = update.image == *images.role(workspace);
    let found = check_update(
        cli,
        &serde_json::to_value(&*request)?,
        release_image,
        update.from_repository,
    )
    .unwrap_or_else(|error| UpdateCheck {
        reason: format!("whether it is already current could not be checked: {error:#}"),
        ..Default::default()
    });
    let label = format!("Workspace {} ({})", workspace.name, workspace.id);
    let RoleImageUpdate { from, to, .. } = update;
    if found.current {
        println!("{label} is already current on {to}; left running");
        return Ok(false);
    }
    if let (Some(pinned), lifecycle::OperationRequest::Update { image, .. }) =
        (&found.image, request)
    {
        println!("{label}: {from} was pushed again -> {pinned}");
        image.clone_from(pinned);
    } else if !found.same_build {
        println!("{label}: {from} -> {to}");
        if !found.reason.is_empty() {
            eprintln!("adm: update: {label}: {}", found.reason);
        }
    } else if workspace.workspace_image != images.workspace
        || workspace.repositories_image != images.repositories
    {
        let release = |image| crate::workspace_release(image).unwrap_or(image).to_owned();
        println!(
            "{label}: image already current, {to}; moving ADM's own containers {} -> {}",
            release(&workspace.workspace_image),
            release(&images.workspace)
        );
    } else {
        println!(
            "{label}: image already current, {to}; applying what differs from this release: {}",
            found.reason
        );
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{blocking_workspace, may_still_acknowledge};
    use crate::workspaces::Workspace;
    use serde_json::{Value, json};

    fn pi_workspace(runtime_status: Option<Value>) -> Workspace {
        let mut value = json!({
            "id": "a1a1a1a1a1a14a1a8a1a1a1a1a1a1a1a",
            "name": "demo",
            "role": "coding",
            "namespace": "adm-demo",
            "phase": "ready",
            "image": "adm-code:test",
            "storage_class": "test",
            "storage_size": "1Gi",
            "cpu": "1",
            "memory": "1Gi",
            "agent_enabled": true,
            "repositories": false,
            "catalog": {},
            "model": null,
            "created_at": 1
        });
        if let Some(status) = runtime_status {
            value["runtime_status"] = status;
        }
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn blocking_workspace_advises_retry_only_when_pods_were_not_read() {
        let unread = blocking_workspace(&pi_workspace(Some(json!({
            "error": "Kubernetes did not list the workspace Pods, so no agent was asked for its status: timeout",
            "activity": {
                "status": "unavailable",
                "error": "Kubernetes did not list the workspace Pods, so no agent was asked for its status: timeout"
            },
            "selectedModel": null
        }))))
        .unwrap();
        assert!(unread.pods_unread);
        assert!(
            unread.line.ends_with("); run `adm update` again"),
            "{}",
            unread.line
        );
        assert!(
            !unread.line.to_ascii_lowercase().contains("destroy"),
            "{}",
            unread.line
        );

        for (label, status) in [
            (
                "waitsForNodes",
                Some(json!({
                    "podPhase": "Running",
                    "waitsForNodes": ["node-a"],
                    "activity": {"status": "unavailable", "error": "its files are on node-a, which is down"}
                })),
            ),
            (
                "waitsForNodes without podPhase",
                Some(json!({
                    "error": "stale",
                    "waitsForNodes": ["node-a"],
                    "activity": {"status": "unavailable", "error": "its files are on node-a, which is down"}
                })),
            ),
            ("no runtime status", None),
            (
                "unreachable runner",
                Some(json!({
                    "podPhase": "Running",
                    "activity": {"status": "unavailable", "error": "connection refused"}
                })),
            ),
        ] {
            let blocked = blocking_workspace(&pi_workspace(status)).unwrap();
            assert!(!blocked.pods_unread, "{label}: {}", blocked.line);
            assert!(
                blocked
                    .line
                    .ends_with("); wait until it answers, or destroy it"),
                "{label}: {}",
                blocked.line
            );
        }
    }

    /// What `request_lifecycle` says of each answer to `maintenance/await`.
    #[test]
    fn only_temporary_await_failures_are_asked_again() {
        for (message, temporary) in [
            (
                "lifecycle service 503 Service Unavailable: lifecycle service lost its Kubernetes Lease",
                true,
            ),
            (
                "lifecycle service 400 Bad Request: workspace runtimes did not acknowledge controller update maintenance: a, b",
                true,
            ),
            (
                "lifecycle service 400 Bad Request: controller maintenance window is missing, expired, or belongs to another update",
                false,
            ),
            ("lifecycle service 401 Unauthorized: no", false),
        ] {
            assert_eq!(
                may_still_acknowledge(&anyhow::anyhow!(message)),
                temporary,
                "{message}"
            );
        }
    }
}
