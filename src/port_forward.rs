//! `adm port` (TASK-317). `kubectl port-forward` exits on the first
//! connection the Pod refuses ("lost connection to pod"), so a dev server
//! restart used to end the whole forward. Here `adm` owns the local listener,
//! bound once for the whole session (so `--lan` URLs stay valid), and puts a
//! supervised `kubectl port-forward` behind it on an ephemeral loopback port.
//! When kubectl exits (a refused connection, a Pod restart, a network drop),
//! `adm` says why on one line, checks that the workspace is still the one it
//! forwards to, and starts a new kubectl on a new ephemeral port; the fixed
//! port is never rebound. Connections that arrive meanwhile wait for it.
//!
//! Known limit: kubectl's teardown after a refused connection also drops the
//! other connections in flight through it. They all go to the same port, so
//! that is usually the same restarting server; one kubectl per connection
//! would avoid it at the cost of a kubectl start on every request.

use crate::Cli;
use crate::workspaces::Workspace;
use anyhow::{Context, Result};
use std::io::{BufRead, BufReader};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Child, Stdio};
use std::sync::{Arc, Condvar, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

/// How long a connection waits for a forward before it is dropped.
const CONNECTION_WAIT: Duration = Duration::from_secs(30);
/// How long kubectl gets to report where it forwards from.
const FORWARD_READY: Duration = Duration::from_secs(30);
const FIRST_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(8);
/// A forward that lived this long resets the backoff.
const HEALTHY_FORWARD: Duration = Duration::from_secs(10);

/// The loopback port of the running kubectl, and which kubectl it is.
#[derive(Default)]
struct Current {
    port: Option<u16>,
    generation: u64,
}

type Shared = Arc<(Mutex<Current>, Condvar)>;

pub struct Target<'a> {
    pub workspace: &'a Workspace,
    /// `deployment/workspace` or `deployment/docker`.
    pub resource: &'a str,
    pub remote_port: u16,
}

/// Serves `listener` until the workspace is gone. Returns only with the
/// reason it stopped.
pub fn serve(cli: &Cli, target: &Target, listener: TcpListener) -> Result<()> {
    let shared: Shared = Arc::default();
    {
        let shared = shared.clone();
        thread::spawn(move || {
            for client in listener.incoming().flatten() {
                let shared = shared.clone();
                thread::spawn(move || relay(client, &shared));
            }
        });
    }
    let mut backoff = FIRST_BACKOFF;
    loop {
        let started = Instant::now();
        let ended = run_forward(cli, target, &shared);
        let refused = matches!(&ended, Ok(ended) if ended.refused);
        match &ended {
            Ok(ended) if ended.refused => eprintln!(
                "adm: port: connection refused by port {} in the workspace (is anything listening there?); that request failed, reconnecting the forward",
                target.remote_port
            ),
            Ok(ended) => eprintln!(
                "adm: port: the forward to the workspace dropped ({}); reconnecting",
                ended.reason
            ),
            Err(error) => {
                eprintln!("adm: port: could not forward to the workspace ({error:#}); reconnecting")
            }
        }
        still_the_same_workspace(cli, target)?;
        // A refusal is the app's, not the stream's: reconnect at once, so the
        // first request after the server is back is served.
        if refused || started.elapsed() >= HEALTHY_FORWARD {
            backoff = FIRST_BACKOFF;
        }
        if !refused {
            thread::sleep(backoff);
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
    }
}

struct Ended {
    refused: bool,
    reason: String,
}

/// Runs one kubectl port-forward, published to the relays while it runs.
fn run_forward(cli: &Cli, target: &Target, shared: &Shared) -> Result<Ended> {
    let mut child = cli
        .kubectl_command()?
        .args([
            "port-forward",
            "-n",
            &target.workspace.namespace,
            target.resource,
            "--address",
            "127.0.0.1",
            &format!(":{}", target.remote_port),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("start kubectl port-forward")?;
    let stdout = child.stdout.take().context("read kubectl port-forward")?;
    let stderr = child.stderr.take().context("read kubectl port-forward")?;
    let (ready_tx, ready_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut ready = Some(ready_tx);
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            // "Forwarding from 127.0.0.1:PORT -> REMOTE"; then one
            // "Handling connection for REMOTE" per connection.
            if let Some(port) = line
                .strip_prefix("Forwarding from 127.0.0.1:")
                .and_then(|rest| rest.split_whitespace().next())
                .and_then(|port| port.parse::<u16>().ok())
                && let Some(ready) = ready.take()
            {
                let _ = ready.send(port);
            }
        }
    });
    let errors = thread::spawn(move || {
        let mut lines = Vec::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if lines.len() == 20 {
                lines.remove(0);
            }
            lines.push(line);
        }
        lines
    });
    let port = match ready_rx.recv_timeout(FORWARD_READY) {
        Ok(port) => port,
        Err(_) => {
            stop(&mut child);
            let lines = errors.join().unwrap_or_default();
            anyhow::bail!(
                "kubectl port-forward did not start: {}",
                last_reason(&lines).unwrap_or("no output".into())
            );
        }
    };
    publish(shared, Some(port));
    let status = child.wait();
    publish(shared, None);
    let lines = errors.join().unwrap_or_default();
    let refused = lines.iter().any(|line| line.contains("connection refused"));
    let reason = last_reason(&lines).unwrap_or_else(|| match status {
        Ok(status) => format!("kubectl port-forward exited with {status}"),
        Err(error) => format!("kubectl port-forward: {error}"),
    });
    Ok(Ended { refused, reason })
}

