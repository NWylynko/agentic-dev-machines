//! `adm mcp`: installation-wide MCP connectors. The cluster authority holds
//! each connector's OAuth grant; this command registers servers and drives the
//! browser sign-in. The authorization redirect arrives on a loopback port, or
//! is pasted from a browser on another device. Only the one-time code (never a
//! token) passes through the client.
use crate::Cli;
use anyhow::{Context, Result, bail, ensure};
use clap::Subcommand;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, IsTerminal, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;

#[derive(Subcommand)]
pub enum McpAction {
    /// Add a remote MCP server for new workspaces, then sign in to it in the browser.
    Add {
        name: String,
        url: String,
        /// Client ID of an OAuth app registered by hand with the server's
        /// authorization server (callback http://127.0.0.1/callback), for
        /// servers without automatic client registration such as GitHub's.
        /// The client secret is read from a hidden prompt, or stdin's first
        /// line when it is not a terminal.
        #[arg(long)]
        client_id: Option<String>,
        /// Give it only to workspaces created with --with-mcp NAME or --mcp,
        /// not to every new one.
        #[arg(long)]
        opt_in: bool,
        /// Ask for only this access when signing in, not for everything the
        /// server lists. Repeat it, or separate scopes with spaces. The
        /// connector keeps them for later sign-ins; changing them signs it out.
        #[arg(long)]
        scope: Vec<String>,
    },
    /// Choose whether new workspaces get a connector by default; existing ones keep theirs.
    Set {
        name: String,
        /// default: every new workspace gets it. opt-in: only one created with
        /// --with-mcp NAME or --mcp.
        #[arg(long, value_parser = ["default", "opt-in"])]
        access: String,
    },
    /// Sign in to an added connector again.
    Login { name: String },
    /// Sign out of a connector; every agent loses its tools.
    Logout { name: String },
    /// Remove a connector from every agent.
    Remove { name: String },
    /// List connectors, whether new workspaces get them, and their sign-in state.
    List {
        /// Print the connector records as JSON.
        #[arg(long)]
        json: bool,
    },
}

pub fn run(cli: &Cli, action: &McpAction) -> Result<()> {
    match action {
        McpAction::Add {
            name,
            url,
            client_id,
            opt_in,
            scope,
        } => {
            validate_connector_name(name)?;
            let mut body = json!({"name":name,"url":url});
            if let Some(client_id) = client_id {
                body["clientId"] = Value::String(client_id.clone());
                body["clientSecret"] = Value::String(read_client_secret(name)?);
            }
            if *opt_in {
                body["access"] = json!("opt-in");
            }
            if !scope.is_empty() {
                body["scope"] = Value::String(scope.join(" "));
            }
            let added = cli.request_lifecycle("POST", "/v1/connectors", Some(&body))?;
            println!(
                "Added MCP connector {name} ({}): {}",
                connector_access(&added)?,
                who_gets_it(name, connector_access(&added)?)
            );
            // A lifecycle from before --scope ignores it.
            ensure!(
                scope.is_empty() || added["scope"].is_string(),
                "this ADM installation can't limit a sign-in with --scope yet, so {name} was added but not signed in. Run `adm update`, then this command again"
            );
            sign_in(cli, name)
        }
        McpAction::Set { name, access } => {
            validate_connector_name(name)?;
            let connector = cli.request_lifecycle(
                "POST",
                &format!("/v1/connectors/{name}/access"),
                Some(&json!({"access":access})),
            )?;
            println!(
                "MCP connector {name} is now {access}: {}",
                who_gets_it(name, connector_access(&connector)?)
            );
            Ok(())
        }
        McpAction::Login { name } => {
            validate_connector_name(name)?;
            sign_in(cli, name)
        }
        McpAction::Logout { name } => {
            validate_connector_name(name)?;
            let answer =
                cli.request_lifecycle("POST", &format!("/v1/connectors/{name}/logout"), None)?;
            // What the connector's server left open (connector-revocation.ts).
            match answer["remains"].as_str() {
                Some(remains) => println!("Signed out of MCP connector {name}. {remains}"),
                None => {
                    println!("Signed out of MCP connector {name}; no ADM agent can use its tools.")
                }
            }
            Ok(())
        }
        McpAction::Remove { name } => {
            validate_connector_name(name)?;
            cli.request_lifecycle("DELETE", &format!("/v1/connectors/{name}"), None)?;
            println!("Removed MCP connector {name} from every ADM agent.");
            Ok(())
        }
        McpAction::List { json } => {
            let connectors = cli.request_lifecycle("GET", "/v1/connectors", None)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&connectors)?);
                return Ok(());
            }
            let items = connectors.as_array().cloned().unwrap_or_default();
            if items.is_empty() {
                println!("No MCP connectors. Add one with `adm mcp add NAME URL`.");
                return Ok(());
            }
            println!("{:<20} {:<9} {:<14} URL", "NAME", "ACCESS", "STATE");
            for item in &items {
                let name = item["name"].as_str().unwrap_or("?");
                let state = if item["signedIn"] == true {
                    "signed in"
                } else {
                    "needs sign-in"
                };
                println!(
                    "{name:<20} {:<9} {state:<14} {}",
                    connector_access(item)?,
                    item["url"].as_str().unwrap_or("")
                );
                if let Some(error) = item["error"].as_str() {
                    println!("  {name}: {error}; run `adm mcp login {name}`");
                }
            }
            Ok(())
        }
    }
}

