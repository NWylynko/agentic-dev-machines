//! agy's own screen (ADM-406): the real agy, in tmux session `agy` in the Pod. The
//! runner opens and ends it, in turns with the agy it drives itself
//! (packages/runner/src/agy-screen.ts); this side asks for it, attaches, and says
//! that it is still there (`image/adm-agy-screen`).

use crate::{
    Cli, runner, runtime_access,
    shell_sessions::{Connection, TerminalSettings, send_heartbeats},
    workspaces::{self, Workspace},
};
use anyhow::{Result, bail, ensure};
use std::{
    io::IsTerminal,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

/// The runner first lets agy finish starting, which has 60 s.
const OPEN_TIMEOUT: Duration = Duration::from_secs(90);
/// A screen that ends sooner than this may have failed to start.
const SHORT_VISIT: Duration = Duration::from_secs(15);

/// `adm NAME`.
pub fn open(cli: &Cli, workspace: &Workspace) -> Result<()> {
    ask_for_screen(cli, workspace).map_err(|error| explain(workspace, error))?;
    attach(cli, workspace)
}

/// `adm create`: an agent at work on its first task is no failure.
pub fn open_created(cli: &Cli, workspace: &Workspace) -> Result<()> {
    match ask_for_screen(cli, workspace) {
        Ok(()) => attach(cli, workspace),
        Err(error) if refusal_code(&error) == Some("AGENT_BUSY") => {
            let name = &workspace.name;
            eprintln!(
                "adm: {name} is working on its task; adm {name} opens agy's screen once it is done (adm status {name}, adm history {name})"
            );
            Ok(())
        }
        Err(error) => Err(explain(workspace, error)),
    }
}

fn ask_for_screen(cli: &Cli, workspace: &Workspace) -> Result<()> {
    workspaces::verify_ownership(cli, workspace)?;
    runtime_access::request_within(
        cli,
        workspace,
        "POST",
        &format!("/v1/workspaces/{}/screen", workspace.id),
        Some(&serde_json::json!({})),
        OPEN_TIMEOUT,
    )?;
    Ok(())
}

fn refusal_code(error: &anyhow::Error) -> Option<&str> {
    error
        .downcast_ref::<runner::Refusal>()
        .map(|refusal| refusal.code.as_str())
}

fn explain(workspace: &Workspace, error: anyhow::Error) -> anyhow::Error {
    // The runner's answer to a path it doesn't know.
    if refusal_code(&error) == Some("NOT_FOUND") {
        let name = &workspace.name;
        return anyhow::anyhow!(
            "{name} runs an older image, which can't open agy's own screen. Run adm update-workspace {name}, then adm {name}"
        );
    }
    error
}

fn attach(cli: &Cli, workspace: &Workspace) -> Result<()> {
    let name = &workspace.name;
    ensure!(
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        "agy's screen opens only in a terminal"
    );
    let connection = Connection {
        cli,
        workspace,
        tool: "adm-agy-screen",
    };
    let token = uuid::Uuid::new_v4().simple().to_string();
    let terminal = TerminalSettings::capture()?;
    eprintln!(
        "adm: opening agy's own screen in {name}. Ctrl-b d leaves it, and agy finishes what it is doing; Ctrl-C goes to agy."
    );
    let started = Instant::now();
    let stop = AtomicBool::new(false);
    let status = thread::scope(|scope| {
        let heartbeat = scope.spawn(|| send_heartbeats(&connection, &["beat", &token], &stop));
        let status = connection
            .exec(&["-it"], &["attach", &token])
            .and_then(|mut command| Ok(command.status()?));
        stop.store(true, Ordering::Relaxed);
        heartbeat.thread().unpark();
        status
    })?;
    terminal.restore();
    if started.elapsed() < SHORT_VISIT {
        let agent = runtime_access::request(
            cli,
            workspace,
            "GET",
            &format!("/v1/workspaces/{}", workspace.id),
            None,
        )?;
        if let Some(failure) = agent["screenError"].as_str() {
            bail!("{failure}");
        }
    }
    ensure!(
        status.success(),
        "the connection to agy's screen in {name} ended with {status}; adm {name} opens it again"
    );
    Ok(())
}