fn stop(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// kubectl's last line on stderr without its log prefix, e.g. `error: lost
/// connection to pod`.
fn last_reason(lines: &[String]) -> Option<String> {
    lines
        .iter()
        .rev()
        .map(|line| line.trim())
        .find(|line| !line.is_empty())
        .map(str::to_owned)
}

fn publish(shared: &Shared, port: Option<u16>) {
    let (current, changed) = &**shared;
    let mut current = current.lock().expect("port forward state");
    current.port = port;
    current.generation += 1;
    changed.notify_all();
}

/// Pipes one local connection through the current forward, waiting for one
/// while kubectl restarts. A forward that refuses the connection (it just
/// exited) is tried again on the next one.
fn relay(client: TcpStream, shared: &Shared) {
    let deadline = Instant::now() + CONNECTION_WAIT;
    let mut tried = None;
    loop {
        let (port, generation) = {
            let (current, changed) = &**shared;
            let mut current = current.lock().expect("port forward state");
            while current.port.is_none() || tried == Some(current.generation) {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return;
                }
                current = changed
                    .wait_timeout(current, left)
                    .expect("port forward state")
                    .0;
            }
            (current.port.expect("checked"), current.generation)
        };
        match TcpStream::connect(("127.0.0.1", port)) {
            Ok(upstream) => return splice(client, upstream),
            Err(_) => tried = Some(generation),
        }
    }
}

fn splice(client: TcpStream, upstream: TcpStream) {
    let (Ok(mut client_read), Ok(mut upstream_read)) = (client.try_clone(), upstream.try_clone())
    else {
        return;
    };
    let mut client_write = client;
    let mut upstream_write = upstream;
    let outbound = thread::spawn(move || {
        let _ = std::io::copy(&mut client_read, &mut upstream_write);
        let _ = upstream_write.shutdown(Shutdown::Write);
    });
    let _ = std::io::copy(&mut upstream_read, &mut client_write);
    let _ = client_write.shutdown(Shutdown::Write);
    let _ = outbound.join();
}

/// Ends the session when the workspace it forwards to is deleted (by its
/// immutable ID: a new workspace under the same name is another one). A
/// lifecycle that can't be asked doesn't end it.
fn still_the_same_workspace(cli: &Cli, target: &Target) -> Result<()> {
    let workspace = target.workspace;
    let workspaces = match cli.workspaces(true) {
        Ok(workspaces) => workspaces,
        Err(error) => {
            eprintln!(
                "adm: port: could not check workspace {} with the lifecycle ({error:#}); keeping the port and retrying",
                workspace.name
            );
            return Ok(());
        }
    };
    let current = workspaces.iter().find(|item| item.id == workspace.id);
    if current.is_some_and(|item| item.phase != "deleted" && item.phase != "deleting") {
        return Ok(());
    }
    let successor = workspaces.iter().find(|item| {
        item.name == workspace.name && item.id != workspace.id && item.phase != "deleted"
    });
    match successor {
        Some(successor) => anyhow::bail!(
            "workspace {} ({}) was deleted, so adm port stopped; {} is now workspace {}: run adm port {} {} again to forward to it",
            workspace.name,
            workspace.id,
            workspace.name,
            successor.id,
            workspace.name,
            target.remote_port
        ),
        None => anyhow::bail!(
            "workspace {} ({}) was deleted, so adm port stopped",
            workspace.name,
            workspace.id
        ),
    }
}