fn connector_access(connector: &Value) -> Result<&str> {
    connector["access"]
        .as_str()
        .context("the lifecycle returned an MCP connector without its access")
}

/// Who a connector's access reaches. A workspace's list is fixed at create
/// (ADM-218), so a change never reaches one that has a list.
fn who_gets_it(name: &str, access: &str) -> String {
    let new = if access == "opt-in" {
        format!("new workspaces get it only with --with-mcp {name} or --mcp")
    } else {
        "new workspaces get it".to_owned()
    };
    format!(
        "{new}. Existing workspaces keep the connectors they were created with; only those created without a connector list (`all` in adm inspect NAME) get every connector."
    )
}

/// The OAuth app's client secret: a hidden prompt on a terminal, else the
/// first line of stdin. Empty is a public client.
fn read_client_secret(name: &str) -> Result<String> {
    let terminal = std::io::stdin().is_terminal();
    if terminal {
        print!("Client secret for {name} (empty for a public client): ");
        std::io::stdout().flush()?;
    }
    let echo = if terminal {
        Some(crate::provider_auth::SecretEcho::hide()?)
    } else {
        None
    };
    let mut line = String::new();
    let read = std::io::stdin().read_line(&mut line);
    drop(echo);
    if terminal {
        println!();
    }
    read.context("read the client secret")?;
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

pub(crate) fn validate_connector_name(name: &str) -> Result<()> {
    ensure!(
        name.len() <= 32
            && name.starts_with(|c: char| c.is_ascii_lowercase())
            && name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'),
        "connector names use 1-32 lowercase letters, digits or hyphens and start with a letter"
    );
    Ok(())
}

fn sign_in(cli: &Cli, name: &str) -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").context("listen for the sign-in redirect")?;
    let redirect = format!(
        "http://127.0.0.1:{}/callback",
        listener.local_addr()?.port()
    );
    let started = cli.request_lifecycle(
        "POST",
        &format!("/v1/connectors/{name}/sign-in"),
        Some(&json!({"redirectUrl":redirect})),
    )?;
    let authorization_url = started["authorizationUrl"]
        .as_str()
        .context("sign-in returned no authorization URL")?;
    let state = started["state"]
        .as_str()
        .context("sign-in returned no state")?;
    println!("Open this URL in your browser to sign in to {name}:\n{authorization_url}");
    std::io::stdout().flush()?;
    if std::io::stdin().is_terminal() && std::io::stdout().is_terminal() {
        open_browser(authorization_url);
    }
    let result = receive_sign_in(cli, name, listener, state);
    if result.is_err() {
        let _ = cli.request_lifecycle("DELETE", &format!("/v1/connectors/{name}/sign-in"), None);
    }
    let connector = result?;
    let tools = connector["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();
    println!(
        "Signed in to {name}. Its tools: {}",
        if tools.is_empty() {
            "none offered"
        } else {
            &tools
        }
    );
    Ok(())
}

const STALE_SIGN_IN: &str = "This sign-in link is stale. Use the newest one printed by adm.";

enum Arrival {
    Browser { stream: TcpStream, target: String },
    Failed(String),
    Pasted(String),
}

/// `state`, `error`, `code` and `iss` from a sign-in redirect. The loopback
/// listener and a pasted URL both use this, so a stale state or an error is
/// reported with the same message either way.
enum SignInRedirect {
    NotCallback,
    Stale,
    Failed(String),
    Ready { code: String, iss: Option<String> },
}

fn sign_in_redirect(url: &reqwest::Url, state: &str) -> SignInRedirect {
    if url.path() != "/callback" {
        return SignInRedirect::NotCallback;
    }
    let parameter = |key: &str| {
        url.query_pairs()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.into_owned())
    };
    if parameter("state").as_deref() != Some(state) {
        return SignInRedirect::Stale;
    }
    if let Some(error) = parameter("error") {
        let detail = parameter("error_description").unwrap_or_default();
        return SignInRedirect::Failed(format!("Sign-in failed: {error} {detail}"));
    }
    match parameter("code") {
        Some(code) => SignInRedirect::Ready {
            code,
            iss: parameter("iss"),
        },
        None => SignInRedirect::Failed("the sign-in redirect has no code".to_owned()),
    }
}

