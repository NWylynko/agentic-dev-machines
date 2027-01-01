//! Claude workspaces whose Pod was refused its login or connectors because
//! provider-auth was away (ADM-195). Their Claude may not have started, and
//! their runner can't know why: its own calls to the lifecycle succeed. So the
//! lifecycle remembers them, asks provider-auth's `/health` while it does, and
//! once that answers tells each runner, as after a login refresh (ADM-217).
//!
//! Being on the list gives nobody anything: what a runner asks for next is
//! checked like any other request.

use crate::{
    claude_login::{runners_of, tell},
    provider_auth_routes::{ProviderAuthUnavailable, provider_auth_answers},
    workspace_power::has_running_pod,
    workspaces::Workspace,
};
use anyhow::Result;
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard},
    thread,
    time::Duration,
};

const LOOK_AGAIN_AFTER: Duration = Duration::from_secs(1);

/// Workspace ID to the UID of the Pod that was turned away. A thread watches
/// provider-auth for as long as there is an entry.
static TURNED_AWAY: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

fn turned_away() -> MutexGuard<'static, Option<HashMap<String, String>>> {
    TURNED_AWAY.lock().unwrap_or_else(|p| p.into_inner())
}

/// Remembers `caller` if `error` says that provider-auth was away.
pub(crate) fn remember(cli: &crate::Cli, caller: &Workspace, error: &anyhow::Error) {
    if !error.is::<ProviderAuthUnavailable>() || !crate::is_claude(caller) {
        return;
    }
    match cli
        .store()
        .and_then(|store| store.runtime_lease_holder(&caller.id))
    {
        Ok(Some(pod)) => add(cli, [(caller.id.clone(), pod)]),
        // Its Pod has just lost its lease, and the next one boots by itself.
        Ok(None) => {}
        Err(error) => eprintln!(
            "adm lifecycle: {} won't be told when provider-auth is back: {error:#}",
            caller.name
        ),
    }
}

/// The lifecycle before this one took its list along, so every running Claude
/// workspace is told once.
pub(crate) fn remember_all_running(cli: &crate::Cli) -> Result<()> {
    add(cli, claude_pods(cli)?);
    Ok(())
}

fn add(cli: &crate::Cli, pods: impl IntoIterator<Item = (String, String)>) {
    let mut pods = pods.into_iter().peekable();
    if pods.peek().is_none() {
        return;
    }
    let mut list = turned_away();
    if list.is_none() {
        let cli = cli.clone_for_lifecycle();
        thread::spawn(move || watch_provider_auth(&cli));
    }
    list.get_or_insert_default().extend(pods);
}

/// Claude workspaces that are up, with the Pod that holds the runtime lease.
/// Destroying, stopping and replacing a workspace all end that.
fn claude_pods(cli: &crate::Cli) -> Result<HashMap<String, String>> {
    let store = cli.store()?;
    let mut leases: HashMap<_, _> = store.active_runtime_leases()?.into_iter().collect();
    Ok(store
        .list(false)?
        .into_iter()
        .filter(|workspace| crate::is_claude(workspace) && has_running_pod(&workspace.phase))
        .filter_map(|workspace| leases.remove_entry(&workspace.id))
        .collect())
}

fn watch_provider_auth(cli: &crate::Cli) {
    let mut last_error = String::new();
    // Without its Lease this lifecycle does nothing more until it restarts.
    while cli.check_lifecycle_fence().is_ok() {
        match tell_if_back(cli) {
            Ok(true) => return,
            Ok(false) => {}
            Err(error) => {
                let error = format!("{error:#}");
                if error != last_error {
                    eprintln!("adm lifecycle: provider-auth's return is not told yet: {error}");
                    last_error = error;
                }
            }
        }
        thread::sleep(LOOK_AGAIN_AFTER);
    }
}

/// True once nobody is left to tell, and the list is closed.
fn tell_if_back(cli: &crate::Cli) -> Result<bool> {
    let seen = turned_away().clone().unwrap_or_default();
    let mut waiting = seen.clone();
    let up = claude_pods(cli)?;
    waiting.retain(|id, pod| up.get(id) == Some(pod));
    let back = !waiting.is_empty() && provider_auth_answers();
    let runners = if back {
        runners_of(cli, |workspace, pod| waiting.get(workspace) == Some(pod))?
    } else {
        Vec::new()
    };
    let nobody_left = {
        let mut list = turned_away();
        let entries = list.get_or_insert_default();
        // Only what was looked at: a next Pod may have been turned away since.
        entries
            .retain(|id, pod| seen.get(id) != Some(pod) || (!back && waiting.get(id) == Some(pod)));
        let nobody_left = entries.is_empty();
        if nobody_left {
            *list = None;
        }
        nobody_left
    };
    if back {
        let cli = cli.clone_for_lifecycle();
        // Told once off the list, so one turned away again is a new entry. Not
        // waited for: a slow runner must not hold up the next ones.
        thread::spawn(move || {
            let told = tell(&cli, &runners);
            eprintln!(
                "adm lifecycle: provider-auth is back; told {}",
                told.pushed.join(", ")
            );
        });
    }
    Ok(nobody_left)
}