/// Wait until the browser hits the loopback callback or the user pastes that
/// same URL. The first one to arrive completes sign-in.
fn receive_sign_in(cli: &Cli, name: &str, listener: TcpListener, state: &str) -> Result<Value> {
    let (tx, rx) = mpsc::channel();
    let browser = tx.clone();
    thread::spawn(move || listen_for_browser_redirect(listener, browser));
    if stdin_accepts_pasted_redirect() {
        println!("Or paste the URL your browser ended up on:");
        std::io::stdout().flush()?;
        thread::spawn(move || read_pasted_redirect(tx));
    } else {
        drop(tx);
    }
    loop {
        match rx.recv().context("the sign-in listener closed")? {
            Arrival::Failed(message) => bail!("{message}"),
            Arrival::Browser { mut stream, target } => {
                let url = reqwest::Url::parse(&format!("http://127.0.0.1{target}"))
                    .context("parse the sign-in redirect")?;
                match sign_in_redirect(&url, state) {
                    SignInRedirect::NotCallback => respond(&mut stream, 404, "Not found")?,
                    SignInRedirect::Stale => respond(&mut stream, 400, STALE_SIGN_IN)?,
                    SignInRedirect::Failed(message) => {
                        respond(&mut stream, 400, &message)?;
                        bail!("{message}");
                    }
                    SignInRedirect::Ready { code, iss } => {
                        return match complete_sign_in(cli, name, state, &code, iss) {
                            Ok(connector) => {
                                respond(
                                    &mut stream,
                                    200,
                                    &format!("Signed in to {name}. You can close this tab."),
                                )?;
                                Ok(connector)
                            }
                            Err(error) => {
                                respond(&mut stream, 500, &format!("Sign-in failed: {error:#}"))?;
                                Err(error)
                            }
                        };
                    }
                }
            }
            Arrival::Pasted(line) => {
                let url = reqwest::Url::parse(line.trim()).context(
                    "could not parse the pasted sign-in URL; paste the full URL from the browser's address bar",
                )?;
                match sign_in_redirect(&url, state) {
                    SignInRedirect::NotCallback => {
                        bail!("the pasted URL is not the sign-in callback")
                    }
                    SignInRedirect::Stale => bail!("{STALE_SIGN_IN}"),
                    SignInRedirect::Failed(message) => bail!("{message}"),
                    SignInRedirect::Ready { code, iss } => {
                        return complete_sign_in(cli, name, state, &code, iss);
                    }
                }
            }
        }
    }
}

fn listen_for_browser_redirect(listener: TcpListener, tx: mpsc::Sender<Arrival>) {
    for stream in listener.incoming() {
        let stream = match stream {
            Ok(stream) => stream,
            Err(error) => {
                let _ = tx.send(Arrival::Failed(format!(
                    "accept the sign-in redirect: {error}"
                )));
                break;
            }
        };
        let target = match read_request_target(&stream) {
            Ok(target) => target,
            Err(error) => {
                let _ = tx.send(Arrival::Failed(format!("{error:#}")));
                break;
            }
        };
        if tx.send(Arrival::Browser { stream, target }).is_err() {
            break;
        }
    }
}

fn read_pasted_redirect(tx: mpsc::Sender<Arrival>) {
    let mut line = String::new();
    match std::io::stdin().read_line(&mut line) {
        Ok(0) => {}
        Ok(_) => {
            let _ = tx.send(Arrival::Pasted(line));
        }
        Err(error) => {
            let _ = tx.send(Arrival::Failed(format!(
                "read the pasted sign-in URL: {error}"
            )));
        }
    }
}

/// A terminal or a pipe can paste the redirect. Closed stdin (`/dev/null`)
/// stays on the loopback listener alone.
fn stdin_accepts_pasted_redirect() -> bool {
    if std::io::stdin().is_terminal() {
        return true;
    }
    let fd = std::io::stdin().as_raw_fd();
    // SAFETY: fstat only reads the kernel's stat for this already-open fd.
    unsafe {
        let mut stat = std::mem::zeroed::<libc::stat>();
        if libc::fstat(fd, &mut stat) != 0 {
            return false;
        }
        let kind = stat.st_mode & libc::S_IFMT;
        // A shell pipe is a FIFO. Node's stdio "pipe" (and the connector
        // test) is a socketpair. `/dev/null` is a character device.
        kind == libc::S_IFIFO || kind == libc::S_IFSOCK
    }
}

fn complete_sign_in(
    cli: &Cli,
    name: &str,
    state: &str,
    code: &str,
    iss: Option<String>,
) -> Result<Value> {
    let mut body = json!({"state": state, "code": code});
    if let Some(iss) = iss {
        body["iss"] = Value::String(iss);
    }
    cli.request_lifecycle(
        "POST",
        &format!("/v1/connectors/{name}/sign-in/complete"),
        Some(&body),
    )
}

fn read_request_target(stream: &TcpStream) -> Result<String> {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line)?;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header)? == 0 || header == "\r\n" || header == "\n" {
            break;
        }
    }
    let mut parts = line.split_whitespace();
    ensure!(
        parts.next() == Some("GET"),
        "unexpected sign-in redirect request"
    );
    Ok(parts.next().unwrap_or("/").to_owned())
}

fn respond(stream: &mut TcpStream, status: u16, text: &str) -> Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status} {}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
        if status == 200 { "OK" } else { "Error" },
        text.len()
    )?;
    Ok(())
}

fn open_browser(url: &str) {
    let opener = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let _ = Command::new(opener)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

// A workspace's MCP connectors (TASK-230, ADM-218). Its `connectors` list is
// fixed at create: exactly `--mcp a,b`, or else the connectors that are
// `default` at that moment plus any `--with-mcp`. An empty list is none. A
// workspace from before ADM-218 may have no list, which is every connector.
// The lifecycle enforces the list from the calling Pod's identity on the
// runtime catalog and token routes, so neither Pi nor Claude Code in the Pod
// can use or fetch a token for a connector it was not given.

/// Decides the connectors a create gets (`CreateIntent::admitted_connectors`)
/// and refuses one naming a connector the installation doesn't have.
/// Signed-out connectors count: they work once signed in.
pub(crate) fn admit_create_connectors(spec: &mut crate::lifecycle::CreateIntent) -> Result<()> {
    let chosen = installed_connectors().and_then(|installed| choose_connectors(spec, &installed));
    spec.admitted_connectors = Some(crate::templates::explain(spec.template.as_deref(), chosen)?);
    Ok(())
}

pub(crate) struct InstalledConnector {
    pub(crate) name: String,
    by_default: bool,
}

pub(crate) fn installed_connectors() -> Result<Vec<InstalledConnector>> {
    let (status, installed) = crate::provider_auth_routes::proxy_provider_auth(
        &reqwest::Method::GET,
        "/v1/connectors",
        b"",
    )?;
    ensure!(
        status == 200,
        "cannot read the installation's MCP connectors (provider auth answered {status}): {installed}"
    );
    let mut connectors = Vec::new();
    for connector in installed
        .as_array()
        .context("provider auth returned an invalid MCP connector list")?
    {
        let name = connector["name"]
            .as_str()
            .context("provider auth returned an MCP connector without a name")?;
        let by_default = match connector["access"].as_str() {
            Some("default") => true,
            Some("opt-in") => false,
            _ => bail!("provider auth returned MCP connector {name} without its access"),
        };
        connectors.push(InstalledConnector {
            name: name.to_owned(),
            by_default,
        });
    }
    Ok(connectors)
}

/// The connectors a create gets: exactly `--mcp`, or the default ones and
/// `--with-mcp`.
pub(crate) fn choose_connectors(
    spec: &crate::lifecycle::CreateIntent,
    installed: &[InstalledConnector],
) -> Result<Vec<String>> {
    ensure!(
        spec.connectors.is_none() || spec.with_connectors.is_none(),
        "--mcp names a workspace's MCP connectors exactly, so it can't be combined with --with-mcp"
    );
    let known: Vec<&str> = installed.iter().map(|c| c.name.as_str()).collect();
    for (option, names) in [
        ("--mcp", &spec.connectors),
        ("--with-mcp", &spec.with_connectors),
    ] {
        require_known_connectors(option, names.as_deref().unwrap_or_default(), &known)?;
    }
    Ok(match &spec.connectors {
        Some(exactly) => exactly.clone(),
        None => {
            let mut defaults: Vec<String> = installed
                .iter()
                .filter(|connector| connector.by_default)
                .map(|connector| connector.name.clone())
                .collect();
            for name in spec.with_connectors.iter().flatten() {
                if !defaults.contains(name) {
                    defaults.push(name.clone());
                }
            }
            defaults
        }
    })
}

pub(crate) fn require_known_connectors(
    option: &str,
    names: &[String],
    known: &[&str],
) -> Result<()> {
    for (index, name) in names.iter().enumerate() {
        validate_connector_name(name)
            .with_context(|| format!("invalid MCP connector name {name:?} in {option}"))?;
        ensure!(
            !names[..index].contains(name),
            "MCP connector {name} is named twice in {option}"
        );
        if !known.contains(&name.as_str()) {
            if known.is_empty() {
                bail!(
                    "unknown MCP connector {name} in {option}: this installation has no MCP connectors; add one with adm mcp add NAME URL"
                );
            }
            bail!(
                "unknown MCP connector {name} in {option}; this installation's connectors are: {} (adm mcp list)",
                known.join(", ")
            );
        }
    }
    Ok(())
}

/// The runtime catalog as the calling workspace may see it: only its own
/// connectors, when it has a list.
pub(crate) fn restrict_runtime_catalog(
    connectors: &Option<Vec<String>>,
    (status, catalog): (u16, Value),
) -> Result<(u16, Value)> {
    let (Some(connectors), 200) = (connectors, status) else {
        return Ok((status, catalog));
    };
    let Value::Array(entries) = catalog else {
        bail!("provider auth returned an invalid MCP connector catalog");
    };
    Ok((
        status,
        Value::Array(
            entries
                .into_iter()
                .filter(|entry| {
                    entry["name"]
                        .as_str()
                        .is_some_and(|name| connectors.iter().any(|allowed| allowed == name))
                })
                .collect(),
        ),
    ))
}

/// Refuses a token request for a connector the calling workspace wasn't given,
/// before provider auth is asked.
pub(crate) fn require_runtime_connector(connectors: &[String], name: &str) -> Result<()> {
    ensure!(
        connectors.iter().any(|allowed| allowed == name),
        "MCP connector {name} is not one of this workspace's connectors ({}; adm create --mcp or --with-mcp)",
        if connectors.is_empty() {
            "none".to_owned()
        } else {
            connectors.join(", ")
        }
    );
    Ok(())
}
