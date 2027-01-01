mod support;
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    os::unix::fs::{PermissionsExt, symlink},
    os::unix::net::UnixListener,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};
use support::{COMMAND_ENDED, adm_command, join_fake_server, without_host_adm_environment};
use tempfile::TempDir;

struct TestFixture {
    root: TempDir,
    lifecycle: std::process::Child,
    runner_port: u16,
    runner: Option<std::thread::JoinHandle<()>>,
}

impl TestFixture {
    fn path(&self) -> &Path {
        self.root.path()
    }
}

impl Drop for TestFixture {
    fn drop(&mut self) {
        let _ = self.lifecycle.kill();
        let _ = self.lifecycle.wait();
        let _ = reqwest::blocking::get(format!("http://127.0.0.1:{}/shutdown", self.runner_port));
        if let Some(runner) = self.runner.take() {
            let _ = runner.join();
        }
    }
}

#[test]
fn prompt_omits_absent_request_id_and_preserves_explicit_id_deduplication() {
    let output = without_host_adm_environment(&mut Command::new("node"))
        .arg("tests/bot-prompt.test.mjs")
        .arg(env!("CARGO_BIN_EXE_adm"))
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("run CLI-to-runner prompt scenario");
    assert!(
        output.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

// ADM-188: --conversation takes only clear or continue, and --clear is its
// shorthand; both fail in argument parsing, before any cluster call.
#[test]
fn prompt_conversation_takes_only_clear_or_continue() {
    let root = tempfile::tempdir().unwrap();
    for (arguments, expected) in [
        (
            &["prompt", "agent", "hi", "--conversation", "bogus"][..],
            "invalid value 'bogus' for '--conversation <CHOICE>'",
        ),
        (
            &[
                "prompt",
                "agent",
                "hi",
                "--clear",
                "--conversation",
                "continue",
            ][..],
            "cannot be used with",
        ),
    ] {
        let output = adm(root.path(), arguments);
        assert_eq!(output.status.code(), Some(2), "{arguments:?}: {output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(expected), "{arguments:?}: {stderr}");
    }
}

fn adm(root: &Path, arguments: &[&str]) -> Output {
    adm_from(root, None, arguments)
}

fn adm_from(root: &Path, current_dir: Option<&Path>, arguments: &[&str]) -> Output {
    adm_in(root, current_dir, arguments)
        .output()
        .expect("run public CLI")
}

fn adm_in(root: &Path, current_dir: Option<&Path>, arguments: &[&str]) -> Command {
    let mut command = adm_command();
    let mut kubectl = root.join("kubectl");
    if !kubectl.exists() {
        kubectl = support::cluster_addresses_kubectl(&root.join("no-cluster"));
    }
    let herdr_bin = root.join("herdr-bin");
    let fixture_path = format!(
        "{}:{}",
        herdr_bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );
    command
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("PATH", fixture_path)
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(kubectl)
        // Public CLI fixtures must not contact a host or shared runner.
        .args(["--runner-url"])
        .arg(
            fs::read_to_string(root.join("runner-url"))
                .unwrap_or_else(|_| "http://127.0.0.1:1".into()),
        );
    if let Some(current_dir) = current_dir {
        command.current_dir(current_dir);
    }
    configure_lifecycle(&mut command, root);
    command.args(arguments);
    command
}

fn configure_lifecycle(command: &mut Command, root: &Path) {
    let url = root.join("lifecycle-url");
    if url.exists() {
        command
            .arg("--lifecycle-url")
            .arg(fs::read_to_string(url).unwrap())
            .arg("--lifecycle-token-file")
            .arg(root.join("lifecycle-token"));
    }
}

fn interactive_cli(
    root: &Path,
    project: &Path,
    arguments: &[&str],
) -> (std::process::ExitStatus, String) {
    use std::os::fd::{FromRawFd, RawFd};

    let mut master: RawFd = -1;
    let mut slave: RawFd = -1;
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
            )
        },
        0,
        "open a PTY for the public CLI"
    );
    let master = unsafe { fs::File::from_raw_fd(master) };
    let slave = unsafe { fs::File::from_raw_fd(slave) };
    let node_path = root.join("node-bin");
    let path = format!(
        "{}:{}:{}",
        node_path.display(),
        root.join("herdr-bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("ADM_ATTACH_TEST_ROOT", root)
        .env("ADM_SHELL_HEARTBEAT_SECONDS", "1")
        .env("PATH", path)
        .arg("--project-dir")
        .arg(project)
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .args(["--runner-url"])
        .arg(fs::read_to_string(root.join("runner-url")).unwrap());
    // Global options go first: everything after `adm NAME` is NAME's.
    configure_lifecycle(&mut command, root);
    command
        .args(arguments)
        .stdin(Stdio::from(slave.try_clone().unwrap()))
        .stdout(Stdio::from(slave))
        .stderr(Stdio::piped());
    let mut child = command.spawn().expect("start interactive public CLI");
    // A person pressing Enter at every question interactive `adm create` asks
    // takes every default (TASK-255); other commands never read these.
    (&master).write_all(&[b'\r'; 8]).unwrap();
    let status = child.wait().unwrap();
    let mut stderr = String::new();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    drop(master);
    (status, stderr)
}

fn install_terminal_fixture(root: &Path) -> PathBuf {
    fs::write(root.join("attach-fixture"), "enable runtime Pod identity").unwrap();
    let project = root.join("installed-adm");
    fs::create_dir_all(project.join("runtime")).unwrap();
    fs::write(project.join("runtime/terminal.mjs"), "").unwrap();
    let node = root.join("node-bin/node");
    fs::create_dir_all(node.parent().unwrap()).unwrap();
    fs::write(
        &node,
        "#!/usr/bin/env python3\nimport json, os, pathlib, sys\nroot=pathlib.Path(os.environ['ADM_ATTACH_TEST_ROOT'])\nwith (root/'attach-invocations.jsonl').open('a') as log: log.write(json.dumps(sys.argv[1:])+'\\n')\nidentity=pathlib.Path(sys.argv[sys.argv.index('--identity-file')+1])\n(root/'attach-identity.json').write_text(identity.read_text())\nsys.exit(7 if (root/'fail-terminal').exists() else 0)\n",
    )
    .unwrap();
    let mut permissions = fs::metadata(&node).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(node, permissions).unwrap();
    project
}

/// `upstreams` is the fake github.com: `POST /v1/repos/create` makes an empty
/// bare repository there (TASK-117).
fn start_runner_stub(upstreams: PathBuf) -> (String, u16, std::thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            let header_end = loop {
                let count = stream.read(&mut chunk).unwrap();
                if count == 0 {
                    break None;
                }
                request.extend_from_slice(&chunk[..count]);
                if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                    break Some(end + 4);
                }
            };
            let Some(header_end) = header_end else {
                continue;
            };
            let headers = String::from_utf8_lossy(&request[..header_end]).into_owned();
            let content_length = headers
                .lines()
                .find_map(|line| {
                    line.to_ascii_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            while request.len() < header_end + content_length {
                let count = stream.read(&mut chunk).unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
            }
            let first_line = headers.lines().next().unwrap_or("");
            if first_line.starts_with("GET /shutdown ") {
                break;
            }
            // This stub doubles as the provider-auth authority: it answers the
            // GitHub reachability check the lifecycle runs when a repository is
            // registered (TASK-112). Names ending in /unreachable are refused.
            let runtime_status_of = first_line
                .strip_prefix("GET /v1/workspaces/")
                .and_then(|rest| rest.split_once("/runtime-status "))
                .map(|(id, _)| id.to_owned());
            let (status, body) = if let Some(id) = runtime_status_of {
                // The lifecycle reads every Pod's runtime status here: a test
                // writes `runtime-status-ID.json` to play that workspace's runner.
                match fs::read_to_string(
                    upstreams
                        .parent()
                        .unwrap()
                        .join(format!("runtime-status-{id}.json")),
                ) {
                    Ok(report) => ("200 OK", report),
                    Err(_) => (
                        "503 Service Unavailable",
                        r#"{"error":{"code":"RUNTIME_STARTING","message":"this test runs no runner in the workspace"}}"#
                            .to_owned(),
                    ),
                }
            } else if first_line.starts_with("POST /v1/workspaces/")
                && first_line.contains("/screen ")
            {
                // An agy workspace's runner opens agy's screen (ADM-406).
                assert!(headers.contains("Bearer fixture-pod-identity"), "{headers}");
                let root = upstreams.parent().unwrap();
                let request = first_line.rsplit_once(' ').unwrap().0;
                let mut requests = fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(root.join("screen-requests"))
                    .unwrap();
                writeln!(requests, "{request}").unwrap();
                let answer: Value = fs::read(root.join("screen-answer.json"))
                    .map(|answer| serde_json::from_slice(&answer).unwrap())
                    .unwrap_or(json!({"status": "200 OK", "body": {"opened": true}}));
                let status = match answer["status"].as_str().unwrap() {
                    "200 OK" => "200 OK",
                    "404 Not Found" => "404 Not Found",
                    _ => "409 Conflict",
                };
                (status, answer["body"].to_string())
            } else if first_line.starts_with("GET /v1/workspaces/")
                && upstreams
                    .parent()
                    .unwrap()
                    .join("workspace-answer.json")
                    .exists()
            {
                let answer = upstreams.parent().unwrap().join("workspace-answer.json");
                ("200 OK", fs::read_to_string(answer).unwrap())
            } else if first_line.starts_with("GET /health ") {
                ("200 OK", r#"{"status":"ok"}"#.to_owned())
            } else if first_line.starts_with("GET /v1/provider-auth/providers ") {
                // Claude Code and agy are logged in, so `--harness claude` and `--harness agy` are admitted.
                (
                    "200 OK",
                    r#"[{"provider":"claude","name":"Claude Code","authTypes":["oauth"],"status":"authenticated"},{"provider":"agy","name":"Antigravity","authTypes":["oauth"],"status":"authenticated"}]"#
                        .to_owned(),
                )
            } else if first_line.starts_with("GET /v1/connectors ") {
                // Two installation MCP connectors (TASK-230).
                ("200 OK", r#"[{"name":"a","access":"default","url":"https://a.example/mcp"},{"name":"b","access":"default","url":"https://b.example/mcp"}]"#.to_owned())
            } else if first_line.starts_with("GET /v1/runtime/repos/token ") {
                // Not logged in: shared bases clone public repositories.
                (
                    "409 Conflict",
                    r#"{"error":{"code":"GITHUB_NOT_LOGGED_IN","message":"not logged in"}}"#
                        .to_owned(),
                )
            } else if first_line.starts_with("POST /v1/repos/create ") {
                let request_body: Value =
                    serde_json::from_slice(&request[header_end..]).unwrap_or(Value::Null);
                let repo = request_body["repo"].as_str().unwrap_or("").to_owned();
                let bare = upstreams.join(format!("{repo}.git"));
                if bare.exists() {
                    (
                        "409 Conflict",
                        serde_json::json!({"error":{"code":"REPOSITORY_EXISTS","message":format!("{repo} already exists on GitHub; use --repo {repo} to open it")}}).to_string(),
                    )
                } else {
                    fs::create_dir_all(&bare).unwrap();
                    let status = Command::new("git")
                        // GitHub makes the first branch pushed the default.
                        .args(["init", "--bare", "--quiet", "--initial-branch=main"])
                        .arg(&bare)
                        .status()
                        .unwrap();
                    assert!(status.success());
                    (
                        "200 OK",
                        serde_json::json!({"repo":repo,"account":"nwylynko"}).to_string(),
                    )
                }
            } else if first_line.starts_with("POST /v1/repos/check ") {
                let request_body: Value =
                    serde_json::from_slice(&request[header_end..]).unwrap_or(Value::Null);
                let repo = request_body["repo"].as_str().unwrap_or("").to_owned();
                if repo.ends_with("/unreachable") {
                    (
                        "404 Not Found",
                        serde_json::json!({"error":{"code":"REPOSITORY_NOT_REACHABLE","message":format!("{repo} is not reachable with the GitHub login (account nwylynko): Not Found")}}).to_string(),
                    )
                } else {
                    (
                        "200 OK",
                        serde_json::json!({"repo":repo,"ref":request_body["ref"].as_str().unwrap_or("trunk")}).to_string(),
                    )
                }
            } else {
                ("200 OK", r#"{"ok":true}"#.to_owned())
            };
            write!(stream, "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", body.len(), body).unwrap();
        }
    });
    (format!("http://127.0.0.1:{port}"), port, server)
}

#[test]
fn all_top_level_help_entry_points_are_grouped_offline_and_preserve_command_help() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("config/adm")).unwrap();
    fs::write(root.path().join("config/adm/config.json"), "not json").unwrap();
    let state_dir = root.path().join("state");
    let state_dir = state_dir.to_str().unwrap();
    let run = |args: &[&str], isolated: bool| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .env("XDG_DATA_HOME", root.path().join("data"))
            .args(if isolated {
                vec![
                    "--state-dir",
                    state_dir,
                    "--kubectl",
                    "/missing/kubectl",
                    "--runner-url",
                    "http://127.0.0.1:1",
                ]
            } else {
                vec![]
            })
            .args(args)
            .output()
            .unwrap()
    };
    let outputs = [
        run(&[], false),
        run(&["help"], true),
        run(&["--help"], true),
    ];
    for output in &outputs {
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let help = String::from_utf8(outputs[0].stdout.clone()).unwrap();
    assert!(help.contains("Workspace use:"), "{help}");
    assert!(help.contains("ADM management:"), "{help}");
    for command in [
        "create",
        "list",
        "status",
        "inspect",
        "destroy",
        "reconnect",
        "attach",
        "shell",
        "shells",
        "exec",
        "port",
        "prompt",
        "abort",
        "clear",
        "history",
        "loops",
        "browser",
        "manifest",
        "setup",
        "update",
        "connect",
        "login",
        "logout",
        "mcp",
        "repos",
        "agents-file",
        "start",
        "serve",
        "lifecycle-serve",
        "lifecycle-forward",
        "stop",
        "doctor",
        "storage",
        "nodes",
        "images",
        "system-log",
        "herdr",
        "completions",
        "help",
    ] {
        assert_eq!(help.matches(&format!("  {command} ")).count(), 1, "{help}");
    }
    assert_eq!(String::from_utf8(outputs[1].stdout.clone()).unwrap(), help);
    assert_eq!(String::from_utf8(outputs[2].stdout.clone()).unwrap(), help);
    assert!(!root.path().join("data/adm").exists());
    assert!(!root.path().join("state").exists());
    assert!(run(&["help", "create"], true).status.success());
    assert!(run(&["create", "--help"], true).status.success());
    assert!(run(&["herdr", "--help"], true).status.success());
    // An unknown word is `adm NAME` (TASK-255): it looks for that agent.
    assert!(help.contains("  NAME "), "{help}");
    assert!(!help.contains("  claude "), "{help}");
    assert_eq!(run(&["missing-command"], true).status.code(), Some(1));
    assert_eq!(run(&["list", "--bad-flag"], true).status.code(), Some(2));
}

#[test]
fn zsh_completions_are_generated_offline() {
    let root = tempfile::tempdir().unwrap();
    let output = adm_command()
        .env("ADM_STATE_DIR", root.path().join("state"))
        .args(["completions", "zsh"])
        .output()
        .expect("generate completions through the public CLI");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let script = String::from_utf8(output.stdout).unwrap();
    assert!(script.contains("_adm"));
    assert!(script.contains("lifecycle-serve"));
}

fn adm_with_runner(root: &Path, runner_url: &str, arguments: &[&str]) -> Output {
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.join("config"))
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .arg("--runner-url")
        .arg(runner_url)
        .args(arguments);
    configure_lifecycle(&mut command, root);
    command
        .output()
        .expect("run public CLI with runner fixture")
}

fn adm_in_herdr(root: &Path, arguments: &[&str], socket: &Path) -> Output {
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", socket)
        .env("ADM_HERDR_INITIAL_PANE", "local")
        .env(
            "PATH",
            format!(
                "{}:{}",
                root.join("herdr-bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"));
    configure_lifecycle(&mut command, root);
    command
        .args(arguments)
        .output()
        .expect("run CLI in fixture Herdr session")
}

/// A fake Herdr on `socket`, answering whatever `script` accepts, for a command
/// that connects to it. Start it, run the command, then `finish` with the
/// command's output: that ends an `accept` the command never answered, so a
/// command that fails early fails the test with its own error instead of
/// leaving it waiting forever (ADM-228).
struct FakeHerdr<T> {
    socket: PathBuf,
    server: std::thread::JoinHandle<T>,
}

/// The connections a fake Herdr's script takes, each with its first request.
struct HerdrListener(UnixListener);

impl HerdrListener {
    fn accept(&self) -> (std::io::BufReader<std::os::unix::net::UnixStream>, Value) {
        use std::io::BufRead;
        let (stream, _) = self.0.accept().unwrap();
        let mut reader = std::io::BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert!(
            line.trim_end() != COMMAND_ENDED,
            "the command never sent the request the fake Herdr waits for"
        );
        let request = serde_json::from_str(&line)
            .unwrap_or_else(|error| panic!("not a Herdr request ({error}): {line:?}"));
        (reader, request)
    }
}

impl<T: Send + 'static> FakeHerdr<T> {
    fn start(socket: &Path, script: impl FnOnce(HerdrListener) -> T + Send + 'static) -> Self {
        let listener = HerdrListener(UnixListener::bind(socket).unwrap());
        Self {
            socket: socket.to_owned(),
            server: std::thread::spawn(move || script(listener)),
        }
    }

    /// The script's result, once the command it served has ended with `output`.
    fn finish(self, output: &Output) -> T {
        // Refused when the script is done and its listener is gone.
        if let Ok(mut stream) = std::os::unix::net::UnixStream::connect(&self.socket) {
            let _ = writeln!(stream, "{COMMAND_ENDED}");
        }
        join_fake_server("fake Herdr", self.server, output)
    }
}

fn adm_in_herdr_with_input(root: &Path, arguments: &[&str], input: &str, socket: &Path) -> Output {
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", socket)
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"));
    configure_lifecycle(&mut command, root);
    command
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().expect("run CLI in fixture Herdr session");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    child
        .wait_with_output()
        .expect("wait for fixture Herdr CLI")
}

fn assert_ok(output: Output) -> Value {
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("JSON response")
}

fn fixture() -> TestFixture {
    fixture_with_runner(None)
}

fn fixture_with_runner(runner_override: Option<&str>) -> TestFixture {
    let root = tempfile::tempdir().unwrap();
    let herdr_bin = root.path().join("herdr-bin");
    fs::create_dir_all(&herdr_bin).unwrap();
    let herdr = herdr_bin.join("herdr");
    fs::write(
        &herdr,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$(dirname \"$0\")/calls\"\nif [ \"$1 $2\" = 'server reload-config' ]; then\n  if [ -f \"$(dirname \"$0\")/fail-reload\" ]; then echo 'error: herdr server is not running' >&2; exit 1; fi\n  cp \"$XDG_CONFIG_HOME/herdr/config.toml\" \"$(dirname \"$0\")/live-config.toml\"\n  printf '{\"id\":\"cli:server:reload-config\",\"result\":{\"diagnostics\":[],\"status\":\"applied\",\"type\":\"config_reload\"}}\\n'\n  exit 0\nfi\nif [ \"$2\" = rename ] && [ -f \"$(dirname \"$0\")/fail-rename\" ]; then exit 1; fi\nprintf '{\"result\":{\"workspace\":{\"workspace_id\":\"%s\"}}}\\n' \"$3\"\n",
    )
    .unwrap();
    let mut permissions = fs::metadata(&herdr).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&herdr, permissions).unwrap();
    let (default_runner_url, runner_port, runner) =
        start_runner_stub(root.path().join("upstreams"));
    let runner_url = runner_override.unwrap_or(&default_runner_url);
    fs::write(root.path().join("runner-url"), runner_url).unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(root.path().join("offline-token"), "fixture-token\n").unwrap();
    support::write_python_kubectl(
        &kubectl,
        r##"#!/usr/bin/env python3
import fcntl, json, os, pathlib, sys
path = pathlib.Path(__file__).parent / 'cluster.json'
# The lifecycle renews its Lease while other calls run, and every call reads
# cluster.json, so files are replaced whole: a half-written one would fail the
# renewal, and the lifecycle would give up its Lease (ADM-224).
def put(path, text):
    scratch=path.with_name(path.name+'.'+str(os.getpid())+'.tmp')
    scratch.write_text(text); os.replace(scratch, path)
def update_state(change):
    with open(pathlib.Path(__file__).parent / 'cluster.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(path.read_text()) if path.exists() else {}
        change(state); put(path, json.dumps(state))
state = json.loads(path.read_text()) if path.exists() else {}
args = sys.argv[1:]
args = [arg for arg in args if not arg.startswith('--request-timeout=')]
if args[:2] == ['get','pods']:
    with open(pathlib.Path(__file__).parent / 'kubectl-pod-calls', 'a') as calls: calls.write(json.dumps(args)+'\n')
# The caller's PID tells the lifecycle fixture's own calls (Lease renewals
# every 5 s) from those of the adm command under test.
with open(pathlib.Path(__file__).parent / 'kubectl-all-calls', 'a') as calls: calls.write(json.dumps({'caller':os.getppid(),'args':args})+'\n')
# Nodes with no allocatable: the lifecycle's size check (TASK-310) has nothing to judge by.
# A test may give nodes, the Pods on them and their metrics (ADM-173).
# The cluster's own addresses, which workspaces are kept from (ADM-161).
if args[:2] == ['get','nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services']:
    print((pathlib.Path(__file__).parent / 'cluster-addresses.json').read_text()); sys.exit(0)
for resource, name in [('nodes','nodes.json'),('nodes.metrics.k8s.io','node-metrics.json'),('pods','node-pods.json')]:
    given = pathlib.Path(__file__).parent / name
    if args[:2] == ['get',resource] and given.exists() and (resource != 'pods' or '-A' in args):
        print(given.read_text()); sys.exit(0)
if args[:2] == ['get','nodes.metrics.k8s.io']:
    print('error: the server doesn\'t have a resource type "nodes"',file=sys.stderr); sys.exit(1)
if args[:2] == ['get','nodes']:
    print(json.dumps({'kind':'NodeList','items':[]})); sys.exit(0)
def wait_for_release(stage):
    if not (pathlib.Path(__file__).parent / ('delay-'+stage)).exists(): return
    entered=pathlib.Path(__file__).parent / ('entered-'+stage)
    release=pathlib.Path(__file__).parent / ('release-'+stage)
    if release.exists(): return
    entered.write_text('waiting')
    while not release.exists():
        __import__('time').sleep(0.01)
if args[:2] == ['get','pods'] and '-n' in args:
    ready = (pathlib.Path(__file__).parent / 'ready-pod').exists()
    init_waiting = (pathlib.Path(__file__).parent / 'init-waiting').exists()
    condition = {'type':'Ready','status':'True' if ready else 'False','reason':'ContainersNotReady'}
    status = {'phase':'Running','conditions':[condition], 'containerStatuses':[{'name':'dev','ready':ready}]}
    if init_waiting:
        status['initContainerStatuses']=[{'name':'setup','ready':False,'state':{'waiting':{'reason':'ImagePullBackOff','message':'could not pull setup image'}}}]
    spec = {'nodeName':'node-a'}
    if (pathlib.Path(__file__).parent / 'unschedulable-pod').exists():
        spec = {}
        status = {'phase':'Pending','conditions':[{'type':'PodScheduled','status':'False','reason':'Unschedulable','message':'0/3 nodes are available: 3 Insufficient cpu.'}]}
    print(json.dumps({'items':[{'metadata':{'name':'workspace-123'},'spec':spec,'status':status}]}))
elif args[:2] == ['get','pods']:
    items=[]
    attach_fixture=pathlib.Path(__file__).parent.joinpath('attach-fixture').exists()
    for namespace, resource in state.items():
        workspace_id=resource['metadata'].get('labels',{}).get('adm.dev/workspace-id')
        failed = (pathlib.Path(__file__).parent / 'failed-pod').exists()
        metadata={'name':'workspace-pod','namespace':namespace,'labels':{'app.kubernetes.io/managed-by':'adm','adm.dev/workspace-id':workspace_id}}
        spec={'nodeName':'node-a'}
        status={'phase':'Failed' if failed else 'Running','message':'workspace process exited unexpectedly' if failed else None,'containerStatuses':[{'ready':not failed,'state':{'terminated':{'reason':'Error'}} if failed else {'running':{}}}]}
        if attach_fixture:
            metadata['uid']='8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a'
            spec['serviceAccountName']='adm-runtime'
            status.update({'podIP':'127.0.0.1','conditions':[{'type':'Ready','status':'True'}],'containerStatuses':[{'name':'dev','ready':True,'state':{'running':{}}}]})
        # The Pod's containers as a test writes them (ADM-314).
        containers=pathlib.Path(__file__).parent / 'pod-containers.json'
        if containers.exists():
            status['containerStatuses']=json.loads(containers.read_text())
        if pathlib.Path(__file__).parent.joinpath('runtime-status-'+str(workspace_id)+'.json').exists():
            # A runner answers this Pod's runtime status (TASK-161).
            status['podIP']='127.0.0.1'
        items.append({'kind':'Pod','metadata':metadata,'spec':spec,'status':status})
    print(json.dumps({'kind':'PodList','items':items}))
elif args[:2] == ['get','pod']:
    namespace=args[args.index('-n')+1]
    workspace_id=state[namespace]['metadata']['labels']['adm.dev/workspace-id']
    print(json.dumps({'metadata':{'name':args[2],'namespace':namespace,'uid':'8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a','labels':{'app.kubernetes.io/managed-by':'adm','adm.dev/workspace-id':workspace_id}},'spec':{'serviceAccountName':'adm-runtime'},'status':{'phase':'Running','conditions':[{'type':'Ready','status':'True'}]}}))
# No Kueue in this cluster (ADM-184): coding agents start straight away.
elif args[:2] == ['get','clusterqueues.kueue.x-k8s.io']:
    print('error: the server doesn\'t have a resource type "clusterqueues"',file=sys.stderr); sys.exit(1)
elif args[:3] == ['get','storageclass','adm-scratch']:
    # Its provisioner says whether ADM runs with Longhorn (ADM-295).
    # The read must have a time limit: a hanging API can't hold up a create.
    if not any(arg.startswith('--request-timeout=') for arg in sys.argv): sys.exit('no time limit')
    answer=pathlib.Path(__file__).parent / 'scratch-class'
    text=answer.read_text() if answer.exists() else '{"provisioner":"driver.longhorn.io"}'
    if not text.startswith('{'): print(text,file=sys.stderr);sys.exit(1)
    print(text)
elif args[:2] == ['get', 'storageclass']:
    if (pathlib.Path(__file__).parent / 'missing-storage').exists():
        print('Error from server (NotFound): storageclass adm-replicated not found',file=sys.stderr);sys.exit(1)
    print(json.dumps({'provisioner':'driver.longhorn.io','metadata':{'name':args[2]}}))
elif args[:2] == ['get','networkpolicies']:
    print('{"items":[]}')
elif args[:2] == ['get','nodes.longhorn.io']:
    # Three nodes with room: create checks Longhorn's 85% line first (TASK-87).
    nodes=pathlib.Path(__file__).parent / 'longhorn-nodes.json'
    print(nodes.read_text() if nodes.exists() else json.dumps({'items':[{'metadata':{'name':'node-'+str(i)},'status':{'diskStatus':{'d':{'storageMaximum':100*2**30,'storageAvailable':80*2**30}}}} for i in range(3)]}))
elif args[:2] == ['get','replicas.longhorn.io']:
    replicas=pathlib.Path(__file__).parent / 'longhorn-replicas.json'
    print(replicas.read_text() if replicas.exists() else json.dumps({'items':[]}))
elif args[:2] == ['get','--raw'] and args[2].startswith('/apis/metrics.k8s.io/v1beta1/pods?'):
    metrics=pathlib.Path(__file__).parent / 'pod-metrics.json'
    if (pathlib.Path(__file__).parent / 'no-metrics-server').exists():
        print('Error from server (NotFound): the server could not find the requested resource',file=sys.stderr); sys.exit(1)
    print(metrics.read_text() if metrics.exists() else json.dumps({'items':[]}))
elif args[:2] == ['get','--raw'] and args[2].endswith('/proxy/stats/summary'):
    images=pathlib.Path(__file__).parent / 'node-images.json'
    node=args[2].split('/')[4]
    sizes=json.loads(images.read_text()) if images.exists() else {}
    if node not in sizes: print('Error from server (ServiceUnavailable): node '+node+' unreachable',file=sys.stderr);sys.exit(1)
    print(json.dumps({'node':{'runtime':{'imageFs':{'usedBytes':sizes[node]}}}}))
elif args[:2] == ['get','volumes.longhorn.io']:
    volumes=pathlib.Path(__file__).parent / 'longhorn-volumes.json'
    print(volumes.read_text() if volumes.exists() else json.dumps({'items':[]}))
elif args[:3] == ['get','pvc','adm-repository-bases']:
    modes=pathlib.Path(__file__).parent / 'bases-access-modes'
    print(json.dumps({'metadata':{'name':'adm-repository-bases'},'spec':{'accessModes':[modes.read_text() if modes.exists() else 'ReadWriteMany'],'volumeName':'pvc-bases'},'status':{'phase':'Bound'}}))
elif args[:3] == ['get','pv','pvc-bases']:
    driver=pathlib.Path(__file__).parent / 'bases-driver'
    print(json.dumps({'metadata':{'name':'pvc-bases'},'spec':{'csi':{'driver':driver.read_text() if driver.exists() else 'driver.longhorn.io','volumeHandle':'pvc-bases'}}}))
elif args[:2] == ['delete','pv']:
    print('deleted')
elif args[0] == 'apply':
    doc=json.load(sys.stdin)
    (pathlib.Path(__file__).parent / 'last-manifest.json').write_text(json.dumps(doc))
    update_state(lambda state: state.update({item['metadata']['name']: item for item in doc['items'] if item['kind']=='Namespace'}))
    print('applied')
elif args[:2] == ['get','namespace']:
    if (pathlib.Path(__file__).parent / 'fail-status').exists():
        print('Error from server: connection refused',file=sys.stderr);sys.exit(1)
    if args[2] in state: print(json.dumps(state[args[2]]))
    else: print('Error from server (NotFound): namespaces not found',file=sys.stderr);sys.exit(1)
elif args[:2] == ['delete','namespace']:
    wait_for_release('delete')
    update_state(lambda state: state.pop(args[2],None)); print('deleted')
elif args[0] == 'wait':
    if '--for=jsonpath=' in ' '.join(args) and pathlib.Path(__file__).parent.joinpath('real-kubectl-parser').exists():
        parser = pathlib.Path(__file__).parent.joinpath('real-kubectl-parser').read_text().strip()
        import subprocess
        result = subprocess.run([parser, '--server=http://127.0.0.1:9', '--request-timeout=1s', *args], text=True, capture_output=True)
        pathlib.Path(__file__).parent.joinpath('real-kubectl-result').write_text(repr(args) + '\n' + result.stderr)
        if 'unexpected path string' in result.stderr.lower() or 'connection refused' not in result.stderr.lower():
            print(result.stderr, file=sys.stderr)
            sys.exit(result.returncode or 1)
    wait_for_release('readiness')
    failure = pathlib.Path(__file__).parent / 'fail-wait-once'
    if failure.exists():
        failure.unlink(); print('deployment did not become available',file=sys.stderr); sys.exit(1)
    ready_failure = pathlib.Path(__file__).parent / 'fail-ready-once'
    if ready_failure.exists() and '--for=condition=available' in args:
        ready_failure.unlink(); print('deployment did not become available',file=sys.stderr); sys.exit(1)
    if '--for=condition=available' in args:
        # The workspace Pod is Ready only once its runner holds the lifecycle lease.
        pathlib.Path(__file__).parent.joinpath('runtime-lease-' + args[args.index('-n') + 1]).write_text('held')
    print('condition met')
elif args and args[0] == 'exec' and 'deployment/docker' in args:
    # A workspace's Docker engine (TASK-171): images in docker-images-NS.json.
    namespace=args[args.index('-n')+1]
    images_file=pathlib.Path(__file__).parent / ('docker-images-'+namespace+'.json')
    images=json.loads(images_file.read_text()) if images_file.exists() else []
    script=args[-1]
    if 'image prune' in script:
        kept=[i for i in images if i.get('inUse')]
        images_file.write_text(json.dumps(kept))
        print('Total reclaimed space: whatever')
    else:
        for i in images: print(i['Id'], i['Size'], json.dumps(i['RepoTags']))
elif args[:2] == ['get','--raw'] and '/services/adm-image-cache:5000/proxy/v2/_catalog' in args[2]:
    catalog=pathlib.Path(__file__).parent / 'cache-catalog.json'
    print(catalog.read_text() if catalog.exists() else json.dumps({'repositories':[]}))
elif args[:3] == ['-n','adm-system','delete'] and 'app.kubernetes.io/name=adm-image-cache' in args:
    (pathlib.Path(__file__).parent / 'cache-catalog.json').write_text(json.dumps({'repositories':[]}))
    volumes=pathlib.Path(__file__).parent / 'longhorn-volumes.json'
    if volumes.exists():
        items=[v for v in json.loads(volumes.read_text())['items'] if not v['status']['kubernetesStatus']['pvcName'].startswith('adm-image-cache-')]
        volumes.write_text(json.dumps({'items':items}))
    print('pod "adm-image-cache-6d5f9-x7k2q" deleted')
elif args and args[0] == 'exec' and args[-2:] == ['cat', '/var/run/secrets/kubernetes.io/serviceaccount/token']:
    # The Pod's identity; never that of a Pod these tests run in.
    print('fixture-pod-identity')
elif args and args[0] == 'exec':
    (pathlib.Path(__file__).parent / 'exec-args.json').write_text(json.dumps(args))
    exec_root = os.environ.get('ADM_TEST_EXEC_ROOT') or str(pathlib.Path(__file__).parent / 'pv')
    if exec_root:
        namespace = args[args.index('-n') + 1]
        block = os.environ.get('ADM_TEST_BLOCK_EXEC') or str(pathlib.Path(__file__).parent / 'block-repository-exec')
        if block and pathlib.Path(block).exists():
            pathlib.Path(block + '.entered').write_text('waiting')
            while not pathlib.Path(block + '.release').exists():
                __import__('time').sleep(0.01)
        state = json.loads(path.read_text()) if path.exists() else {}
        if namespace not in state:
            print('workspace namespace was deleted during exec', file=sys.stderr)
            sys.exit(1)
        repos = pathlib.Path(exec_root) / namespace / 'repos'
        repos.mkdir(parents=True, exist_ok=True)
        command = args[args.index('--') + 1:]
        if 'adm-repository' in command and not pathlib.Path(__file__).parent.joinpath('runtime-lease-' + namespace).exists():
            # git's credential helper asks the lifecycle for the GitHub token, which only a lease holder gets.
            print('adm-github-token: runtime caller is not authorized for workspace: Query returned no rows', file=sys.stderr)
            print("fatal: could not read Username for 'https://github.com': No such device or address", file=sys.stderr)
            sys.exit(128)
        command = [item.replace('/repos', str(repos)) for item in command]
        if command[:2] == ['sh','-c'] and 'cd /workspace/.adm' in command[2]:
            # `adm status` measures the work volume from the dev container.
            command[2] = command[2].replace('/workspace', str(pathlib.Path(exec_root) / namespace / 'workspace'))
        if command[:2] == ['node', '/opt/adm/browser.mjs']:
            # Stands in for Chromium. A failed screenshot write still exits 0,
            # and dbus/zygote noise is printed, matching the real browser.
            sys.stderr.write('[1:1:ERROR:dbus/bus.cc:406] Failed to connect to the bus: No such file or directory\n')
            sys.stderr.write('[1:1:ERROR:zygote_host_impl_linux.cc:100] Failed to adjust OOM score of renderer with pid 2\n')
            if (pathlib.Path(__file__).parent / 'browser-chromium-fail').exists():
                sys.stderr.write('chromium: navigation failed\n')
                sys.exit(1)
            if '--screenshot' in command:
                shot = command[command.index('--screenshot') + 1]
                if not (pathlib.Path(__file__).parent / 'browser-omit-file').exists():
                    path = pathlib.Path(shot)
                    if not path.is_absolute():
                        path = repos / path
                    try:
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(bytes.fromhex('89504e470d0a1a0a') + b'fixture-png')
                    except OSError:
                        pass
                sys.exit(0)
            sys.stdout.write('<html>adm-preview</html>\n')
            sys.exit(0)
        env=os.environ.copy()
        test_env = pathlib.Path(__file__).parent / 'exec-env.json'
        if test_env.exists(): env.update(json.loads(test_env.read_text()))
        rewrite=pathlib.Path(__file__).parent/'git-rewrite'
        if rewrite.exists():
            env.update({'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':'/dev/null','GIT_CONFIG_COUNT':'1','GIT_CONFIG_KEY_0':rewrite.read_text(),'GIT_CONFIG_VALUE_0':'https://github.com/'})
        git_bin=pathlib.Path(__file__).parent/'git-bin'
        if git_bin.exists(): env['PATH']=str(git_bin)+':'+env['PATH']
        fail_after_clone=pathlib.Path(__file__).parent/'fail-after-clone'
        if fail_after_clone.exists(): env['ADM_TEST_FAIL_AFTER_CLONE']=str(fail_after_clone)
        # The dev container's workingDir is /workspace, not /repos (78e6b44):
        # an exec that assumes it starts in /repos must fail here as it does
        # in a real Pod.
        workdir = pathlib.Path(exec_root) / namespace / 'workspace'
        workdir.mkdir(parents=True, exist_ok=True)
        import subprocess
        result = subprocess.run(command, cwd=workdir, env=env)
        sys.exit(result.returncode)
elif args and args[0] == 'port-forward':
    # Forwards like kubectl: listens on the asked address (":REMOTE" picks a
    # free port), says where, and pipes each connection to the "Pod" port, the
    # host port in `port-forward-target` (default: REMOTE itself). Like kubectl
    # it exits on the first refused connection ("lost connection to pod"), and
    # `port-forward-drop` simulates the stream to the Pod dropping (TASK-317).
    import socket, threading, time
    here = pathlib.Path(__file__).parent
    (here / 'port-forward-args.json').write_text(json.dumps(args))
    with open(here / 'port-forward-starts', 'a') as starts: starts.write(json.dumps(args) + '\n')
    address = args[args.index('--address') + 1] if '--address' in args else '127.0.0.1'
    local, remote = args[-1].split(':')
    target = int((here / 'port-forward-target').read_text()) if (here / 'port-forward-target').exists() else int(remote)
    # Nothing listens on port 1. 7432 can be the real runner of a Pod these tests run in.
    if target == 7432: target = 1
    server = socket.socket(); server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((address, int(local or 0))); server.listen(16)
    print(f'Forwarding from {address}:{server.getsockname()[1]} -> {remote}', flush=True)
    def pipe(source, sink):
        try:
            while True:
                data = source.recv(65536)
                if not data: break
                sink.sendall(data)
        except OSError: pass
        try: sink.shutdown(socket.SHUT_WR)
        except OSError: pass
    def serve():
        while True:
            client, _ = server.accept()
            print(f'Handling connection for {remote}', flush=True)
            try:
                pod = socket.create_connection(('127.0.0.1', target))
            except OSError as error:
                print(f'E1214 portforward.go:549] "Unhandled Error" err="an error occurred forwarding {local} -> {remote}: error forwarding port {remote} to pod, uid : failed to execute portforward in network namespace: failed to connect to localhost:{remote} inside namespace: dial tcp4 127.0.0.1:{remote}: connect: connection refused"', file=sys.stderr, flush=True)
                print('error: lost connection to pod', file=sys.stderr, flush=True)
                client.close(); os._exit(1)
            threading.Thread(target=pipe, args=(client, pod), daemon=True).start()
            threading.Thread(target=pipe, args=(pod, client), daemon=True).start()
    threading.Thread(target=serve, daemon=True).start()
    while True:
        if (here / 'port-forward-drop').exists():
            (here / 'port-forward-drop').unlink()
            print('error: lost connection to pod', file=sys.stderr, flush=True)
            os._exit(1)
        time.sleep(0.05)
else: print('unexpected kubectl arguments: '+repr(args),file=sys.stderr);sys.exit(2)
"##,
    );
    fs::write(
        root.path().join("lifecycle-token"),
        "fixture-lifecycle-token\n",
    )
    .unwrap();
    let mut lifecycle = adm_command()
        .args(["--state-dir"])
        .arg(root.path().join("lifecycle-state"))
        .args(["--kubectl"])
        .arg(root.path().join("kubectl"))
        .arg("--kubeconfig")
        .arg(support::lease_stub::serve(root.path()))
        .args(["--runner-url", runner_url])
        .args(["--lifecycle-token-file"])
        .arg(root.path().join("lifecycle-token"))
        .env("ADM_PROVIDER_AUTH_URL", &default_runner_url)
        // The lifecycle starts a Claude Code agent with the Pod's adm-claude,
        // which `install_fake_adm_claude` puts here.
        .env(
            "PATH",
            format!(
                "{}:{}",
                herdr_bin.display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        // Shared repository bases (TASK-113) are cloned from a directory of
        // bare repositories standing in for github.com.
        .env("ADM_REPOSITORY_BASES", root.path().join("bases"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_COUNT", "1")
        .env(
            "GIT_CONFIG_KEY_0",
            format!(
                "url.file://{}/.insteadOf",
                root.path().join("upstreams").display()
            ),
        )
        .env("GIT_CONFIG_VALUE_0", "https://github.com/")
        // Workspace Pods are at 127.0.0.1; their runtime status is the stub's.
        .env("ADM_RUNTIME_STATUS_PORT", runner_port.to_string())
        // The lifecycle binds its own port and says which. A port picked here
        // and handed over could be taken by a parallel test first (ADM-187).
        .args(["lifecycle-serve", "--host", "127.0.0.1", "--port", "0"])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start lifecycle service fixture");
    let mut log = BufReader::new(lifecycle.stderr.take().unwrap()).lines();
    let address = log
        .by_ref()
        .map(|line| line.unwrap())
        .inspect(|line| eprintln!("{line}"))
        .find_map(|line| {
            line.strip_prefix("adm lifecycle ready on ")
                .map(str::to_owned)
        })
        .expect("the lifecycle fixture exited before it was ready");
    std::thread::spawn(move || {
        for line in log.map_while(Result::ok) {
            eprintln!("{line}");
        }
    });
    fs::write(
        root.path().join("lifecycle-url"),
        format!("http://{address}"),
    )
    .unwrap();
    TestFixture {
        root,
        lifecycle,
        runner_port,
        runner: Some(runner),
    }
}

#[test]
fn lifecycle_progress_reports_delayed_readiness_and_removal_without_changing_json_or_cleanup() {
    use std::{
        io::{BufRead, BufReader},
        sync::mpsc,
        time::{Duration, Instant},
    };

    fn launch(
        root: &Path,
        args: &[&str],
    ) -> (
        std::process::Child,
        mpsc::Receiver<String>,
        std::thread::JoinHandle<String>,
    ) {
        let mut command = adm_command();
        command
            .env("XDG_CONFIG_HOME", root.join("config"))
            .arg("--state-dir")
            .arg(root.join("state"))
            .arg("--kubectl")
            .arg(root.join("kubectl"))
            .args(args);
        configure_lifecycle(&mut command, root);
        let mut child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("start public CLI");
        let stderr = child.stderr.take().unwrap();
        let (sender, receiver) = mpsc::channel();
        let reader = std::thread::spawn(move || {
            let mut text = String::new();
            for line in BufReader::new(stderr).lines() {
                let line = line.unwrap();
                let _ = sender.send(line.clone());
                text.push_str(&line);
                text.push('\n');
            }
            text
        });
        (child, receiver, reader)
    }

    fn wait_for_file(path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(3);
        while !path.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            path.exists(),
            "fixture never reached delayed dependency: {}",
            path.display()
        );
    }

    fn wait_for_stage(receiver: &mpsc::Receiver<String>, stage: &str) -> Option<String> {
        let deadline = Instant::now() + Duration::from_secs(3);
        while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
            match receiver.recv_timeout(remaining) {
                Ok(line) if line.contains(stage) => return Some(line),
                Ok(_) => {}
                Err(_) => return None,
            }
        }
        None
    }

    let root = fixture();
    fs::write(root.path().join("delay-readiness"), "delay").unwrap();
    let readiness = root.path().join("release-readiness");
    let (create, create_progress, create_stderr) = launch(
        root.path(),
        &["create", "--json", "progress-demo", "--no-repositories"],
    );
    wait_for_file(&root.path().join("entered-readiness"));
    let active_create_stage =
        wait_for_stage(&create_progress, "waiting for deployment readiness started");
    let during_create = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(during_create[0]["phase"], "provisioning");
    let receipt = |operation_id: &str| -> Value {
        let url = fs::read_to_string(root.path().join("lifecycle-url")).unwrap();
        let token = fs::read_to_string(root.path().join("lifecycle-token")).unwrap();
        reqwest::blocking::Client::new()
            .get(format!("{url}/v1/operations/{operation_id}"))
            .bearer_auth(token.trim())
            .send()
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .unwrap()
    };
    fs::write(&readiness, "continue").unwrap();
    let created = create.wait_with_output().unwrap();
    let create_diagnostics = create_stderr.join().unwrap();
    assert!(
        active_create_stage
            .as_ref()
            .is_some_and(|line| line
                .contains("create progress-demo: waiting for deployment readiness started")),
        "no active readiness diagnostic arrived while kubectl was blocked: {active_create_stage:?}; remaining={create_diagnostics}"
    );
    assert!(
        created.status.success(),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let ready: Value =
        serde_json::from_slice(&created.stdout).expect("create JSON remains on stdout");
    assert_eq!(ready["phase"], "ready");
    let creation = receipt(ready["creation_operation_id"].as_str().unwrap());
    assert_eq!(
        creation["timings"]["stages"]["waiting for deployment readiness"]["status"],
        "completed"
    );
    assert!(
        creation["timings"]["stages"]["waiting for deployment readiness"]["elapsedSeconds"]
            .as_f64()
            .is_some()
    );
    assert!(
        create_diagnostics.contains("waiting for deployment readiness completed in"),
        "{create_diagnostics}"
    );
    assert!(
        create_diagnostics.contains("create progress-demo: ready in"),
        "{create_diagnostics}"
    );

    let removal = root.path().join("release-delete");
    fs::write(root.path().join("delay-delete"), "delay").unwrap();
    let (destroy, destroy_progress, destroy_stderr) = launch(
        root.path(),
        &["destroy", "--json", "progress-demo", "--wait"],
    );
    wait_for_file(&root.path().join("entered-delete"));
    let active_destroy_stage =
        wait_for_stage(&destroy_progress, "waiting for namespace removal started");
    let during_destroy = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(during_destroy[0]["phase"], "deleting");
    let cluster: Value =
        serde_json::from_slice(&fs::read(root.path().join("cluster.json")).unwrap()).unwrap();
    assert!(
        cluster.get(ready["namespace"].as_str().unwrap()).is_some(),
        "namespace must remain until confirmed removal"
    );
    fs::write(&removal, "continue").unwrap();
    let deleted = destroy.wait_with_output().unwrap();
    let destroy_diagnostics = destroy_stderr.join().unwrap();
    assert!(
        active_destroy_stage
            .as_ref()
            .is_some_and(|line| line
                .contains("destroy progress-demo: waiting for namespace removal started")),
        "no active removal diagnostic arrived while kubectl was blocked: {active_destroy_stage:?}; remaining={destroy_diagnostics}"
    );
    assert!(
        deleted.status.success(),
        "{}",
        String::from_utf8_lossy(&deleted.stderr)
    );
    let deleted: Value =
        serde_json::from_slice(&deleted.stdout).expect("destroy JSON remains on stdout");
    assert_eq!(deleted["phase"], "deleted");
    let deletion = receipt(deleted["deletion_operation_id"].as_str().unwrap());
    assert_eq!(
        deletion["timings"]["stages"]["waiting for namespace removal"]["status"],
        "completed"
    );
    assert!(
        destroy_diagnostics.contains("waiting for namespace removal completed in"),
        "{destroy_diagnostics}"
    );
    let cluster: Value =
        serde_json::from_slice(&fs::read(root.path().join("cluster.json")).unwrap()).unwrap();
    assert!(
        cluster.get(ready["namespace"].as_str().unwrap()).is_none(),
        "successful destroy must remove the namespace"
    );
}

#[test]
fn list_uses_the_directory_and_keeps_full_records_with_json() {
    let root = fixture();

    let empty = adm(root.path(), &["list"]);
    assert!(
        empty.status.success(),
        "{}",
        String::from_utf8_lossy(&empty.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&empty.stdout).trim(),
        "No workspaces"
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json"])),
        serde_json::json!([])
    );

    let coding = assert_ok(adm(
        root.path(),
        &["create", "--json", "coding-agent", "--no-repositories"],
    ));
    let shell = assert_ok(adm(
        root.path(),
        &["create", "--json", "shell-only", "--no-repositories"],
    ));
    let bot = assert_ok(adm(
        root.path(),
        &["create", "--json", "observer", "--role", "bot"],
    ));

    let pod_calls = root.path().join("kubectl-pod-calls");
    if pod_calls.exists() {
        fs::remove_file(&pod_calls).unwrap();
    }
    let table = adm(root.path(), &["list"]);
    assert!(
        table.status.success(),
        "{}",
        String::from_utf8_lossy(&table.stderr)
    );
    let table = String::from_utf8_lossy(&table.stdout);
    assert_eq!(
        fs::read_to_string(pod_calls).unwrap().lines().count(),
        1,
        "list should collect one bounded Pod inventory for all workspaces"
    );
    // Coding agents and bots apart, and no IDs: those are in --json (ADM-265).
    let (agents, bots) = table.split_once("\nBOTS ").unwrap();
    assert!(agents.starts_with("CODING AGENTS "), "{table}");
    for name in ["coding-agent", "shell-only"] {
        assert!(agents.contains(&format!("\n{name} ")), "{table}");
    }
    assert!(bots.contains("\nobserver "), "{table}");
    let (tables, _) = bots.split_once("Agent unavailable").unwrap();
    assert!(!tables.contains(bot["id"].as_str().unwrap()), "{table}");

    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(listed.as_array().unwrap().len(), 3);
    assert_eq!(listed[0]["id"], coding["id"]);
    assert_eq!(listed[1]["id"], shell["id"]);
    assert_eq!(listed[2]["id"], bot["id"]);
    assert!(
        listed[0].get("namespace").is_some(),
        "--json keeps the existing complete record shape"
    );

    assert_eq!(
        assert_ok(adm(
            root.path(),
            &["destroy", "--json", "shell-only", "--wait"]
        ))["phase"],
        "deleted"
    );
    let active = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(active.as_array().unwrap().len(), 2);
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json", "--all"]))
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // The access CLI reads the lifecycle directory without invoking its own kubectl.
    let marker = root.path().join("kubectl-contacted");
    let kubectl = root.path().join("access-kubectl");
    fs::write(
        &kubectl,
        format!(
            "#!/bin/sh\nprintf contacted >> '{}'\nexit 1\n",
            marker.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let mut offline = adm_command();
    offline
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(&kubectl)
        .args(["--runner-url", "http://127.0.0.1:1", "list", "--json"]);
    configure_lifecycle(&mut offline, root.path());
    assert_eq!(
        assert_ok(offline.output().unwrap())
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert!(!marker.exists(), "list must not contact kubectl");
}

#[test]
fn shell_uses_public_cwd_as_an_argument_and_preserves_explicit_command_argv() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "shell-cwd", "--no-repositories"],
    ));

    let shell = adm(root.path(), &["shell", "shell-cwd"]);
    assert!(shell.status.success(), "{shell:?}");
    let args: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    let kubectl_args = args.as_array().unwrap();
    let command_start = kubectl_args.iter().position(|arg| arg == "--").unwrap() + 1;
    let mut command: Vec<_> = kubectl_args[command_start..]
        .iter()
        .map(|value| value.as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        &command[..5],
        ["env", "ZDOTDIR=/workspace/.adm/zsh", "zsh", "-l", "-c"]
    );
    assert_eq!(command.last().map(String::as_str), Some("/repos"));

    let backing = root.path().join("workspace/.adm/catalog");
    let public = root.path().join("public view with spaces");
    let home = root.path().join("home");
    fs::create_dir_all(&backing).unwrap();
    fs::create_dir_all(&home).unwrap();
    symlink(&backing, &public).unwrap();
    command[1] = format!("ZDOTDIR={}", home.display());
    *command.last_mut().unwrap() = public.to_string_lossy().into_owned();
    let mut runtime = Command::new(&command[0])
        .args(&command[1..])
        .current_dir(&public)
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", &home)
        .env("TERM", "dumb")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run the zsh argv emitted by adm shell");
    runtime
        .stdin
        .take()
        .unwrap()
        .write_all(
            b"printf 'PWD=%s\\n' \"$PWD\"; printf 'pwd=%s\\n' \"$(pwd)\"; printf 'physical=%s\\n' \"$(pwd -P)\"; printf 'SHELL=%s\\n' \"$SHELL\"; PS1='%~'; printf 'prompt=%s\\n' \"${(%)PS1}\"\n",
        )
        .unwrap();
    let runtime = runtime.wait_with_output().unwrap();
    assert!(
        runtime.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&runtime.stdout),
        String::from_utf8_lossy(&runtime.stderr)
    );
    let output = String::from_utf8_lossy(&runtime.stdout);
    let public = public.to_string_lossy();
    let backing = backing.to_string_lossy();
    assert!(output.contains(&format!("PWD={public}\n")), "{output}");
    assert!(output.contains(&format!("pwd={public}\n")), "{output}");
    assert!(output.contains(&format!("prompt={public}\n")), "{output}");
    assert!(
        output.contains(&format!("physical={backing}\n")),
        "{output}"
    );
    assert!(output.contains("SHELL=/usr/bin/zsh\n"), "{output}");

    let explicit = adm(
        root.path(),
        &[
            "shell",
            "shell-cwd",
            "--",
            "bash",
            "-lc",
            "printf '%s' \"$PWD\"",
        ],
    );
    assert!(explicit.status.success(), "{explicit:?}");
    let args: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    let actual: Vec<_> = args.as_array().unwrap()[args.as_array().unwrap().len() - 3..]
        .iter()
        .map(Value::as_str)
        .collect();
    assert_eq!(
        actual,
        [Some("bash"), Some("-lc"), Some("printf '%s' \"$PWD\""),]
    );

    let executed = adm(
        root.path(),
        &[
            "exec",
            "shell-cwd",
            "--",
            "printf",
            "%s",
            "argument with spaces",
        ],
    );
    assert!(executed.status.success(), "{executed:?}");
    let args: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    let actual = args.as_array().unwrap();
    let command_start = actual.iter().position(|arg| arg == "--").unwrap() + 1;
    // The command itself starts in the workspace's working directory, like
    // its shell and agent (ADM-82), with its arguments untouched.
    let run = &actual[command_start..];
    assert_eq!(run[..2], ["sh", "-c"], "{run:?}");
    assert_eq!(
        run[3..],
        ["adm-exec", "/repos", "printf", "%s", "argument with spaces"]
    );
    let here = tempfile::tempdir().unwrap();
    let script = |directory: &str| {
        Command::new("sh")
            .current_dir(here.path())
            .args(["-c", run[2].as_str().unwrap(), "adm-exec", directory])
            .args(["sh", "-c", "printf '%s|%s' \"$PWD\" \"$1\"; exit 3", "sh"])
            .arg("argument with spaces")
            .output()
            .unwrap()
    };
    let there = script("/usr");
    assert_eq!(
        String::from_utf8_lossy(&there.stdout),
        "/usr|argument with spaces"
    );
    assert_eq!(there.status.code(), Some(3));
    // A /repos that is down doesn't stop it, and says so.
    let missing = script("/no-such-directory");
    assert!(
        String::from_utf8_lossy(&missing.stderr)
            .contains("adm: /no-such-directory is not available; running in "),
        "{missing:?}"
    );
    assert_eq!(missing.status.code(), Some(3));
}

#[test]
fn create_prepares_a_private_public_repository_inside_each_workspace_pod() {
    let root = fixture();
    let upstreams = root.path().join("upstreams");
    let upstream = upstreams.join("owner/project.git");
    let rewrite = format!("url.file://{}/.insteadOf", upstreams.display());
    fs::create_dir_all(upstream.parent().unwrap()).unwrap();
    let seed = root.path().join("seed");
    fs::create_dir_all(&seed).unwrap();
    fs::write(seed.join("README.md"), "fixture upstream\n").unwrap();
    let git = |args: &[&str]| {
        let output = Command::new("git").args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&[
        "init",
        "--bare",
        "--initial-branch=trunk",
        upstream.to_str().unwrap(),
    ]);
    git(&["init", "--initial-branch=trunk", seed.to_str().unwrap()]);
    for (key, value) in [
        ("user.name", "Fixture User"),
        ("user.email", "fixture@example.invalid"),
    ] {
        git(&["-C", seed.to_str().unwrap(), "config", key, value]);
    }
    git(&["-C", seed.to_str().unwrap(), "add", "README.md"]);
    git(&["-C", seed.to_str().unwrap(), "commit", "-m", "fixture"]);
    git(&[
        "-C",
        seed.to_str().unwrap(),
        "remote",
        "add",
        "origin",
        upstream.to_str().unwrap(),
    ]);
    git(&[
        "-C",
        seed.to_str().unwrap(),
        "push",
        "-u",
        "origin",
        "trunk",
    ]);

    let git_bin = root.path().join("git-bin");
    fs::create_dir_all(&git_bin).unwrap();
    let git_path = String::from_utf8(Command::new("which").arg("git").output().unwrap().stdout)
        .unwrap()
        .trim()
        .to_owned();
    let wrapper = git_bin.join("git");
    fs::write(&wrapper, format!("#!/bin/sh\nexec {git_path} \"$@\"\n")).unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(
        root.path().join("exec-env.json"),
        serde_json::json!({
            "PATH": format!("{}:/usr/local/bin:/usr/bin:/bin", git_bin.display()),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": "/dev/null",
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": rewrite,
            "GIT_CONFIG_VALUE_0": "https://github.com/"
        })
        .to_string(),
    )
    .unwrap();

    let host_runner = TcpListener::bind("127.0.0.1:0").unwrap();
    host_runner.set_nonblocking(true).unwrap();
    fs::write(
        root.path().join("runner-url"),
        format!("http://{}", host_runner.local_addr().unwrap()),
    )
    .unwrap();
    let created = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "repo-demo",
            "--model",
            "faux/faux-1",
            "--repo",
            "owner/project",
        ],
    ));
    assert_eq!(created["repository"], "owner/project");
    assert_eq!(created["cwd"], "/repos/owner/project");
    assert_eq!(created["phase"], "ready");
    let first_checkout = root
        .path()
        .join("pv")
        .join(created["namespace"].as_str().unwrap())
        .join("repos/owner/project");
    assert_eq!(
        fs::read_to_string(first_checkout.join("README.md")).unwrap(),
        "fixture upstream\n"
    );
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.path().join("last-manifest.json")).unwrap()).unwrap();
    let deployment = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    assert_eq!(
        deployment["spec"]["template"]["spec"]["containers"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let second = assert_ok(adm(
        root.path(),
        &["create", "--json", "repo-other", "--repo", "owner/project"],
    ));
    let second_checkout = root
        .path()
        .join("pv")
        .join(second["namespace"].as_str().unwrap())
        .join("repos/owner/project");
    assert_eq!(
        fs::read_to_string(second_checkout.join("README.md")).unwrap(),
        "fixture upstream\n"
    );
    assert_ne!(
        first_checkout, second_checkout,
        "each workspace keeps a private checkout"
    );
    assert!(
        matches!(host_runner.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "repository preparation and agent registration must not contact a host runner"
    );
}

fn repository_branch_fixture() -> TestFixture {
    let root = fixture();
    let upstreams = root.path().join("upstreams");
    let upstream = upstreams.join("owner/project.git");
    let seed = root.path().join("seed");
    fs::create_dir_all(upstream.parent().unwrap()).unwrap();
    fs::create_dir(&seed).unwrap();
    repository_git(
        root.path(),
        &[
            "init",
            "--bare",
            "--initial-branch=trunk",
            upstream.to_str().unwrap(),
        ],
    );
    repository_git(&seed, &["init", "--initial-branch=trunk"]);
    repository_git(&seed, &["config", "user.name", "Fixture User"]);
    repository_git(&seed, &["config", "user.email", "fixture@example.invalid"]);
    fs::write(seed.join("README.md"), "default branch\n").unwrap();
    repository_git(&seed, &["add", "README.md"]);
    repository_git(&seed, &["commit", "-m", "default"]);
    repository_git(
        &seed,
        &["remote", "add", "origin", upstream.to_str().unwrap()],
    );
    repository_git(&seed, &["push", "origin", "trunk"]);
    repository_git(&seed, &["switch", "-c", "existing-feature"]);
    fs::write(seed.join("README.md"), "existing feature\n").unwrap();
    repository_git(&seed, &["commit", "-am", "feature"]);
    repository_git(&seed, &["push", "origin", "existing-feature"]);
    fs::write(
        root.path().join("git-rewrite"),
        format!("url.file://{}/.insteadOf", upstreams.display()),
    )
    .unwrap();
    root
}

/// A repository on the fake github.com with one commit on each branch.
fn fake_github_repository(root: &Path, repo: &str, branches: &[&str]) {
    let bare = root.join("upstreams").join(format!("{repo}.git"));
    fs::create_dir_all(&bare).unwrap();
    repository_git(&bare, &["init", "--bare", "--initial-branch", branches[0]]);
    let seed = root.join("seed-".to_owned() + &repo.replace('/', "-"));
    fs::create_dir_all(&seed).unwrap();
    repository_git(&seed, &["init", "--initial-branch", branches[0]]);
    fs::write(seed.join("README.md"), format!("{repo}\n")).unwrap();
    repository_git(&seed, &["add", "README.md"]);
    repository_git(
        &seed,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            "seed",
        ],
    );
    for branch in branches {
        repository_git(
            &seed,
            &[
                "push",
                bare.to_str().unwrap(),
                &format!("HEAD:refs/heads/{branch}"),
            ],
        );
    }
}

fn repository_git(checkout: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(checkout)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn repository_checkout(root: &Path, workspace: &Value) -> PathBuf {
    root.join("pv")
        .join(workspace["namespace"].as_str().unwrap())
        .join("repos/owner/project")
}

#[test]
fn create_checks_out_an_existing_remote_repository_branch() {
    let root = repository_branch_fixture();
    for (name, branch, readme) in [
        ("existing-branch", "existing-feature", "existing feature\n"),
        ("default-branch", "trunk", "default branch\n"),
    ] {
        let workspace = assert_ok(adm(
            root.path(),
            &[
                "create",
                "--json",
                name,
                "--repo",
                "owner/project",
                "--branch",
                branch,
            ],
        ));
        let checkout = repository_checkout(root.path(), &workspace);
        assert_eq!(workspace["branch"], branch);
        assert_eq!(workspace["cwd"], "/repos/owner/project");
        assert_eq!(
            repository_git(&checkout, &["branch", "--show-current"]),
            branch
        );
        assert_eq!(
            repository_git(&checkout, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
            format!("origin/{branch}")
        );
        assert_eq!(
            fs::read_to_string(checkout.join("README.md")).unwrap(),
            readme
        );
    }
}

#[test]
fn create_starts_a_new_repository_branch_from_the_remote_default() {
    let root = repository_branch_fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "new-branch",
            "--repo",
            "owner/project",
            "--branch",
            "feature/new-work",
        ],
    ));
    let checkout = repository_checkout(root.path(), &workspace);
    assert_eq!(
        repository_git(&checkout, &["branch", "--show-current"]),
        "feature/new-work"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("README.md")).unwrap(),
        "default branch\n"
    );
    assert_eq!(
        repository_git(&checkout, &["rev-parse", "HEAD"]),
        repository_git(&root.path().join("seed"), &["rev-parse", "trunk"])
    );
    assert_eq!(
        repository_git(
            &checkout,
            &[
                "for-each-ref",
                "--format=%(upstream)",
                "refs/heads/feature/new-work"
            ]
        ),
        ""
    );
    assert_eq!(
        repository_git(
            &root.path().join("upstreams/owner/project.git"),
            &[
                "for-each-ref",
                "--format=%(refname:short)",
                "refs/heads/feature/new-work"
            ]
        ),
        ""
    );
}

#[test]
fn create_starts_a_new_repository_branch_from_an_explicit_base() {
    let root = repository_branch_fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "based-branch",
            "--repo",
            "owner/project",
            "--branch",
            "feature/based",
            "--base",
            "origin/existing-feature",
        ],
    ));
    let checkout = repository_checkout(root.path(), &workspace);
    assert_eq!(workspace["base"], "origin/existing-feature");
    assert_eq!(
        repository_git(&checkout, &["branch", "--show-current"]),
        "feature/based"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("README.md")).unwrap(),
        "existing feature\n"
    );
    assert_eq!(
        repository_git(&checkout, &["rev-parse", "HEAD"]),
        repository_git(
            &root.path().join("seed"),
            &["rev-parse", "existing-feature"]
        )
    );
    assert_eq!(
        repository_git(
            &checkout,
            &[
                "for-each-ref",
                "--format=%(upstream)",
                "refs/heads/feature/based"
            ]
        ),
        ""
    );
}

#[test]
fn create_rejects_invalid_repository_branches_without_publishing_a_checkout() {
    let root = repository_branch_fixture();
    for (name, branch) in [("invalid-branch", "broken..branch"), ("empty-branch", "")] {
        let output = adm(
            root.path(),
            &[
                "create",
                name,
                "--repo",
                "owner/project",
                "--branch",
                branch,
            ],
        );
        assert!(
            !output.status.success(),
            "invalid branch {branch:?} was accepted"
        );
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("branch"), "{error}");
    }
    for workspace in assert_ok(adm(root.path(), &["list", "--json"]))
        .as_array()
        .unwrap()
    {
        assert!(
            !repository_checkout(root.path(), workspace).exists(),
            "invalid branches must never publish a checkout"
        );
    }
}

#[test]
fn create_rejects_a_missing_repository_base_without_publishing_on_retry() {
    let root = repository_branch_fixture();
    let args = [
        "create",
        "missing-base",
        "--repo",
        "owner/project",
        "--branch",
        "feature/missing",
        "--base",
        "origin/does-not-exist",
    ];
    let mut original = None;
    for _ in 0..2 {
        let output = adm(root.path(), &args);
        assert!(!output.status.success());
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .contains("base ref does not resolve to a commit"),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let workspaces = assert_ok(adm(root.path(), &["list", "--json"]));
        assert_eq!(workspaces.as_array().unwrap().len(), 1);
        assert_eq!(workspaces[0]["phase"], "failed");
        assert_eq!(workspaces[0]["base"], "origin/does-not-exist");
        assert!(!repository_checkout(root.path(), &workspaces[0]).exists());
        if let Some(original) = &original {
            assert_eq!(&workspaces[0], original);
        } else {
            original = Some(workspaces[0].clone());
        }
    }
}

#[test]
fn repository_branch_retries_preserve_identity_edits_and_reject_changed_choices() {
    let root = repository_branch_fixture();
    fs::write(root.path().join("fail-ready-once"), "fail").unwrap();
    let args = [
        "create",
        "--json",
        "branch-retry",
        "--repo",
        "owner/project",
        "--branch",
        "feature/retry",
        "--base",
        "origin/existing-feature",
    ];
    assert!(!adm(root.path(), &args).status.success());
    let failed = assert_ok(adm(root.path(), &["list", "--json"]));
    let original = &failed[0];
    assert_eq!(original["phase"], "failed");
    let checkout = repository_checkout(root.path(), original);
    // The checkout waits for readiness (the runner's lease), so a Pod that never
    // became ready has none yet; the same-spec retry clones it into the same workspace.
    assert!(!checkout.exists());
    for (branch, base) in [
        ("feature/different", "origin/existing-feature"),
        ("feature/retry", "trunk"),
    ] {
        let output = adm(
            root.path(),
            &[
                "create",
                "--json",
                "branch-retry",
                "--repo",
                "owner/project",
                "--branch",
                branch,
                "--base",
                base,
            ],
        );
        assert!(!output.status.success());
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("different options"),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let retried = assert_ok(adm(root.path(), &args));
    assert_eq!(
        repository_git(&checkout, &["branch", "--show-current"]),
        "feature/retry"
    );
    fs::write(checkout.join("README.md"), "private local edits\n").unwrap();
    fs::write(checkout.join("untracked.txt"), "unfinished work\n").unwrap();
    repository_git(&checkout, &["switch", "-c", "user-progress"]);
    assert_eq!(
        retried["creation_operation_id"],
        original["creation_operation_id"]
    );
    // Explicit replay still addresses the same durable identity after an ordinary retry.
    let mut replay = args.to_vec();
    replay.extend([
        "--operation-id",
        original["creation_operation_id"].as_str().unwrap(),
    ]);
    let replayed = assert_ok(adm(root.path(), &replay));
    assert_eq!(replayed["id"], original["id"]);
    assert_eq!(retried["id"], original["id"]);
    assert_eq!(retried["namespace"], original["namespace"]);
    assert_eq!(retried["phase"], "ready");
    assert_eq!(retried["branch"], "feature/retry");
    assert_eq!(retried["base"], "origin/existing-feature");
    assert_eq!(retried["cwd"], "/repos/owner/project");
    assert_eq!(
        repository_git(&checkout, &["branch", "--show-current"]),
        "user-progress"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("README.md")).unwrap(),
        "private local edits\n"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("untracked.txt")).unwrap(),
        "unfinished work\n"
    );
}

#[test]
fn repository_branch_and_base_flags_require_repository_and_branch() {
    let root = fixture();
    for (args, expected) in [
        (
            vec!["create", "branch-only", "--branch", "feature/work"],
            "--repo",
        ),
        (vec!["create", "base-only", "--base", "trunk"], "--repo"),
        (
            vec![
                "create",
                "base-no-branch",
                "--repo",
                "owner/project",
                "--base",
                "trunk",
            ],
            "--branch",
        ),
        (
            vec![
                "create",
                "empty-base",
                "--repo",
                "owner/project",
                "--branch",
                "feature/work",
                "--base",
                "",
            ],
            "base must be non-empty",
        ),
    ] {
        let output = adm(root.path(), &args);
        assert!(!output.status.success(), "{args:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains(expected),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert!(
        assert_ok(adm(root.path(), &["list", "--json"]))
            .as_array()
            .unwrap()
            .is_empty()
    );
    let help = adm(root.path(), &["create", "--help"]);
    assert!(help.status.success());
    for flag in ["--branch <BRANCH>", "--base <BASE>"] {
        assert!(String::from_utf8_lossy(&help.stdout).contains(flag));
    }
}

#[test]
fn repository_preparation_failures_lead_with_their_real_cause() {
    let root = repository_branch_fixture();
    let git_path = String::from_utf8(Command::new("which").arg("git").output().unwrap().stdout)
        .unwrap()
        .trim()
        .to_owned();
    let git_bin = root.path().join("git-bin");
    fs::create_dir_all(&git_bin).unwrap();
    let clone_stderr = root.path().join("git-clone-stderr");
    let wrapper = git_bin.join("git");
    fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nif [ \"$1\" = clone ] && [ -f '{0}' ]; then cat '{0}' >&2; exit 128; fi\nexec {git_path} \"$@\"\n",
            clone_stderr.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).unwrap();
    for (name, git_stderr, headline, raw) in [
        (
            "disk-full",
            "Cloning into 'owner/.adm-clone'...\nfatal: write error: No space left on device\nfatal: fetch-pack: invalid index-pack output\n",
            "workspace disk full",
            "No space left on device",
        ),
        (
            "container-gone",
            "error: unable to upgrade connection: container not found (\"dev\")\n",
            "workspace container unavailable",
            "container not found",
        ),
        (
            "no-network",
            "Cloning into 'owner/.adm-clone'...\nfatal: unable to access 'https://github.com/owner/project.git/': Could not resolve host: github.com\n",
            "network failure",
            "Could not resolve host",
        ),
    ] {
        fs::write(&clone_stderr, git_stderr).unwrap();
        let output = adm(
            root.path(),
            &["create", name, "--no-attach", "--repo", "owner/project"],
        );
        assert!(!output.status.success(), "{name} create succeeded");
        let error = String::from_utf8_lossy(&output.stderr);
        let headline_at = error
            .find(headline)
            .unwrap_or_else(|| panic!("{name}: missing {headline:?}: {error}"));
        let raw_at = error
            .find(raw)
            .unwrap_or_else(|| panic!("{name}: raw output missing: {error}"));
        assert!(headline_at < raw_at, "{name}: cause must lead: {error}");
        assert!(
            !error.contains("spelling"),
            "{name}: only not-found/no-access mentions OWNER/REPO spelling: {error}"
        );
        if name == "disk-full" {
            assert!(error.contains("--storage-size"), "{error}");
        }
    }
    fs::write(
        &clone_stderr,
        "remote: Repository not found.\nfatal: repository 'https://github.com/owner/missing.git/' not found\n",
    )
    .unwrap();
    let output = adm(
        root.path(),
        &[
            "create",
            "missing-repo",
            "--no-attach",
            "--repo",
            "owner/project",
        ],
    );
    assert!(!output.status.success());
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(error.contains("OWNER/REPO spelling"), "{error}");
    assert!(!error.contains("disk full"), "{error}");
}

#[test]
fn destruction_during_repository_preparation_cannot_restore_a_deleted_workspace() {
    use std::time::{Duration, Instant};

    let root = fixture();
    fake_github_repository(root.path(), "owner/project", &["trunk"]);
    let block = root.path().join("block-repository-exec");
    fs::write(&block, "wait").unwrap();
    let mut create = adm_command();
    create
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("ADM_TEST_BLOCK_EXEC", &block)
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args([
            "create",
            "delete-during-repo",
            "--model",
            "faux/faux-1",
            "--repo",
            "owner/project",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_lifecycle(&mut create, root.path());
    let create = create.spawn().unwrap();
    let entered = root.path().join("block-repository-exec.entered");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !entered.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        entered.exists(),
        "create never reached repository preparation"
    );

    let deleted = adm(root.path(), &["destroy", "delete-during-repo", "--wait"]);
    assert!(
        deleted.status.success(),
        "{}",
        String::from_utf8_lossy(&deleted.stderr)
    );
    fs::write(format!("{}.release", block.display()), "continue").unwrap();
    let create = create.wait_with_output().unwrap();
    assert!(
        !create.status.success(),
        "creation must stop after its namespace is deleted"
    );
    let records = assert_ok(adm(root.path(), &["list", "--json", "--all"]));
    assert_eq!(records[0]["phase"], "deleted");
}

#[test]
fn destroy_does_not_call_a_host_runner_for_agent_cancellation() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "runner-error", "--no-repositories"],
    ));
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let runner_url = format!("http://{}", listener.local_addr().unwrap());

    let deleted = adm_with_runner(
        root.path(),
        &runner_url,
        &["destroy", "runner-error", "--wait"],
    );
    assert!(
        deleted.status.success(),
        "{}",
        String::from_utf8_lossy(&deleted.stderr)
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json", "--all"]))[0]["phase"],
        "deleted"
    );
    assert!(
        matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "destroy must not call a management-host agent runner"
    );
}

#[test]
fn workspace_navigation_guidance_keeps_json_and_explicit_shell_argv_intact() {
    let root = fixture();
    let created = adm(
        root.path(),
        &["create", "--json", "navigation", "--no-repositories"],
    );
    assert!(created.status.success(), "{created:?}");
    let workspace: Value =
        serde_json::from_slice(&created.stdout).expect("create keeps its workspace JSON on stdout");
    assert_eq!(workspace["name"], "navigation");
    assert_eq!(workspace["phase"], "ready");

    let exec_root = root.path().join("workspace-fixture");
    let mut populate = adm_command();
    populate
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("ADM_TEST_EXEC_ROOT", &exec_root)
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"));
    configure_lifecycle(&mut populate, root.path());
    populate.args(["exec", "navigation", "--", "touch", "/repos/existing-work"]);
    let populate = populate.output().unwrap();
    assert!(populate.status.success(), "{populate:?}");
    assert!(
        exec_root
            .join(workspace["namespace"].as_str().unwrap())
            .join("repos/existing-work")
            .exists()
    );
    let mut shell = adm_command();
    shell
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("ADM_TEST_EXEC_ROOT", &exec_root)
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args(["shell", "navigation"]);
    configure_lifecycle(&mut shell, root.path());
    let shell = shell.output().unwrap();
    assert!(shell.status.success(), "{shell:?}");
    let shell_guidance = String::from_utf8_lossy(&shell.stderr);
    assert!(
        shell_guidance.contains("opening shell at /repos"),
        "{shell_guidance}"
    );
    assert!(
        !shell_guidance.contains("empty writable"),
        "{shell_guidance}"
    );

    let catalog = adm(root.path(), &["create", "catalog-navigation"]);
    assert!(catalog.status.success(), "{catalog:?}");

    let command = [
        "shell",
        "navigation",
        "--",
        "printf",
        "%s",
        "argument with spaces",
    ];
    let opened = adm(root.path(), &command);
    assert!(opened.status.success(), "{opened:?}");
    let args: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    let actual = args.as_array().unwrap();
    let command_start = actual.iter().position(|arg| arg == "--").unwrap() + 1;
    assert_eq!(
        &actual[command_start..],
        ["printf", "%s", "argument with spaces"]
    );
}

#[test]
fn create_no_attach_prints_one_line_and_json_keeps_the_record_for_automation() {
    let root = fixture();
    let line = assert_ok_text(adm(
        root.path(),
        &["create", "create-line", "--no-repositories", "--no-attach"],
    ));
    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    let id = listed[0]["id"].as_str().unwrap();
    assert_eq!(line, format!("Created create-line ({id}): ready\n"));

    let output = adm(
        root.path(),
        &["create", "create-only", "--no-repositories", "--json"],
    );

    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let workspace: Value = serde_json::from_slice(&output.stdout)
        .expect("creation-only output stays machine-readable JSON");
    assert_eq!(workspace["name"], "create-only");
    assert_eq!(workspace["phase"], "ready");
    assert!(!root.path().join("exec-args.json").exists());
}

#[test]
fn interactive_create_attaches_once_to_the_created_workspace() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    let (status, stderr) = interactive_cli(
        root.path(),
        &project,
        &["create", "interactive-create", "--no-repositories"],
    );

    assert!(
        status.success(),
        "CLI failed during interactive handoff: {stderr}"
    );
    let calls = fs::read_to_string(root.path().join("attach-invocations.jsonl")).unwrap();
    assert_eq!(
        calls.lines().count(),
        1,
        "one attach terminal must be launched"
    );
    let identity: Value =
        serde_json::from_slice(&fs::read(root.path().join("attach-identity.json")).unwrap())
            .unwrap();
    let cluster: Value =
        serde_json::from_slice(&fs::read(root.path().join("cluster.json")).unwrap()).unwrap();
    assert_eq!(
        cluster[identity["namespace"].as_str().unwrap()]["metadata"]["labels"]["adm.dev/workspace-id"],
        identity["workspaceId"],
        "terminal identity must be the workspace created by this command"
    );
}

#[test]
fn create_herdr_opens_and_attaches_by_explicit_ids_without_focusing_other_spaces() {
    let root = fixture();
    let socket = root.path().join("herdr-create-attach.sock");
    let root_path = root.path().to_owned();
    let local_cwd = std::env::current_dir().unwrap();
    let herdr = FakeHerdr::start(&socket, move |listener| {
        let (mut reader, create) = listener.accept();
        assert_eq!(create["method"], "workspace.create");
        assert_eq!(create["params"]["focus"], false);
        assert_eq!(create["params"]["env"]["ADM_HERDR_INITIAL_PANE"], "local");
        assert_eq!(
            create["params"]["cwd"],
            local_cwd.to_string_lossy().as_ref()
        );
        // The Herdr space must only be created after the durable workspace is ready.
        let created = assert_ok(adm(&root_path, &["list", "--json"]));
        let workspace = created
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["name"] == "herdr-project")
            .unwrap();
        let workspace_id = workspace["id"].as_str().unwrap().to_owned();
        writeln!(
            reader.get_mut(),
            "{}",
            serde_json::json!({
                "id":create["id"],
                "result":{"type":"workspace_created",
                    "workspace":{"workspace_id":"explicit-space-8","number":8,"label":"herdr-project","focused":false,"pane_count":1,"tab_count":1,"active_tab_id":"tab-8","agent_status":"idle"},
                    "tab":{"tab_id":"tab-8","workspace_id":"explicit-space-8","number":1,"label":"herdr-project","focused":false,"pane_count":1,"agent_status":"idle"},
                    "root_pane":{"pane_id":"pane-8","terminal_id":"terminal-8","workspace_id":"explicit-space-8","tab_id":"tab-8","focused":false,"agent_status":"idle","revision":1}}
            })
        )
        .unwrap();

        let (mut reader, send) = listener.accept();
        assert_eq!(send["method"], "pane.send_input");
        assert_eq!(send["params"]["pane_id"], "pane-8");
        let text = send["params"]["text"].as_str().unwrap();
        assert_eq!(text.matches("'attach'").count(), 1, "{text}");
        assert!(
            text.contains(&workspace_id),
            "must attach by immutable ID: {text}"
        );
        assert!(!text.contains("attach herdr-project"), "{text}");
        assert!(
            text.contains("--kubectl"),
            "preserve connection selectors: {text}"
        );
        assert!(
            text.contains("--lifecycle-token-file"),
            "preserve token-file selection by path: {text}"
        );
        assert!(
            !text.contains("fixture-token"),
            "never serialize bearer values: {text}"
        );
        writeln!(
            reader.get_mut(),
            "{}",
            serde_json::json!({"id":send["id"],"result":{"sent":true}})
        )
        .unwrap();
        workspace_id
    });

    let output = adm_in_herdr(
        root.path(),
        &["create", "herdr-project", "--no-repositories", "--herdr"],
        &socket,
    );
    let workspace_id = herdr.finish(&output);
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let output_text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output_text.contains("Close-event delivery: unavailable"),
        "must show actual optional bridge health: {output_text}"
    );
    assert!(
        !output_text.contains("adm herdr watch"),
        "creation must not start or prescribe an unverified watcher: {output_text}"
    );
    let stored: Value =
        serde_json::from_slice(&fs::read(root.path().join("state/herdr-bindings.json")).unwrap())
            .unwrap();
    assert_eq!(stored[0]["workspace_id"], workspace_id);
    assert_eq!(stored[0]["space_id"], "explicit-space-8");
    let live_config = fs::read_to_string(root.path().join("herdr-bin/live-config.toml")).unwrap();
    assert!(
        live_config.contains(&format!(
            "default_shell = \"{}\"",
            root.path().join("state/herdr-shell-router").display()
        )),
        "the running Herdr server must route panes opened after create: {live_config}"
    );
    let herdr_calls = fs::read_to_string(root.path().join("herdr-bin/calls")).unwrap();
    assert!(
        herdr_calls
            .lines()
            .any(|call| call == "workspace get explicit-space-8"),
        "{herdr_calls}"
    );
    assert!(
        herdr_calls
            .lines()
            .any(|call| call == "workspace rename explicit-space-8 herdr-project"),
        "{herdr_calls}"
    );
}

#[test]
fn create_herdr_rejects_no_attach_and_explicit_space_selection() {
    let root = fixture();
    let output = adm(
        root.path(),
        &["create", "invalid-herdr", "--herdr", "--no-attach"],
    );
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("cannot be used with"));

    let output = adm(
        root.path(),
        &[
            "create",
            "invalid-herdr",
            "--herdr",
            "--herdr-space",
            "existing",
        ],
    );
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("cannot be used with"));
}

/// ADM-228: `adm create --herdr` that fails before it reaches Herdr used to
/// leave the test that ran it waiting forever.
#[test]
fn a_fake_herdr_that_is_never_reached_fails_with_the_commands_own_error() {
    let root = fixture();
    fs::write(root.path().join("missing-storage"), "fail provision").unwrap();
    let socket = root.path().join("herdr-never-reached.sock");
    let herdr = FakeHerdr::start(&socket, |listener| {
        listener.accept();
    });
    let output = adm_in_herdr(
        root.path(),
        &["create", "fails-early", "--no-repositories", "--herdr"],
        &socket,
    );
    assert!(!output.status.success());
    let panic = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| herdr.finish(&output)))
        .expect_err("the fake Herdr got no request");
    let message = panic.downcast_ref::<String>().unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(!error.trim().is_empty());
    assert!(message.contains("never sent the request"), "{message}");
    assert!(message.contains(error.as_ref()), "{message}");
}

#[test]
fn create_herdr_rename_failure_reports_both_immutable_ids_and_workspace_recovery() {
    let root = fixture();
    fs::write(root.path().join("herdr-bin/fail-rename"), "fail").unwrap();
    let socket = root.path().join("herdr-rename-failure.sock");
    let root_path = root.path().to_owned();
    let herdr = FakeHerdr::start(&socket, move |listener| {
        let (mut reader, request) = listener.accept();
        assert_eq!(request["method"], "workspace.create");
        let created = assert_ok(adm(&root_path, &["list", "--json"]));
        assert!(
            created
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["name"] == "rename-fails")
        );
        writeln!(
            reader.get_mut(),
            "{}",
            serde_json::json!({
                "id":request["id"],"result":{"type":"workspace_created",
                    "workspace":{"workspace_id":"explicit-space-fail","label":"rename-fails"},
                    "tab":{"tab_id":"tab-fail"},"root_pane":{"pane_id":"pane-fail"}}
            })
        )
        .unwrap();
    });
    let output = adm_in_herdr(
        root.path(),
        &["create", "rename-fails", "--no-repositories", "--herdr"],
        &socket,
    );
    herdr.finish(&output);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    let workspaces = assert_ok(adm(root.path(), &["list", "--json"]));
    let workspace_id = workspaces[0]["id"].as_str().unwrap();
    assert!(stderr.contains(workspace_id), "{stderr}");
    assert!(stderr.contains("explicit-space-fail"), "{stderr}");
    assert!(
        stderr.contains(&format!("recover with `adm attach {workspace_id}`")),
        "{stderr}"
    );
    assert!(!stderr.contains("attach rename-fails"), "{stderr}");
    let calls = fs::read_to_string(root.path().join("herdr-bin/calls")).unwrap();
    assert!(
        calls
            .lines()
            .any(|call| call == "workspace rename explicit-space-fail rename-fails"),
        "{calls}"
    );
}

#[test]
fn attach_failure_reports_partial_success_and_direct_recovery_command() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    fs::write(root.path().join("fail-terminal"), "fail attach").unwrap();

    let (status, stderr) = interactive_cli(
        root.path(),
        &project,
        &["create", "attach-fails", "--no-repositories"],
    );

    assert!(!status.success(), "terminal failure must remain visible");
    let identity: Value =
        serde_json::from_slice(&fs::read(root.path().join("attach-identity.json")).unwrap())
            .unwrap();
    let workspace_id = identity["workspaceId"].as_str().unwrap();
    assert!(
        stderr.contains(&format!(
            "workspace attach-fails was created with ID {workspace_id}"
        )),
        "partial success must identify the created workspace: {stderr}"
    );
    assert!(
        stderr.contains(&format!("recover with `adm attach {workspace_id}`")),
        "partial success must give the precise recovery command: {stderr}"
    );
    let cluster: Value =
        serde_json::from_slice(&fs::read(root.path().join("cluster.json")).unwrap()).unwrap();
    assert_eq!(
        cluster[identity["namespace"].as_str().unwrap()]["metadata"]["labels"]["adm.dev/workspace-id"],
        identity["workspaceId"],
        "the workspace remains registered after attach failure"
    );
}

#[test]
fn interactive_create_failure_does_not_launch_the_terminal() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    fs::write(root.path().join("missing-storage"), "fail provision").unwrap();

    let (status, stderr) = interactive_cli(
        root.path(),
        &project,
        &["create", "create-fails", "--no-repositories", "--herdr"],
    );

    assert!(!status.success(), "storage validation must fail creation");
    assert!(
        stderr.contains("storageclass adm-replicated not found"),
        "the creation cause stays visible: {stderr}"
    );
    assert!(
        !root.path().join("attach-invocations.jsonl").exists(),
        "failed creation must not launch a terminal"
    );
    assert!(
        !root.path().join("herdr-bin/calls").exists(),
        "failed creation must not query or create a Herdr space"
    );
}

#[test]
fn shell_sessions_survive_a_dropped_connection_and_can_be_reattached() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "sessions", "--no-repositories"],
    ));
    let output = without_host_adm_environment(&mut Command::new("python3"))
        .arg("tests/shell-sessions-e2e.py")
        .arg(env!("CARGO_BIN_EXE_adm"))
        .arg(root.path())
        .arg("sessions")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("run the shell sessions scenario");
    assert!(
        output.status.success()
            && String::from_utf8_lossy(&output.stdout).contains("shell sessions e2e passed"),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn shell_sessions_are_not_mixed_with_one_shot_options_and_bots_have_a_shell() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "one-shot", "--no-repositories"],
    ));
    for conflicting in [
        vec!["shell", "one-shot", "name", "--manage"],
        vec!["shell", "one-shot", "name", "--", "echo", "hi"],
    ] {
        let output = adm(root.path(), &conflicting);
        assert!(!output.status.success(), "{conflicting:?}: {output:?}");
    }
    // A bot has a shell too, in its own container.
    assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "helper",
            "--role",
            "bot",
            "--no-repositories",
        ],
    ));
    let output = adm(root.path(), &["exec", "helper", "--", "true"]);
    assert!(output.status.success(), "{output:?}");
    let exec: Vec<String> =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    let container = exec.iter().position(|arg| arg == "-c").unwrap();
    assert_eq!(exec[container + 1], "bot", "{exec:?}");
}

#[test]
fn managed_shell_client_is_scoped_and_closes_without_aborting_the_agent() {
    let output = without_host_adm_environment(&mut Command::new("node"))
        .arg("tests/shell-management.test.mjs")
        .arg(env!("CARGO_BIN_EXE_adm"))
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("run managed shell public CLI scenario");
    assert!(
        output.status.success(),
        "stdout={}\nstderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn public_cli_rejects_unsafe_names_before_touching_the_cluster() {
    let root = tempfile::tempdir().unwrap();
    for name in ["../escape", "UPPER", "a/b", "", "bad name"] {
        let output = adm(root.path(), &["create", name, "--no-repositories"]);
        assert!(!output.status.success());
        assert!(String::from_utf8_lossy(&output.stderr).contains("name"));
    }
}

/// A running `adm port`, killed when dropped; its stderr goes to a file.
struct PortSession {
    child: std::process::Child,
    stderr: std::path::PathBuf,
}

impl PortSession {
    fn start(root: &Path, arguments: &[&str]) -> Self {
        let stderr = root.join(format!("port-stderr-{}", uuid::Uuid::new_v4()));
        let child = adm_in(root, None, arguments)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(fs::File::create(&stderr).unwrap())
            .spawn()
            .expect("start adm port");
        PortSession { child, stderr }
    }

    fn stderr(&self) -> String {
        fs::read_to_string(&self.stderr).unwrap_or_default()
    }

    /// Waits for `ready`, failing with the session's stderr.
    #[track_caller]
    fn wait_for(&mut self, what: &str, mut ready: impl FnMut(&Self) -> bool) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while !ready(self) {
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!(
                    "adm port exited ({status}) before {what}: {}",
                    self.stderr()
                );
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for {what}: {}",
                self.stderr()
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    /// Waits for adm port to exit by itself and returns its stderr.
    #[track_caller]
    fn exited(mut self) -> (std::process::ExitStatus, String) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return (status, self.stderr());
            }
            assert!(
                std::time::Instant::now() < deadline,
                "adm port did not exit: {}",
                self.stderr()
            );
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

impl Drop for PortSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// One request through `adm port`: sends `message`, returns what came back
/// (empty when the connection was refused or reset).
fn round_trip(host: &str, port: u16, message: &str) -> String {
    let Ok(mut stream) = std::net::TcpStream::connect((host, port)) else {
        return String::new();
    };
    stream
        .set_read_timeout(Some(std::time::Duration::from_secs(10)))
        .unwrap();
    if stream.write_all(message.as_bytes()).is_err() {
        return String::new();
    }
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer
}

/// The workspace's dev server: echoes each connection, on a host port.
fn start_echo_server(port: u16) -> std::thread::JoinHandle<()> {
    let listener = TcpListener::bind(("127.0.0.1", port)).unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            std::thread::spawn(move || {
                let mut reader = stream.try_clone().unwrap();
                let _ = std::io::copy(&mut reader, &mut stream);
            });
        }
    })
}

fn port_forward_starts(root: &Path) -> usize {
    fs::read_to_string(root.join("port-forward-starts"))
        .unwrap_or_default()
        .lines()
        .count()
}

#[test]
fn port_lan_publishes_non_loopback_urls_and_bind_is_passed_through() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "preview", "--no-repositories"],
    ));

    // adm binds the address itself; kubectl only forwards on loopback behind it.
    let local = support::held_port();
    let local_arg = local.to_string();
    let mut lan = PortSession::start(
        root.path(),
        &[
            "port",
            "preview",
            "3000",
            "--lan",
            "--local-port",
            &local_arg,
        ],
    );
    lan.wait_for("the forward", |_| port_forward_starts(root.path()) == 1);
    // Read before anything connects: nothing listens on the "Pod" port, so a
    // connection ends this kubectl and the next one writes the file again.
    let lan_args = port_forward_args(root.path());
    assert!(
        lan_args
            .windows(2)
            .any(|pair| pair == ["--address", "127.0.0.1"]),
        "{lan_args:?}"
    );
    assert_eq!(lan_args.last().unwrap(), ":3000", "{lan_args:?}");
    lan.wait_for("the LAN listener", |_| {
        std::net::TcpStream::connect(("127.0.0.1", local)).is_ok()
    });
    // The port is open before adm prints anything. The warning comes last.
    lan.wait_for("the warning", |lan| {
        lan.stderr()
            .contains("anyone on this network can open this port with no authentication")
    });
    let lan_err = lan.stderr();
    assert!(
        preview_hosts(&lan_err)
            .iter()
            .any(|host| host != "127.0.0.1" && host != "::1" && host != "localhost"),
        "expected a non-loopback URL in: {lan_err}"
    );
    drop(lan);

    let local = support::held_port();
    let local_arg = local.to_string();
    let mut bound = PortSession::start(
        root.path(),
        &[
            "port",
            "preview",
            "3000",
            "--bind",
            "127.0.0.2",
            "--local-port",
            &local_arg,
        ],
    );
    bound.wait_for("the bound listener", |_| {
        std::net::TcpStream::connect(("127.0.0.2", local)).is_ok()
    });
    bound.wait_for("the bound URL", |bound| {
        bound
            .stderr()
            .contains(&format!("http://127.0.0.2:{local}"))
    });
    drop(bound);

    let local = support::held_port();
    let local_arg = local.to_string();
    // Its own remote port, to tell its kubectl from the earlier sessions'.
    let mut default = PortSession::start(
        root.path(),
        &["port", "preview", "3001", "--local-port", &local_arg],
    );
    default.wait_for("the loopback listener", |_| {
        std::net::TcpStream::connect(("127.0.0.1", local)).is_ok()
    });
    default.wait_for("the loopback URL", |default| {
        default
            .stderr()
            .contains(&format!("http://127.0.0.1:{local}"))
    });
    // adm starts kubectl once it has printed everything, a warning included.
    default.wait_for("the forward", |_| {
        fs::read_to_string(root.path().join("port-forward-starts"))
            .unwrap_or_default()
            .contains("\":3001\"")
    });
    let default_err = default.stderr();
    assert!(!default_err.contains("no authentication"), "{default_err}");
}

#[test]
fn port_docker_forwards_from_the_docker_engine_not_the_workspace() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "preview", "--no-repositories"],
    ));
    let local = support::held_port().to_string();
    let mut docker = PortSession::start(
        root.path(),
        &[
            "port",
            "preview",
            "8080",
            "--docker",
            "--local-port",
            &local,
        ],
    );
    docker.wait_for("the forward", |_| port_forward_starts(root.path()) == 1);
    let args = port_forward_args(root.path());
    assert!(
        args.iter().any(|arg| arg == "deployment/docker"),
        "{args:?}"
    );
    assert!(
        !args.iter().any(|arg| arg == "deployment/workspace"),
        "{args:?}"
    );
    assert_eq!(args.last().unwrap(), ":8080", "{args:?}");
}

/// TASK-317: kubectl port-forward exits on one refused connection, which
/// killed `adm port` whenever the dev server restarted. Now a refused
/// connection fails only itself, a dropped stream reconnects by itself, the
/// local port stays bound throughout, and only a workspace that is gone ends
/// the session.
#[test]
fn port_survives_a_refused_connection_and_a_dropped_stream_and_stops_when_the_workspace_goes() {
    let root = fixture();
    let first = assert_ok(adm(
        root.path(),
        &["create", "--json", "preview", "--no-repositories"],
    ));
    // Nothing listens on the "Pod" port yet: the dev server is restarting.
    let pod_port = support::held_port();
    fs::write(
        root.path().join("port-forward-target"),
        pod_port.to_string(),
    )
    .unwrap();
    let local = support::held_port();
    let local_arg = local.to_string();
    let mut session = PortSession::start(
        root.path(),
        &["port", "preview", "3000", "--local-port", &local_arg],
    );
    session.wait_for("the forward", |_| port_forward_starts(root.path()) == 1);

    // A refused connection fails only that request...
    assert_eq!(round_trip("127.0.0.1", local, "early"), "");
    session.wait_for("the refusal to be reported", |session| {
        session.stderr().contains("connection refused")
    });
    // ...and once the server is up, the same adm port serves the next one.
    let _server = start_echo_server(pod_port);
    session.wait_for("a served request", |_| {
        round_trip("127.0.0.1", local, "hello") == "hello"
    });
    assert!(session.child.try_wait().unwrap().is_none());
    assert!(port_forward_starts(root.path()) >= 2);

    // The stream to the Pod drops: adm port reconnects and keeps serving.
    let before = port_forward_starts(root.path());
    fs::write(root.path().join("port-forward-drop"), "").unwrap();
    session.wait_for("the reconnect", |_| {
        port_forward_starts(root.path()) > before
    });
    assert_eq!(round_trip("127.0.0.1", local, "again"), "again");
    let stderr = session.stderr();
    assert!(
        stderr.contains("lost connection to pod") && stderr.contains("reconnecting"),
        "{stderr}"
    );
    assert!(
        !stderr.contains("rerun adm port"),
        "it never asked to be rerun: {stderr}"
    );

    // The workspace is deleted and a new one takes its name: the forward
    // stops at its next reconnect, naming both.
    assert_ok_text(adm(root.path(), &["destroy", "preview", "--wait"]));
    let second = assert_ok(adm(
        root.path(),
        &["create", "--json", "preview", "--no-repositories"],
    ));
    fs::write(root.path().join("port-forward-drop"), "").unwrap();
    let (status, stderr) = session.exited();
    assert!(!status.success(), "{stderr}");
    let first_id = first["id"].as_str().unwrap();
    let second_id = second["id"].as_str().unwrap();
    assert!(
        stderr.contains(&format!("workspace preview ({first_id}) was deleted"))
            && stderr.contains(second_id),
        "{stderr}"
    );

    // Deleted with nothing in its place.
    let mut session = PortSession::start(
        root.path(),
        &["port", "preview", "3000", "--local-port", &local_arg],
    );
    let before = port_forward_starts(root.path());
    session.wait_for("the forward", |_| port_forward_starts(root.path()) > before);
    assert_ok_text(adm(root.path(), &["destroy", "preview", "--wait"]));
    fs::write(root.path().join("port-forward-drop"), "").unwrap();
    let (status, stderr) = session.exited();
    assert!(!status.success(), "{stderr}");
    assert!(
        stderr.contains(&format!("workspace preview ({second_id}) was deleted")),
        "{stderr}"
    );
}

fn port_forward_args(root: &Path) -> Vec<String> {
    serde_json::from_slice(&fs::read(root.join("port-forward-args.json")).unwrap()).unwrap()
}

fn preview_hosts(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .filter_map(|line| {
            let rest = line.trim().strip_prefix("http://")?;
            let host = if let Some(host) = rest.strip_prefix('[') {
                host.split(']').next()?
            } else {
                rest.split(':').next()?
            };
            Some(host.to_owned())
        })
        .collect()
}

#[test]
fn agent_workspace_can_be_created_before_a_model_is_selected() {
    let root = fixture();
    let output = adm(root.path(), &["create", "--json", "needs-model"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let workspace: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(workspace["phase"], "ready");
    assert_eq!(workspace["agent_enabled"], true);
    assert!(workspace["model"].is_null());
    assert!(
        !root.path().join("state/workspaces.sqlite").exists(),
        "the lifecycle service, not the management host, owns workspace state"
    );
}

#[test]
fn workspace_lifecycle_retains_tombstones_and_reused_names_get_new_identities() {
    let root = fixture();
    let first = assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    assert_eq!(first["name"], "demo");
    assert_eq!(first["phase"], "ready");
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json"]))[0]["id"],
        first["id"]
    );
    let duplicate = adm(root.path(), &["create", "demo", "--no-repositories"]);
    assert!(
        !duplicate.status.success(),
        "duplicate names must be explicit errors"
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["status", "demo", "--json"]))["workspace"]["id"],
        first["id"]
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["destroy", "--json", "demo", "--wait"]))["phase"],
        "deleted"
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json"])),
        serde_json::json!([])
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json", "--all"]))[0]["phase"],
        "deleted"
    );
    let second = assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    assert_ne!(first["id"], second["id"]);
}

#[test]
fn status_shows_a_bots_pending_overdue_and_failed_wakeup() {
    // ADM-192: a Claude bot's wakeup stayed pending for hours and nothing
    // showed it. The runner reports its wakeup in runtime-status; the
    // lifecycle passes it on and adm status shows it.
    let root = fixture();
    let bot = assert_ok(adm(
        root.path(),
        &["create", "--json", "boss", "--role", "bot"],
    ));
    let report = root.path().join(format!(
        "runtime-status-{}.json",
        bot["id"].as_str().unwrap()
    ));
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let status_with = |wakeup: Value| {
        fs::write(
            &report,
            serde_json::json!({"activity":{"status":"idle"},"wakeup":wakeup}).to_string(),
        )
        .unwrap();
        let json = assert_ok(adm(root.path(), &["status", "boss", "--json"]));
        let text = adm(root.path(), &["status", "boss"]);
        (json, String::from_utf8_lossy(&text.stdout).into_owned())
    };

    let (json, text) = status_with(serde_json::json!({
        "status":"pending","at":now_ms + 600_000,"target":"claude","reason":"waiting on CI"
    }));
    assert_eq!(json["agent"]["wakeup"]["status"], "pending", "{json}");
    assert_eq!(json["agent"]["wakeup"]["reason"], "waiting on CI");
    assert!(text.contains("Wakeup: due "), "{text}");
    assert!(text.contains("(claude): waiting on CI"), "{text}");

    let (_, text) = status_with(serde_json::json!({
        "status":"pending","at":now_ms - 15 * 3_600_000,"target":"claude","reason":"waiting on CI"
    }));
    assert!(
        text.contains("is overdue by 900 min and not delivered: waiting on CI"),
        "{text}"
    );

    // ADM-201: put off, not lost.
    let (json, text) = status_with(serde_json::json!({
        "status":"pending","at":now_ms - 3_600_000,"target":"claude","reason":"waiting on CI",
        "waitingFor":"the unsent text"
    }));
    assert_eq!(json["agent"]["wakeup"]["waitingFor"], "the unsent text");
    assert!(
        text.contains("(claude) waits for the unsent text; ADM delivers it once that is gone"),
        "{text}"
    );

    let (json, text) = status_with(serde_json::json!({
        "status":"failed","at":now_ms - 60_000,"target":"claude","reason":"waiting on CI",
        "error":"Claude Code is not running"
    }));
    assert_eq!(
        json["agent"]["wakeup"]["error"],
        "Claude Code is not running"
    );
    assert!(
        text.contains("failed: Claude Code is not running (it was for: waiting on CI)"),
        "{text}"
    );

    // ADM-201: when ADM emptied its chat.
    fs::write(
        &report,
        r#"{"activity":{"status":"idle"},"clears":[{"at":1798078718569,"by":"person"},{"at":1798164000000,"by":"idle"},{"at":1798164100000,"by":"bot","reason":"a new job"}]}"#,
    )
    .unwrap();
    let json = assert_ok(adm(root.path(), &["status", "boss", "--json"]));
    assert_eq!(json["agent"]["clears"][1]["by"], "idle", "{json}");
    let text = adm(root.path(), &["status", "boss"]);
    let text = String::from_utf8_lossy(&text.stdout);
    assert!(text.contains(", with adm clear"), "{text}");
    assert!(text.contains(", because it was idle"), "{text}");
    // ADM-211: and when the bot did it itself, with its reason.
    assert!(text.contains(", by the bot itself: a new job"), "{text}");

    // ADM-202: a loop's run that waits, and one that failed.
    fs::write(
        &report,
        r#"{"activity":{"status":"waiting"},"loops":[{"id":"l1","prompt":"morning report","waitingFor":"an answer to the bot's question"},{"id":"l2","prompt":"tidy up","error":"no luck"}]}"#,
    )
    .unwrap();
    let text = adm(root.path(), &["status", "boss"]);
    let text = String::from_utf8_lossy(&text.stdout);
    assert!(
        text.contains("Loop due, waits for an answer to the bot's question: morning report"),
        "{text}"
    );
    assert!(
        text.contains("the last run of a loop failed: no luck (it is for: tidy up)"),
        "{text}"
    );

    // Delivered: the runner reports none, and so does adm status.
    fs::write(&report, r#"{"activity":{"status":"idle"}}"#).unwrap();
    let json = assert_ok(adm(root.path(), &["status", "boss", "--json"]));
    assert!(json["agent"]["wakeup"].is_null(), "{json}");
}

#[test]
fn usage_shows_the_newest_claude_limits_and_never_an_old_number_as_current() {
    // ADM-320: runners report what Claude Code's status line got.
    let root = fixture();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let usage = || {
        let json = assert_ok(adm(root.path(), &["usage", "--json"]));
        (json, assert_ok_text(adm(root.path(), &["usage"])))
    };
    // None yet is an answer of its own.
    let (json, text) = usage();
    assert!(json["ageSeconds"].is_null(), "{json}");
    assert!(json["fiveHour"]["usedPercentage"].is_null(), "{json}");
    assert!(json["sevenDay"]["usedPercentage"].is_null(), "{json}");
    assert!(text.starts_with("No numbers yet"), "{text}");
    assert!(!text.contains('%'), "{text}");

    let mut reports = Vec::new();
    for name in ["one", "two"] {
        let bot = assert_ok(adm(
            root.path(),
            &["create", "--json", name, "--role", "bot"],
        ));
        let id = bot["id"].as_str().unwrap().to_owned();
        reports.push(root.path().join(format!("runtime-status-{id}.json")));
    }
    let report = |bot: usize, usage: Value| {
        let status = serde_json::json!({"activity":{"status":"idle"},"claudeUsage":usage});
        fs::write(&reports[bot], status.to_string()).unwrap();
    };
    let window =
        |used: f64, resets_at: u64| serde_json::json!({"usedPercentage":used,"resetsAt":resets_at});

    // Fresh: the newest reading of all agents, and nothing else they sent.
    let (five, seven) = (now + 7_230, now + 259_300);
    report(
        0,
        serde_json::json!({"ageSeconds":3_000,"fiveHour":window(11.0, five),"sevenDay":window(12.0, seven)}),
    );
    report(
        1,
        serde_json::json!({"ageSeconds":5,"fiveHour":window(21.5, five),"sevenDay":window(22.0, seven),"email":"someone"}),
    );
    let (json, text) = usage();
    assert_eq!(json["workspace"], "two", "{json}");
    assert!(json["ageSeconds"].as_u64().unwrap() < 60, "{json}");
    assert_eq!(json["fiveHour"]["usedPercentage"], 21.5);
    assert_eq!(json["fiveHour"]["resetsAt"], five);
    assert_eq!(json["sevenDay"]["usedPercentage"], 22.0);
    assert!(
        text.contains("5-hour limit: 21.5 % used, resets in 2h"),
        "{text}"
    );
    assert!(
        text.contains("7-day limit:  22 % used, resets in 3d"),
        "{text}"
    );
    assert!(text.contains("s ago, by Claude in two"), "{text}");
    assert!(!text.contains("isn't in them"), "{text}");
    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert!(!listed.to_string().contains("someone"), "{listed}");

    // Wrong numbers are dropped, and the agent's status stays.
    for wrong in [
        serde_json::json!({"ageSeconds":0,"fiveHour":window(101.0, five)}),
        serde_json::json!({"ageSeconds":0,"fiveHour":window(-1.0, five)}),
        serde_json::json!({"ageSeconds":0,"fiveHour":window(1.0, now + 9 * 3_600)}),
        serde_json::json!({"ageSeconds":0,"sevenDay":window(1.0, now + 9 * 86_400)}),
        serde_json::json!({"ageSeconds":0,"fiveHour":window(1.0, 5)}),
        serde_json::json!({"ageSeconds":-5,"fiveHour":window(1.0, five)}),
        serde_json::json!({"ageSeconds":u64::MAX,"fiveHour":window(1.0, five)}),
        serde_json::json!({"ageSeconds":0,"fiveHour":{"usedPercentage":"1","resetsAt":five}}),
        serde_json::json!({"ageSeconds":0}),
        serde_json::json!("nonsense"),
    ] {
        report(1, wrong.clone());
        let (json, _) = usage();
        assert_eq!(json["workspace"], "one", "{wrong}: {json}");
        let status = assert_ok(adm(root.path(), &["status", "two", "--json"]));
        assert_eq!(status["agent"]["status"], "idle", "{wrong}: {status}");
    }

    // Old: the number stays, with its age and what that means.
    let (json, text) = usage();
    assert!(json["ageSeconds"].as_u64().unwrap() >= 3_000, "{json}");
    assert!(text.contains("Read 50m ago, by Claude in one"), "{text}");
    assert!(text.contains("isn't in them"), "{text}");

    // Past its reset, and a window Claude Code left out: unknown, not 0 %.
    report(
        1,
        serde_json::json!({"ageSeconds":600,"fiveHour":window(80.0, now - 60)}),
    );
    let (json, text) = usage();
    assert_eq!(json["workspace"], "two", "{json}");
    for (window, reason) in [
        ("fiveHour", "it has reset since"),
        ("sevenDay", "Claude Code didn't give it"),
    ] {
        assert!(json[window]["usedPercentage"].is_null(), "{json}");
        assert!(json[window]["resetsAt"].is_null(), "{json}");
        assert_eq!(json[window]["unknown"], reason, "{json}");
    }
    assert!(
        text.contains("5-hour limit: unknown, it has reset since"),
        "{text}"
    );
    assert!(
        text.contains("7-day limit:  unknown, Claude Code didn't give it"),
        "{text}"
    );
    assert!(!text.contains('%'), "{text}");
}

#[test]
fn create_manager_records_the_bot_immutable_id_and_refuses_anything_but_a_live_bot() {
    let root = fixture();
    let bot = assert_ok(adm(
        root.path(),
        &["create", "--json", "boss", "--role", "bot"],
    ));
    let worker = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "worker",
            "--no-repositories",
            "--manager",
            "boss",
        ],
    ));
    assert_eq!(worker["manager"], bot["id"], "{worker}");
    assert_eq!(
        assert_ok(adm(root.path(), &["status", "worker", "--json"]))["workspace"]["manager"],
        bot["id"]
    );
    let status = adm(root.path(), &["status", "worker"]);
    let status = String::from_utf8_lossy(&status.stdout);
    assert!(
        status.contains(&format!(
            "Manager: boss ({}), a bot;",
            bot["id"].as_str().unwrap()
        )) && !status.contains("Created by"),
        "{status}"
    );
    let by_id = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "worker-two",
            "--no-repositories",
            "--manager",
            bot["id"].as_str().unwrap(),
        ],
    ));
    assert_eq!(by_id["manager"], bot["id"]);
    // TASK-161: a Claude Code agent waiting on its own AskUserQuestion; the
    // runner reports the question and adm status shows it.
    fs::write(
        root.path().join(format!(
            "runtime-status-{}.json",
            worker["id"].as_str().unwrap()
        )),
        serde_json::json!({"activity":{"status":"waiting","pendingQuestions":[{"header":"Merge","question":"Should I squash-merge PR #14?","multiSelect":false,"options":[{"label":"Merge","description":"squash-merge now"},{"label":"Wait"}]}]}}).to_string(),
    )
    .unwrap();
    let waiting = assert_ok(adm(root.path(), &["status", "worker", "--json"]));
    assert_eq!(waiting["agent"]["status"], "waiting", "{waiting}");
    assert_eq!(
        waiting["agent"]["pendingQuestions"][0]["question"],
        "Should I squash-merge PR #14?"
    );
    let waiting = adm(root.path(), &["status", "worker"]);
    let waiting = String::from_utf8_lossy(&waiting.stdout);
    assert!(
        waiting.contains(
            "Waiting on its own question (answer it with adm worker):\n  Merge: Should I squash-merge PR #14?\n    - Merge: squash-merge now\n    - Wait\n"
        ),
        "{waiting}"
    );
    // ADM-307: a turn that is over while its background command runs on. The
    // status scripts read stays `running`.
    let runtime_status = root.path().join(format!(
        "runtime-status-{}.json",
        worker["id"].as_str().unwrap()
    ));
    let waits_for = json!({"kind":"command","seconds":2100,"commands":["gh pr checks 14 --watch"]});
    fs::write(
        &runtime_status,
        json!({"activity":{"status":"running"},"waitsFor":waits_for}).to_string(),
    )
    .unwrap();
    let status = assert_ok(adm(root.path(), &["status", "worker", "--json"]));
    assert_eq!(status["agent"]["status"], "running", "{status}");
    assert_eq!(status["agent"]["waitsFor"], waits_for, "{status}");
    let listed = listed_workspace(root.path(), "worker");
    assert_eq!(listed["activity"]["status"], "running", "{listed}");
    assert_eq!(listed["runtime_status"]["waitsFor"], waits_for, "{listed}");
    let status = assert_ok_text(adm(root.path(), &["status", "worker"]));
    assert!(
        status.contains("waiting 35m (command)")
            && status.contains(
                "Waits for: a background command, its turn has been over for 35m: gh pr checks 14 --watch\n"
            ),
        "{status}"
    );
    let table = assert_ok_text(adm(root.path(), &["list"]));
    assert!(table.contains("  waiting 35m (command)  "), "{table}");
    // Its Claude is restarted (ADM-299): starting, and it waits for nothing.
    fs::write(
        &runtime_status,
        json!({"activity":{"status":"starting"},"idleSeconds":2100}).to_string(),
    )
    .unwrap();
    let status = assert_ok(adm(root.path(), &["status", "worker", "--json"]));
    assert_eq!(status["agent"]["status"], "starting", "{status}");
    assert!(status["agent"]["waitsFor"].is_null(), "{status}");
    let listed = listed_workspace(root.path(), "worker");
    assert!(
        listed["runtime_status"].get("waitsFor").is_none(),
        "{listed}"
    );
    for command in [&["status", "worker"][..], &["list"]] {
        let shown = assert_ok_text(adm(root.path(), command));
        let row = shown.lines().find(|line| line.starts_with("worker"));
        assert!(row.is_some_and(|row| row.contains(" starting ")), "{shown}");
        for wrong in ["35m", "Waits for", "Agent unavailable for worker ("] {
            assert!(!shown.contains(wrong), "{wrong}: {shown}");
        }
    }
    let unmanaged = assert_ok(adm(
        root.path(),
        &["create", "--json", "solo", "--no-repositories"],
    ));
    assert!(unmanaged.get("manager").is_none(), "{unmanaged}");
    // ADM-256: the list names each agent's bot, and nothing for a person's
    // agent or for a bot.
    let table = assert_ok_text(adm(root.path(), &["list"]));
    assert!(table.lines().next().unwrap().ends_with(" MANAGER"));
    let manager = |name: &str| {
        let row = table
            .lines()
            .find(|line| line.split_whitespace().next() == Some(name))
            .unwrap_or_else(|| panic!("{name}: {table}"));
        row.rsplit("  ").next().unwrap().to_owned()
    };
    for (name, expected) in [("worker", "boss"), ("worker-two", "boss"), ("solo", "—")] {
        assert_eq!(manager(name), expected, "{name}: {table}");
    }
    let listed = listed_workspace(root.path(), "worker");
    assert_eq!(
        (
            &listed["manager"],
            &listed["managerName"],
            &listed["createdBy"],
            &listed["createdByName"]
        ),
        (&bot["id"], &json!("boss"), &bot["id"], &json!("boss")),
        "{listed}"
    );
    assert!(
        listed_workspace(root.path(), "solo")
            .get("managerName")
            .is_none()
    );

    for (manager, expected) in [
        ("nobody", "workspace not found: nobody"),
        ("worker", "worker is a coding workspace"),
    ] {
        let refused = adm(
            root.path(),
            &[
                "create",
                "refused",
                "--no-repositories",
                "--manager",
                manager,
            ],
        );
        let stderr = String::from_utf8_lossy(&refused.stderr);
        assert!(!refused.status.success(), "{stderr}");
        assert!(stderr.contains(expected), "{stderr}");
    }
    let bot_managed = adm(
        root.path(),
        &["create", "sub-bot", "--role", "bot", "--manager", "boss"],
    );
    assert!(!bot_managed.status.success());
    assert_eq!(
        assert_ok(adm(root.path(), &["destroy", "--json", "boss", "--wait"]))["phase"],
        "deleted"
    );
    let destroyed = adm(
        root.path(),
        &["create", "late", "--no-repositories", "--manager", "boss"],
    );
    let stderr = String::from_utf8_lossy(&destroyed.stderr);
    assert!(!destroyed.status.success(), "{stderr}");
    assert!(stderr.contains("boss has been deleted"), "{stderr}");
}

#[test]
fn list_and_status_show_what_a_workspace_is_and_uses() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    // TASK-87/TASK-114: real bytes on disk from Longhorn, work + scratch.
    let gib = 1u64 << 30;
    fs::write(
        root.path().join("longhorn-volumes.json"),
        serde_json::json!({"items":[
            {"status":{"kubernetesStatus":{"namespace":workspace["namespace"],"pvcName":"work"},"actualSize":gib}},
            {"status":{"kubernetesStatus":{"namespace":workspace["namespace"],"pvcName":"workspace-abc-scratch"},"actualSize":gib / 2}},
            {"status":{"kubernetesStatus":{"namespace":"outline","pvcName":"data"},"actualSize":9 * gib}},
            // The shared repository bases volume: Longhorn names whichever
            // workspace last mounted it, through its read-only claim. It is
            // everyone's, not this workspace's (homelab, 2026-12-04).
            {"status":{"kubernetesStatus":{"namespace":workspace["namespace"],"pvcName":"repository-bases"},"actualSize":7 * gib}}
        ]})
        .to_string(),
    )
    .unwrap();

    // ADM-265: every container of all its Pods, the Docker engine's too.
    let pod = |namespace: &Value, containers: Value| json!({"metadata":{"namespace":namespace},"containers":containers});
    fs::write(
        root.path().join("pod-metrics.json"),
        json!({"items":[
            pod(&workspace["namespace"], json!([
                {"usage":{"cpu":"250m","memory":"512Mi"}},
                {"usage":{"cpu":"100000000n","memory":"256Mi"}},
            ])),
            pod(&workspace["namespace"], json!([{"usage":{"cpu":"1","memory":"1Gi"}}])),
            pod(&json!("adm-someone-else"), json!([{"usage":{"cpu":"5","memory":"9Gi"}}])),
        ]})
        .to_string(),
    )
    .unwrap();

    let list = adm(root.path(), &["list"]);
    assert!(list.status.success(), "{list:?}");
    let list = String::from_utf8_lossy(&list.stdout);
    let status = adm(root.path(), &["status", "demo"]);
    assert!(status.status.success(), "{status:?}");
    let status = String::from_utf8_lossy(&status.stdout);

    let status_expected = [
        "NAME",
        "ROLE",
        "HARNESS",
        "PHASE",
        "AGENT CONFIG",
        "RUNTIME",
        "ACTIVITY",
        "MANAGER",
        "DISK",
        "RELEASE",
        "NODE",
        "ID",
    ];
    let table = |text: &str| -> Vec<Vec<String>> {
        text.lines()
            .take(2)
            .map(|line| {
                line.split("  ")
                    .map(|cell| cell.trim().to_owned())
                    .filter(|cell| !cell.is_empty())
                    .collect()
            })
            .collect()
    };
    let shown = table(&status);
    assert_eq!(shown[0], status_expected);
    let id = workspace["id"].as_str().unwrap();
    assert_eq!(
        shown[1],
        [
            "demo",
            "coding",
            "pi",
            "ready",
            "enabled",
            "Ready",
            "unavailable",
            "—",
            "1.5Gi",
            "latest",
            "node-a",
            id
        ]
    );
    let shown = table(&list);
    assert_eq!(
        shown[0],
        [
            "CODING AGENTS",
            "TICKET",
            "ACTIVITY",
            "AGE",
            "CPU",
            "RAM",
            "DISK",
            "VERSION",
            "NODE",
            "MANAGER"
        ]
    );
    assert!(shown[1][3].ends_with('s'), "just created: {list}");
    assert_eq!(shown[1][..3], ["demo", "—", "unavailable"]);
    assert_eq!(
        shown[1][4..],
        ["1.4", "1.8Gi", "1.5Gi", "latest", "node-a", "—"]
    );
    // Without metrics-server there are dashes and the reason, and still a list.
    fs::write(root.path().join("no-metrics-server"), "").unwrap();
    let blind = assert_ok_text(adm(root.path(), &["list"]));
    assert_eq!(table(&blind)[1][4..7], ["—", "—", "1.5Gi"], "{blind}");
    assert!(
        blind.contains("CPU and RAM are unavailable: read Pod metrics"),
        "{blind}"
    );
    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(listed[0]["runtime_status"]["diskBytes"], gib + gib / 2);
    assert!(status.contains("workspace Pod has no valid IP address"));

    let details = assert_ok(adm(root.path(), &["status", "demo", "--json"]));
    assert_eq!(details["workspace"]["id"], workspace["id"]);
    assert_eq!(details["cluster"]["pods"][0]["status"]["phase"], "Running");
    assert_eq!(
        details["cluster"]["pods"][0]["status"]["conditions"][0]["status"], "False",
        "the shared summary must use the lifecycle directory observation"
    );
    assert_eq!(details["agent"]["status"], "unavailable");
}

/// ADM-295: only an `adm-scratch` that was read, and isn't Longhorn's, turns
/// off what needs Longhorn. Any doubt keeps it on.
#[test]
fn without_longhorn_a_create_checks_no_disk_and_the_disk_column_is_empty() {
    let root = fixture();
    let scratch_class = root.path().join("scratch-class");
    let calls = root.path().join("kubectl-all-calls");
    // No node has room, so a create gets past the check only if there is none.
    let gib = 1u64 << 30;
    fs::write(
        root.path().join("longhorn-nodes.json"),
        json!({"items":[{"metadata":{"name":"node-a"},"status":{"diskStatus":{"d":{"storageMaximum":100 * gib,"storageAvailable":gib}}}}]})
            .to_string(),
    )
    .unwrap();
    for doubt in [
        r#"{"provisioner":"driver.longhorn.io"}"#,
        "{}",
        r#"Error from server (NotFound): storageclasses.storage.k8s.io "adm-scratch" not found"#,
        r#"Error from server (Forbidden): storageclasses.storage.k8s.io "adm-scratch" is forbidden"#,
        "Unable to connect to the server: net/http: request canceled (Client.Timeout exceeded while awaiting headers)",
    ] {
        fs::write(&scratch_class, doubt).unwrap();
        let refused = adm(root.path(), &["create", "full", "--no-repositories"]);
        let stderr = String::from_utf8_lossy(&refused.stderr);
        assert!(!refused.status.success(), "{doubt}: {stderr}");
        assert!(
            stderr.contains("no room for a new workspace"),
            "{doubt}: {stderr}"
        );
    }
    fs::write(&scratch_class, r#"{"provisioner":"rancher.io/local-path"}"#).unwrap();
    fs::remove_file(&calls).unwrap();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    assert!(
        !fs::read_to_string(&calls)
            .unwrap()
            .contains("nodes.longhorn.io")
    );
    let runtime =
        |root: &Path| assert_ok(adm(root, &["list", "--json"]))[0]["runtime_status"].clone();
    let status = runtime(root.path());
    assert_eq!(status["diskUnavailable"], "needs Longhorn", "{status}");
    assert!(status["diskBytes"].is_null(), "{status}");
    assert!(status["diskError"].is_null(), "{status}");
    let table = assert_ok_text(adm(root.path(), &["status", "demo"]));
    let row = table.lines().nth(1).unwrap();
    assert!(!row.contains("unknown"), "{table}");

    // With Longhorn, or in doubt, the disk use shows as before.
    for doubt in [
        r#"{"provisioner":"driver.longhorn.io"}"#,
        "Unable to connect to the server: Client.Timeout exceeded",
    ] {
        fs::write(&scratch_class, doubt).unwrap();
        let status = runtime(root.path());
        assert_eq!(status["diskBytes"], 0, "{doubt}: {status}");
        assert!(status["diskUnavailable"].is_null(), "{doubt}: {status}");
    }
}

/// TASK-171 (TASK-114's remaining part): `adm status NAME` splits a
/// workspace's disk into repos, agent history, Docker, caches and other.
/// The parts add up to the DISK column.
#[test]
fn status_splits_a_workspaces_disk_into_what_uses_it() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    let namespace = workspace["namespace"].as_str().unwrap();
    let gib = 1u64 << 30;
    fs::write(
        root.path().join("longhorn-volumes.json"),
        json!({"items":[
            {"metadata":{"name":"v-work"},"status":{"kubernetesStatus":{"namespace":namespace,"pvcName":"work"},"actualSize":gib}},
            {"metadata":{"name":"v-scratch"},"status":{"kubernetesStatus":{"namespace":namespace,"pvcName":"workspace-abc-scratch"},"actualSize":gib / 2}},
            {"metadata":{"name":"v-docker"},"status":{"kubernetesStatus":{"namespace":namespace,"pvcName":"docker-abc-scratch"},"actualSize":2 * gib}},
        ]})
        .to_string(),
    )
    .unwrap();
    let adm_dir = root
        .path()
        .join("pv")
        .join(namespace)
        .join("workspace/.adm");
    for (path, bytes) in [
        ("repositories/owner/project/state", 300),
        ("git/owner/project/objects", 200),
        ("runtime/conversations/one.jsonl", 100),
        ("claude/config/projects/x.jsonl", 50),
        ("zsh/.zsh_history", 1000),
    ] {
        let path = adm_dir.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, vec![b'x'; bytes]).unwrap();
    }

    let status = assert_ok(adm(root.path(), &["status", "demo", "--json"]));
    assert_eq!(
        status["disk"],
        json!({
            "totalBytes": 3 * gib + gib / 2,
            "repos": 500,
            "agentHistory": 150,
            "docker": 2 * gib,
            "caches": gib / 2,
            "other": gib - 650,
        })
    );
    let text = assert_ok_text(adm(root.path(), &["status", "demo"]));
    assert!(
        text.contains("Disk 3.5Gi: repos 500 B, agent history 150 B, Docker 2.0Gi, caches 512.0Mi, other 1024.0Mi"),
        "{text}"
    );
}

#[test]
fn failed_pod_summary_keeps_observed_node_and_failure_cause() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "crashed", "--no-repositories"],
    ));
    fs::write(root.path().join("failed-pod"), "failed").unwrap();

    let output = adm(root.path(), &["status", "crashed"]);
    assert!(output.status.success(), "{output:?}");
    let output = String::from_utf8_lossy(&output.stdout);
    let row = output.lines().nth(1).unwrap();
    assert!(row.contains("NotReady (Failed)"), "{output}");
    assert!(row.contains("node-a"), "{output}");
    assert!(
        output.contains("workspace process exited unexpectedly"),
        "the observed Pod failure cause must remain visible: {output}"
    );
    assert!(
        !output.contains("Runtime unavailable:"),
        "a reported Failed Pod is an observed runtime state: {output}"
    );
}

/// ADM-314: what ended the agent's container is read from the Pod that the
/// lifecycle lists anyway. Nothing reads a log or asks once more.
#[test]
fn status_says_when_the_agents_container_restarted_and_why() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "helper", "--role", "bot"],
    ));
    // The agent's container next to a sidecar that restarted later and for
    // another reason, which is not the agent's.
    let pod = |state: Value, ended: Value, restarts: u64| {
        fs::write(
            root.path().join("pod-containers.json"),
            json!([
                {"name":"repositories","ready":true,"restartCount":7,"state":{"running":{"startedAt":"2026-12-24T18:00:00Z"}},
                 "lastState":{"terminated":{"exitCode":3,"reason":"Error","finishedAt":"2026-12-24T17:59:59Z"}}},
                {"name":"bot","ready":true,"restartCount":restarts,"state":state,"lastState":ended}
            ])
            .to_string(),
        )
        .unwrap();
    };
    let running = json!({"running":{"startedAt":"2026-12-24T16:18:09Z"}});
    let ended = |reason: &str, code: i64| {
        json!({"terminated":{"exitCode":code,"reason":reason,"message":"TOKEN=made-up",
            "startedAt":"2026-12-24T09:00:00Z","finishedAt":"2026-12-24T16:17:58Z"}})
    };
    let status = || {
        let json = assert_ok(adm(root.path(), &["status", "helper", "--json"]));
        let text = assert_ok_text(adm(root.path(), &["status", "helper"]));
        assert!(!text.contains("made-up"), "{text}");
        let line = text
            .lines()
            .find(|line| line.starts_with("Restarted: ") || line.starts_with("Not running: "))
            .map(str::to_owned);
        (
            json["workspace"]["runtime_status"]["lastRestart"].clone(),
            line,
        )
    };

    pod(running.clone(), json!({}), 0);
    assert_eq!(status(), (Value::Null, None));

    // Over the container's memory limit.
    pod(running.clone(), ended("OOMKilled", 137), 1);
    let (json, line) = status();
    assert_eq!(
        json,
        json!({"endedAt":"2026-12-24T16:17:58Z","startedAt":"2026-12-24T16:18:09Z",
            "reason":"out of memory","exitCode":137,"restarts":1})
    );
    let line = line.unwrap();
    assert!(
        line.starts_with("Restarted: 2026-12-24 16:18Z (") && line.ends_with("): out of memory"),
        "{line}"
    );

    // Node's own heap limit: a Pod shows only the exit code of an abort.
    let heap = "probably out of memory: exit code 134, as when Node reaches its own memory limit";
    pod(running.clone(), ended("Error", 134), 2);
    let (json, line) = status();
    assert_eq!(json["reason"], heap);
    let line = line.unwrap();
    assert!(
        line.ends_with(&format!("{heap} (2 restarts of this Pod)")),
        "{line}"
    );

    // One process went out of memory, but the container ended another way.
    pod(running.clone(), ended("OOMKilled", 1), 1);
    assert_eq!(status().0["reason"], "probably out of memory: exit code 1");

    // Anything else is told as it is, without a guess.
    for (reason, code, words) in [
        ("Error", 137, "killed: exit code 137"),
        ("Error", 1, "exit code 1"),
        ("Completed", 0, "exit code 0"),
        ("StartError", 128, "exit code 128 (StartError)"),
    ] {
        pod(running.clone(), ended(reason, code), 1);
        assert_eq!(status().0["reason"], words);
    }

    // Not back yet, so it hasn't restarted.
    pod(
        json!({"waiting":{"reason":"CrashLoopBackOff"}}),
        ended("OOMKilled", 137),
        3,
    );
    let (json, line) = status();
    assert_eq!(json["startedAt"], Value::Null);
    let line = line.unwrap();
    assert!(
        line.starts_with("Not running: ended 2026-12-24 16:17Z (")
            && line.ends_with("): out of memory (3 restarts of this Pod)"),
        "{line}"
    );

    // A list has it too, from its one read of all Pods.
    let calls = root.path().join("kubectl-all-calls");
    fs::remove_file(&calls).unwrap();
    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(
        listed[0]["runtime_status"]["lastRestart"]["reason"],
        "out of memory"
    );
    let calls = fs::read_to_string(&calls).unwrap();
    let calls: Vec<Value> = calls
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let of = |verb: &str, what: &str| {
        calls
            .iter()
            .filter(|call| call["args"][0] == verb && call["args"][1] == what)
            .count()
    };
    assert_eq!(of("get", "pods"), 1, "{calls:?}");
    assert!(
        calls.iter().all(|call| call["args"][0] != "logs"),
        "{calls:?}"
    );
}

#[test]
fn list_runtime_diagnostics_identify_the_workspace_row() {
    let root = fixture();
    let coding = assert_ok(adm(
        root.path(),
        &["create", "--json", "editor", "--no-repositories"],
    ));
    let bot = assert_ok(adm(
        root.path(),
        &["create", "--json", "supervisor", "--role", "bot"],
    ));

    let output = adm(root.path(), &["list"]);
    assert!(output.status.success(), "{output:?}");
    let output = String::from_utf8_lossy(&output.stdout);
    for (name, workspace) in [("editor", &coding), ("supervisor", &bot)] {
        let identity = format!("{name} ({})", workspace["id"].as_str().unwrap());
        assert!(
            output
                .lines()
                .any(|line| line.contains("Agent unavailable") && line.contains(&identity)),
            "missing diagnostic for {identity}: {output}"
        );
    }
}

#[test]
fn status_is_concise_and_inspect_and_json_preserve_the_full_record() {
    let root = fixture();
    let coding = assert_ok(adm(
        root.path(),
        &["create", "--json", "demo", "--no-repositories"],
    ));
    let bot = assert_ok(adm(
        root.path(),
        &["create", "--json", "supervisor", "--role", "bot"],
    ));

    let status = adm(root.path(), &["status", "demo"]);
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let status = String::from_utf8_lossy(&status.stdout);
    assert!(
        status.contains("NAME")
            && status.contains("ROLE")
            && status.contains("PHASE")
            && status.contains("AGENT CONFIG")
            && status.contains("RUNTIME")
            && status.contains("ACTIVITY")
            && status.contains("NODE")
            && status.contains("ID"),
        "{status}"
    );
    assert!(
        status.contains("demo")
            && status.contains("coding")
            && status.contains("Ready")
            && status.contains("unavailable")
            && status.contains("workspace Pod has no valid IP address")
            && status.contains("node-a")
            && status.contains("ContainersNotReady"),
        "{status}"
    );
    assert!(
        !status.contains("\"workspace\""),
        "status should be a concise human summary: {status}"
    );

    fs::write(root.path().join("ready-pod"), "ready").unwrap();
    let ready = adm(root.path(), &["status", "demo"]);
    assert!(
        ready.status.success(),
        "{}",
        String::from_utf8_lossy(&ready.stderr)
    );
    let ready = String::from_utf8_lossy(&ready.stdout);
    let pod_row = ready.lines().nth(1).unwrap_or("");
    assert!(
        pod_row.contains("Ready") && !pod_row.contains("NotReady"),
        "{ready}"
    );
    let ready_details = assert_ok(adm(root.path(), &["status", "demo", "--json"]));
    assert_eq!(
        ready_details["cluster"]["pods"][0]["status"]["conditions"][0]["status"],
        "True"
    );

    fs::remove_file(root.path().join("ready-pod")).unwrap();
    fs::write(root.path().join("init-waiting"), "waiting").unwrap();
    let init_waiting = adm(root.path(), &["status", "demo"]);
    assert!(
        init_waiting.status.success(),
        "{}",
        String::from_utf8_lossy(&init_waiting.stderr)
    );
    let init_waiting = String::from_utf8_lossy(&init_waiting.stdout);
    assert!(
        init_waiting.contains("ImagePullBackOff")
            && init_waiting.contains("could not pull setup image"),
        "{init_waiting}"
    );

    // A workspace that no node has room for says why (TASK-251).
    fs::remove_file(root.path().join("init-waiting")).unwrap();
    fs::write(root.path().join("unschedulable-pod"), "full").unwrap();
    let unschedulable = adm(root.path(), &["status", "demo"]);
    let unschedulable = String::from_utf8_lossy(&unschedulable.stdout);
    assert!(
        unschedulable
            .contains("Pod runtime: Unschedulable: 0/3 nodes are available: 3 Insufficient cpu."),
        "{unschedulable}"
    );
    fs::remove_file(root.path().join("unschedulable-pod")).unwrap();

    let full = assert_ok(adm(root.path(), &["status", "demo", "--json"]));
    assert_eq!(full["workspace"]["id"], coding["id"]);
    assert_eq!(full["cluster"]["pods"][0]["status"]["phase"], "Running");
    assert_eq!(full["agent"]["status"], "unavailable");
    assert_eq!(
        assert_ok(adm(root.path(), &["inspect", "demo", "--json"])),
        full
    );

    let inspect = adm(root.path(), &["inspect", "demo"]);
    assert!(
        inspect.status.success(),
        "{}",
        String::from_utf8_lossy(&inspect.stderr)
    );
    let inspect = String::from_utf8_lossy(&inspect.stdout);
    assert!(
        inspect.contains("Workspace")
            && inspect.contains("Namespace")
            && inspect.contains("Pod")
            && inspect.contains("workspace-123")
            && inspect.contains("Agent"),
        "{inspect}"
    );
    assert!(
        !inspect.contains("\"workspace\""),
        "inspect should label details for people: {inspect}"
    );

    let bot_status = adm(root.path(), &["status", "supervisor"]);
    assert!(
        bot_status.status.success(),
        "{}",
        String::from_utf8_lossy(&bot_status.stderr)
    );
    let bot_status = String::from_utf8_lossy(&bot_status.stdout);
    assert!(
        bot_status.contains("bot")
            && bot_status.contains("unavailable")
            && bot_status.contains("workspace Pod has no valid IP address"),
        "{bot_status}"
    );
    assert_eq!(
        assert_ok(adm(root.path(), &["status", "supervisor", "--json"]))["workspace"]["id"],
        bot["id"]
    );
    let bot_inspect = adm(root.path(), &["inspect", "supervisor"]);
    assert!(
        bot_inspect.status.success(),
        "{}",
        String::from_utf8_lossy(&bot_inspect.stderr)
    );
    let bot_inspect = String::from_utf8_lossy(&bot_inspect.stdout);
    assert!(bot_inspect.contains("Pod"), "{bot_inspect}");

    assert_eq!(
        assert_ok(adm(root.path(), &["destroy", "--json", "demo", "--wait"]))["phase"],
        "deleted"
    );
    let deleted = adm(root.path(), &["status", "demo"]);
    assert!(
        deleted.status.success(),
        "{}",
        String::from_utf8_lossy(&deleted.stderr)
    );
    assert!(String::from_utf8_lossy(&deleted.stdout).contains("deleted"));
    let deleted_inspect = adm(root.path(), &["inspect", "demo"]);
    assert!(
        deleted_inspect.status.success(),
        "{}",
        String::from_utf8_lossy(&deleted_inspect.stderr)
    );
    let deleted_inspect = String::from_utf8_lossy(&deleted_inspect.stdout);
    assert!(
        deleted_inspect.contains("Runtime: destroyed")
            && !deleted_inspect.contains("Location: management host"),
        "{deleted_inspect}"
    );
    let missing = adm(root.path(), &["status", "never-created"]);
    assert!(
        !missing.status.success(),
        "missing resources must remain distinguishable from tombstones"
    );
}

#[test]
fn status_uses_workspace_pod_data_instead_of_a_host_runner() {
    let root = fixture();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let runner_url = format!("http://{}", listener.local_addr().unwrap());

    let created = adm(
        root.path(),
        &[
            "create",
            "supervisor",
            "--role",
            "bot",
            "--model",
            "faux/faux-1",
        ],
    );
    assert!(
        created.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&created.stdout),
        String::from_utf8_lossy(&created.stderr)
    );
    let status = adm_with_runner(root.path(), &runner_url, &["status", "supervisor"]);
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let status = String::from_utf8_lossy(&status.stdout);
    assert!(status.contains("Agent unavailable"), "{status}");
    assert!(
        status.contains("workspace Pod has no valid IP address"),
        "{status}"
    );
    assert!(
        matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
        "status must not query a management-host agent runner"
    );
}

#[test]
fn retrying_a_partially_applied_creation_resumes_the_same_workspace() {
    let root = fixture();
    fs::write(root.path().join("fail-wait-once"), "fail").unwrap();

    let first = adm(root.path(), &["create", "retry-me", "--no-repositories"]);
    assert!(
        !first.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&first.stdout),
        String::from_utf8_lossy(&first.stderr)
    );
    let failed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert!(
        failed.as_array().is_some_and(|items| !items.is_empty()),
        "creation failed before being recorded: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    let original_id = failed[0]["id"].as_str().unwrap();
    assert_eq!(failed[0]["phase"], "failed");
    let failed_list = adm(root.path(), &["list"]);
    let failed_status = adm(root.path(), &["status", "retry-me"]);
    assert!(failed_list.status.success(), "{failed_list:?}");
    assert!(failed_status.status.success(), "{failed_status:?}");
    let failed_list_row = String::from_utf8_lossy(&failed_list.stdout)
        .lines()
        .nth(1)
        .unwrap()
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let failed_status_row = String::from_utf8_lossy(&failed_status.stdout)
        .lines()
        .nth(1)
        .unwrap()
        .split_whitespace()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    assert_eq!(failed_list_row[..3], ["retry-me", "—", "failed"]);
    assert_eq!(failed_status_row[3], "failed");
    assert_eq!(failed_status_row[5], "Ready");

    let retried = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "retry-me",
            "--no-repositories",
            "--operation-id",
            failed[0]["creation_operation_id"].as_str().unwrap(),
        ],
    ));
    assert_eq!(retried["phase"], "ready");
    assert_eq!(retried["id"], original_id);
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json"]))[0]["id"],
        original_id
    );
}

#[test]
fn overlapping_create_retries_report_the_in_progress_operation() {
    let root = fixture();
    let args = ["create", "--json", "retry-overlap", "--no-repositories"];
    fs::write(root.path().join("fail-wait-once"), "fail").unwrap();
    assert!(!adm(root.path(), &args).status.success());
    let original = assert_ok(adm(root.path(), &["list", "--json"]))[0].clone();
    let mut spec = original.clone();
    for field in [
        "id",
        "namespace",
        "phase",
        "creation_operation_id",
        "deletion_operation_id",
        "created_at",
        "last_error",
        "runtime_status",
        "activity",
        "effective_model",
        "requested_model",
        "release",
        // Report-only since TASK-240: pi, claude+pi or claude.
        "harness",
        // The admitted list; the create asked for none by name (ADM-218).
        "connectors",
    ] {
        spec.as_object_mut().unwrap().remove(field);
    }
    let url = fs::read_to_string(root.path().join("lifecycle-url")).unwrap();
    fs::write(root.path().join("delay-readiness"), "hold").unwrap();
    let active_operation = "bc4626e1-b651-4272-9754-c2f8f9df1d5f";
    let responses = std::thread::scope(|scope| {
        let retry = scope.spawn(|| {
            let mut retry = args.to_vec();
            retry.extend(["--operation-id", active_operation]);
            adm(root.path(), &retry)
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !root.path().join("entered-readiness").exists() {
            assert!(
                std::time::Instant::now() < deadline,
                "retry never reached readiness"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let responses = [
            "8ef19bae-74ac-4d30-9c7b-d781d84486b7",
            original["creation_operation_id"].as_str().unwrap(),
        ]
        .map(|operation_id| {
            let response = reqwest::blocking::Client::new()
                .post(format!("{url}/v1/operations"))
                .bearer_auth("fixture-lifecycle-token")
                .json(&serde_json::json!({"operationId":operation_id,"kind":"create","spec":spec}))
                .send()
                .unwrap();
            (response.status(), response.text().unwrap())
        });
        fs::write(root.path().join("release-readiness"), "continue").unwrap();
        let ready = assert_ok(retry.join().unwrap());
        assert_eq!(ready["id"], original["id"]);
        responses
    });
    for (status, body) in responses {
        assert_eq!(status, 400, "{body}");
        assert!(body.contains("creation is already in progress"), "{body}");
        assert!(body.contains(active_operation), "{body}");
    }
    let workspaces = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(workspaces.as_array().unwrap().len(), 1);
    assert_eq!(workspaces[0]["id"], original["id"]);
    assert_eq!(workspaces[0]["phase"], "ready");
}

#[test]
fn stale_failed_create_replay_cannot_resume_a_replacement_with_the_same_name() {
    let root = fixture();
    let args = ["create", "retry-deleted", "--no-repositories"];
    fs::write(root.path().join("fail-wait-once"), "fail").unwrap();
    assert!(!adm(root.path(), &args).status.success());
    let original = assert_ok(adm(root.path(), &["list", "--json"]))[0].clone();
    assert_ok(adm(
        root.path(),
        &["destroy", "--json", "retry-deleted", "--wait"],
    ));

    fs::write(root.path().join("fail-wait-once"), "fail").unwrap();
    assert!(!adm(root.path(), &args).status.success());
    let replacement = assert_ok(adm(root.path(), &["list", "--json"]))[0].clone();
    assert_ne!(replacement["id"], original["id"]);
    assert_eq!(replacement["phase"], "failed");

    let mut replay = args.to_vec();
    replay.extend([
        "--operation-id",
        original["creation_operation_id"].as_str().unwrap(),
    ]);
    let stale = adm(root.path(), &replay);
    assert!(!stale.status.success());
    let workspaces = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(workspaces.as_array().unwrap().len(), 1);
    assert_eq!(workspaces[0], replacement);
    assert!(String::from_utf8_lossy(&stale.stderr).contains("deleted"));
}

#[test]
fn retrying_creation_refuses_to_overwrite_a_namespace_with_changed_ownership() {
    let root = fixture();
    fs::write(root.path().join("fail-wait-once"), "fail").unwrap();
    let first = adm(root.path(), &["create", "retry-safe", "--no-repositories"]);
    assert!(!first.status.success());
    let failed = assert_ok(adm(root.path(), &["list", "--json"]));
    let namespace = failed[0]["namespace"].as_str().unwrap();
    let cluster_path = root.path().join("cluster.json");
    let mut cluster: Value = serde_json::from_slice(&fs::read(&cluster_path).unwrap()).unwrap();
    cluster[namespace]["metadata"]["labels"]["adm.dev/workspace-id"] = "someone-else".into();
    replace_file(&cluster_path, &serde_json::to_vec(&cluster).unwrap());

    let retry = adm(
        root.path(),
        &[
            "create",
            "retry-safe",
            "--no-repositories",
            "--operation-id",
            failed[0]["creation_operation_id"].as_str().unwrap(),
        ],
    );
    assert!(
        !retry.status.success(),
        "retry must refuse a namespace with changed ownership"
    );
    assert!(String::from_utf8_lossy(&retry.stderr).contains("ownership"));
    let cluster: Value = serde_json::from_slice(&fs::read(&cluster_path).unwrap()).unwrap();
    assert_eq!(
        cluster[namespace]["metadata"]["labels"]["adm.dev/workspace-id"],
        "someone-else"
    );
}

#[test]
fn destruction_refuses_a_namespace_whose_immutable_ownership_changed() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "safe", "--no-repositories"],
    ));
    let cluster_path = root.path().join("cluster.json");
    let mut cluster: Value = serde_json::from_slice(&fs::read(&cluster_path).unwrap()).unwrap();
    cluster[workspace["namespace"].as_str().unwrap()]["metadata"]["labels"]["adm.dev/workspace-id"] =
        "someone-else".into();
    replace_file(&cluster_path, &serde_json::to_vec(&cluster).unwrap());
    let output = adm(root.path(), &["destroy", "safe", "--wait"]);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("ownership"));
    assert_eq!(
        assert_ok(adm(root.path(), &["list", "--json"]))[0]["phase"],
        "deleting"
    );
}

#[test]
fn herdr_watch_only_destroys_on_an_explicit_workspace_closed_event() {
    use std::io::BufRead;

    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "herdr-owned", "--no-repositories"],
    ));
    let other_workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "herdr-other", "--no-repositories"],
    ));
    let stale_workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "herdr-stale", "--no-repositories"],
    ));
    let same_id_other_session = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "herdr-other-session",
            "--no-repositories",
        ],
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "herdr-owned", "space-123"],
        &root.path().join("herdr.sock"),
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "herdr-other", "space-456"],
        &root.path().join("herdr.sock"),
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "herdr-stale", "space-missing"],
        &root.path().join("herdr.sock"),
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "herdr-other-session", "space-123"],
        &root.path().join("different-session.sock"),
    ));
    let socket = root.path().join("herdr.sock");
    let expected_workspace = workspace["id"].as_str().unwrap().to_owned();
    let herdr = FakeHerdr::start(&socket, move |listener| {
        let (mut reader, subscribe) = listener.accept();
        let mut writer = reader.get_ref().try_clone().unwrap();
        assert_eq!(subscribe["method"], "events.subscribe");
        assert_eq!(
            subscribe["params"]["subscriptions"][0]["type"],
            "workspace.closed"
        );
        // A notification can arrive before the subscribe response; subsequent closes
        // arrive as event envelopes on the same subscribed connection.
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "event":"workspace_closed",
                "data":{"type":"workspace_closed","workspace_id":"space-123"}
            })
        );
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "event":"workspace_closed",
                "data":{"type":"workspace_closed","workspace_id":"space-123"}
            })
        );
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "id":subscribe["id"],"result":{"type":"subscription_started"}
            })
        );
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "event":"workspace_closed",
                "data":{"type":"workspace_closed","workspace_id":"space-123"}
            })
        );
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "event":"workspace_closed",
                "data":{"type":"workspace_closed","workspace_id":"unbound-space"}
            })
        );
        let _ = writeln!(
            writer,
            "{}",
            serde_json::json!({
                "event":"workspace_closed",
                "data":{"type":"workspace_closed","workspace_id":"space-456"}
            })
        );
        reader
            .get_mut()
            .set_read_timeout(Some(std::time::Duration::from_millis(500)))
            .unwrap();
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => {}
            Ok(_) => panic!("watcher sent an unexpected request: {line}"),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::ConnectionReset
                ) => {}
            Err(error) => panic!("failed while checking for unexpected requests: {error}"),
        }
        // Closing the subscribed connection makes watch exit after processing events.
        expected_workspace
    });

    let mut watcher = adm_command();
    watcher
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args(["herdr", "watch", "--socket"])
        .arg(&socket)
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket);
    configure_lifecycle(&mut watcher, root.path());
    let output = watcher.output().expect("run public Herdr watcher");
    let expected_workspace = herdr.finish(&output);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("\"status\":\"watching\""), "{stdout}");
    assert!(
        stdout.contains(&expected_workspace),
        "stdout={stdout}\nstderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        stdout.matches("\"status\":\"accepted\"").count(),
        2,
        "{stdout}"
    );
    assert!(
        stdout.contains(workspace["id"].as_str().unwrap()),
        "{stdout}"
    );
    assert!(
        stdout.contains(other_workspace["id"].as_str().unwrap()),
        "{stdout}"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("socket closed"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let remaining = assert_ok(adm(root.path(), &["list", "--json"]));
    assert!(remaining.as_array().unwrap().iter().any(|workspace| {
        workspace["id"] == stale_workspace["id"] && workspace["phase"] == "ready"
    }));
    assert!(remaining.as_array().unwrap().iter().any(|workspace| {
        workspace["id"] == same_id_other_session["id"] && workspace["phase"] == "ready"
    }));
    for name in ["herdr-owned", "herdr-other"] {
        let phase = assert_ok(adm(root.path(), &["status", name, "--json"]))["workspace"]["phase"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(matches!(phase.as_str(), "deleting" | "deleted"));
    }
    assert_ne!(workspace["id"], other_workspace["id"]);
}

#[test]
fn herdr_watch_replays_a_received_close_after_cleanup_failure() {
    fn receipt_path(root: &Path, workspace_id: &str) -> PathBuf {
        let hash = workspace_id
            .bytes()
            .fold(0xcbf29ce484222325u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
            });
        root.join("state")
            .join(format!("herdr-closed-{hash:016x}.json"))
    }

    fn fake_socket(path: &Path, close_space: Option<&'static str>) -> FakeHerdr<()> {
        FakeHerdr::start(path, move |listener| {
            let (mut reader, subscribe) = listener.accept();
            let writer = reader.get_mut();
            assert_eq!(subscribe["method"], "events.subscribe");
            let _ = writeln!(
                writer,
                "{}",
                serde_json::json!({"id":subscribe["id"],"result":{"type":"subscription_started"}})
            );
            if let Some(space) = close_space {
                let _ = writeln!(
                    writer,
                    "{}",
                    serde_json::json!({
                        "event":"workspace_closed",
                            "data":{"type":"workspace_closed","workspace_id":space}
                    })
                );
            }
        })
    }

    fn watch(root: &Path, socket: &Path) -> Output {
        let mut command = adm_command();
        command
            .arg("--state-dir")
            .arg(root.join("state"))
            .arg("--kubectl")
            .arg(root.join("kubectl"))
            .args(["herdr", "watch", "--socket"])
            .arg(socket)
            .env("HERDR_ENV", "1")
            .env("HERDR_SOCKET_PATH", socket);
        configure_lifecycle(&mut command, root);
        command.output().expect("run public Herdr watcher")
    }

    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "journaled", "--no-repositories"],
    ));
    let other_workspace = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "journaled-other-session",
            "--no-repositories",
        ],
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "journaled", "space-journal"],
        &root.path().join("herdr-first.sock"),
    ));
    let other_socket = root.path().join("herdr-second.sock");
    assert_ok(adm_in_herdr(
        root.path(),
        &[
            "herdr",
            "bind",
            "journaled-other-session",
            "space-other-session",
        ],
        &other_socket,
    ));
    let lifecycle_url_path = root.path().join("lifecycle-url");
    let lifecycle_url = fs::read_to_string(&lifecycle_url_path).unwrap();
    fs::write(&lifecycle_url_path, "http://127.0.0.1:1").unwrap();

    let first_socket = root.path().join("herdr-first.sock");
    let first_server = fake_socket(&first_socket, Some("space-journal"));
    let failed_cleanup = watch(root.path(), &first_socket);
    first_server.finish(&failed_cleanup);
    assert!(!failed_cleanup.status.success());
    assert!(
        String::from_utf8_lossy(&failed_cleanup.stderr).contains("lifecycle service unavailable")
    );
    let first_receipt = receipt_path(root.path(), workspace["id"].as_str().unwrap());
    assert!(first_receipt.exists());

    fs::write(&lifecycle_url_path, lifecycle_url).unwrap();
    let other_event = r#"{"event":"workspace_closed","data":{"type":"workspace_closed","workspace_id":"space-other-session"}}"#;
    let other_cleanup = adm_in_herdr_with_input(
        root.path(),
        &["herdr", "events"],
        &format!("{other_event}\n"),
        &other_socket,
    );
    assert!(
        other_cleanup.status.success(),
        "{}",
        String::from_utf8_lossy(&other_cleanup.stderr)
    );
    let other_receipt = receipt_path(root.path(), other_workspace["id"].as_str().unwrap());
    assert!(!other_receipt.exists());
    assert!(
        first_receipt.exists(),
        "another session cleared this pending close receipt"
    );

    let retry_socket = root.path().join("herdr-retry.sock");
    let retry_server = fake_socket(&retry_socket, None);
    let recovered_cleanup = watch(root.path(), &retry_socket);
    retry_server.finish(&recovered_cleanup);
    let stdout = String::from_utf8_lossy(&recovered_cleanup.stdout);
    assert!(stdout.contains("\"status\":\"accepted\""), "{stdout}");
    assert!(!first_receipt.exists());
    // --all: a delete that already finished drops out of the default listing.
    let remaining = assert_ok(adm(root.path(), &["list", "--json", "--all"]));
    // Cleanup runs in the background, so a workspace may be mid-delete, deleted,
    // or already gone from the list.
    for workspace in [&workspace, &other_workspace] {
        if let Some(entry) = remaining
            .as_array()
            .unwrap()
            .iter()
            .find(|entry| entry["id"] == workspace["id"])
        {
            assert!(matches!(
                entry["phase"].as_str().unwrap(),
                "deleting" | "deleted"
            ));
        }
    }
}

#[test]
fn browser_refuses_to_enter_a_namespace_whose_immutable_ownership_changed() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "browser-safe", "--no-repositories"],
    ));
    let cluster_path = root.path().join("cluster.json");
    let mut cluster: Value = serde_json::from_slice(&fs::read(&cluster_path).unwrap()).unwrap();
    cluster[workspace["namespace"].as_str().unwrap()]["metadata"]["labels"]["adm.dev/workspace-id"] =
        "someone-else".into();
    replace_file(&cluster_path, &serde_json::to_vec(&cluster).unwrap());

    let output = adm(
        root.path(),
        &["browser", "browser-safe", "http://127.0.0.1:3000"],
    );
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("ownership"));
}

#[test]
fn browser_screenshot_is_saved_on_the_client() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "ws", "--no-repositories"],
    ));
    let shot = root.path().join("x.png");
    let output = adm_from(
        root.path(),
        Some(root.path()),
        &[
            "browser",
            "ws",
            "http://localhost:8080",
            "--screenshot",
            "./x.png",
        ],
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "stderr={stderr}");
    let bytes = fs::read(&shot).unwrap_or_else(|_| {
        panic!(
            "expected a client PNG at {}, stderr={stderr}",
            shot.display()
        )
    });
    assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert!(
        bytes
            .windows(b"fixture-png".len())
            .any(|window| window == b"fixture-png"),
        "screenshot bytes did not come from the workspace"
    );
    let stderr_lower = stderr.to_ascii_lowercase();
    assert!(!stderr_lower.contains("dbus"), "{stderr}");
    assert!(!stderr_lower.contains("oom score"), "{stderr}");

    let verbose = adm_from(
        root.path(),
        Some(root.path()),
        &[
            "browser",
            "ws",
            "http://localhost:8080",
            "--screenshot",
            "./verbose.png",
            "--verbose",
        ],
    );
    assert!(
        verbose.status.success(),
        "{}",
        String::from_utf8_lossy(&verbose.stderr)
    );
    let verbose_stderr = String::from_utf8_lossy(&verbose.stderr).to_ascii_lowercase();
    assert!(verbose_stderr.contains("dbus"), "{verbose_stderr}");
    assert!(verbose_stderr.contains("oom score"), "{verbose_stderr}");
    assert_eq!(
        &fs::read(root.path().join("verbose.png")).unwrap()[..8],
        b"\x89PNG\r\n\x1a\n"
    );

    let help = adm_command().args(["browser", "--help"]).output().unwrap();
    assert!(help.status.success());
    let help_text = String::from_utf8(help.stdout).unwrap();
    assert!(
        help_text.contains("Save a PNG of the page to this path on the client"),
        "{help_text}"
    );
}

#[test]
fn browser_screenshot_fails_clearly_when_the_client_path_or_chromium_fails() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "ws", "--no-repositories"],
    ));
    let assert_one_line = |output: Output, expected: &str| {
        assert!(!output.status.success(), "expected failure");
        let stderr = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<_> = stderr
            .lines()
            .filter(|line| !line.trim().is_empty())
            .collect();
        assert_eq!(lines.len(), 1, "{stderr}");
        let line = lines[0].to_ascii_lowercase();
        assert!(!line.contains("dbus"), "{stderr}");
        assert!(!line.contains("oom score"), "{stderr}");
        assert!(lines[0].contains(expected), "{stderr}");
    };

    let unwritable = adm_from(
        root.path(),
        Some(root.path()),
        &[
            "browser",
            "ws",
            "http://localhost:8080",
            "--screenshot",
            "./missing-dir/x.png",
        ],
    );
    assert_one_line(unwritable, "cannot save screenshot");

    fs::write(root.path().join("browser-chromium-fail"), "1").unwrap();
    let failed = adm_from(
        root.path(),
        Some(root.path()),
        &[
            "browser",
            "ws",
            "http://localhost:8080",
            "--screenshot",
            "./failed.png",
        ],
    );
    assert_one_line(failed, "navigation failed");
    assert!(!root.path().join("failed.png").exists());
    fs::remove_file(root.path().join("browser-chromium-fail")).unwrap();

    fs::write(root.path().join("browser-omit-file"), "1").unwrap();
    let omitted = adm_from(
        root.path(),
        Some(root.path()),
        &[
            "browser",
            "ws",
            "http://localhost:8080",
            "--screenshot",
            "./omitted.png",
        ],
    );
    assert_one_line(omitted, "screenshot was not written");
    assert!(!root.path().join("omitted.png").exists());
}

#[test]
fn herdr_schema_workspace_closed_event_destroys_only_its_bound_workspace() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "herdr-owned", "--no-repositories"],
    ));
    assert_ok(adm_in_herdr(
        root.path(),
        &["herdr", "bind", "herdr-owned", "space-123"],
        &root.path().join("events.sock"),
    ));

    let event = r#"{"event":"workspace_closed","data":{"type":"workspace_closed","workspace_id":"space-123"}}"#;
    let output = adm_in_herdr_with_input(
        root.path(),
        &["herdr", "events"],
        &format!("{event}\n"),
        &root.path().join("events.sock"),
    );
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let receipt: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(matches!(
        receipt["status"].as_str().unwrap(),
        "accepted" | "completed"
    ));
    let phase =
        assert_ok(adm(root.path(), &["status", "herdr-owned", "--json"]))["workspace"]["phase"]
            .as_str()
            .unwrap()
            .to_owned();
    assert!(matches!(phase.as_str(), "deleting" | "deleted"));
    let cluster: Value =
        serde_json::from_slice(&fs::read(root.path().join("cluster.json")).unwrap()).unwrap();
    if phase == "deleted" {
        assert!(
            cluster
                .get(workspace["namespace"].as_str().unwrap())
                .is_none()
        );
    }
}

#[test]
fn herdr_bind_renames_the_explicit_space_and_scopes_ownership_to_its_session() {
    let root = fixture();
    let lifecycle_url = fs::read_to_string(root.path().join("lifecycle-url")).unwrap();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "bound-project", "--no-repositories"],
    ));
    let prior_shell = root.path().join("prior-shell");
    let prior_args = root.path().join("prior-shell-args");
    let prior_marker = root.path().join("prior-shell-marker");
    fs::write(
        &prior_shell,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nprintf '%s\\n' \"${{ADM_HERDR_INITIAL_PANE-unset}}\" > '{}'\n",
            prior_args.display(),
            prior_marker.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&prior_shell, fs::Permissions::from_mode(0o755)).unwrap();
    fs::create_dir_all(root.path().join("config/herdr")).unwrap();
    fs::write(
        root.path().join("config/herdr/config.toml"),
        format!(
            "# user setting\n[terminal]\ndefault_shell = \"{}\"\nshell_mode = \"login\"\n",
            prior_shell.display()
        ),
    )
    .unwrap();
    let calls = root.path().join("herdr-calls");
    // The fixture models the running Herdr server: it only sees config.toml as
    // of its last `server reload-config`, like stock Herdr 0.9.
    let live_config = root.path().join("herdr-live-config.toml");
    let herdr = root.path().join("herdr-bin/herdr");
    fs::write(
        &herdr,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{}'\nif [ \"$1 $2\" = 'workspace get' ]; then printf '{{\"result\":{{\"workspace\":{{\"workspace_id\":\"%s\"}}}}}}\\n' \"$3\"; fi\nif [ \"$1 $2\" = 'server reload-config' ]; then cp \"$XDG_CONFIG_HOME/herdr/config.toml\" '{}'; printf '{{\"result\":{{\"diagnostics\":[],\"status\":\"applied\",\"type\":\"config_reload\"}}}}\\n'; fi\n",
            calls.display(),
            live_config.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&herdr, fs::Permissions::from_mode(0o755)).unwrap();
    let socket = root.path().join("herdr-session-a.sock");
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .env(
            "PATH",
            format!(
                "{}:{}",
                root.path().join("herdr-bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"));
    configure_lifecycle(&mut command, root.path());
    command.args(["herdr", "bind", "bound-project", "w1"]);
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let calls = fs::read_to_string(calls).unwrap();
    assert!(
        calls
            .lines()
            .any(|call| call == "workspace rename w1 bound-project"),
        "{calls}"
    );
    let stored = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(stored[0]["id"], workspace["id"]);
    assert!(
        stored[0]["herdr_space"]
            .as_str()
            .unwrap()
            .contains("herdr-session-a.sock")
    );
    let config_path = root.path().join("config/herdr/config.toml");
    let enabled = fs::read_to_string(&config_path).unwrap();
    assert!(enabled.contains("herdr-shell-router"), "{enabled}");
    assert_eq!(
        fs::read_to_string(&live_config).unwrap(),
        enabled,
        "the running Herdr server must load the router before new panes open"
    );
    assert!(enabled.contains("shell_mode = \"login\""), "{enabled}");
    assert!(enabled.contains("# user setting"), "{enabled}");
    fs::create_dir_all(root.path().join("config/adm")).unwrap();
    fs::write(
        root.path().join("config/adm/config.json"),
        serde_json::to_vec(&serde_json::json!({
            "lifecycle": {
                "url": fs::read_to_string(root.path().join("lifecycle-url")).unwrap(),
                "forward": false,
                "namespace": "adm-system",
                "kubectl": root.path().join("kubectl"),
                "kubeconfig": "fixture-kubeconfig",
                "tokenFile": root.path().join("lifecycle-token")
            }
        }))
        .unwrap(),
    )
    .unwrap();
    let initial_pane = adm_in_herdr(root.path(), &["herdr", "route-shell", "--"], &socket);
    assert!(
        initial_pane.status.success(),
        "{}",
        String::from_utf8_lossy(&initial_pane.stderr)
    );
    assert_eq!(fs::read_to_string(&prior_args).unwrap(), "\n");
    assert_eq!(fs::read_to_string(&prior_marker).unwrap(), "unset\n");
    let mut bound_pane = adm_command();
    bound_pane
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .env("HERDR_WORKSPACE_ID", "w1")
        .env(
            "PATH",
            format!(
                "{}:{}",
                root.path().join("herdr-bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"));
    bound_pane.args(["herdr", "route-shell", "--"]);
    let bound_pane = bound_pane.output().unwrap();
    assert!(
        bound_pane.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&bound_pane.stdout),
        String::from_utf8_lossy(&bound_pane.stderr)
    );
    let exec: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    assert_eq!(
        exec[exec
            .as_array()
            .unwrap()
            .iter()
            .position(|arg| arg == "-n")
            .unwrap()
            + 1],
        workspace["namespace"]
    );
    assert!(exec.as_array().unwrap().iter().any(|arg| arg == "/repos"));
    fs::write(root.path().join("lifecycle-url"), "http://127.0.0.1:1").unwrap();
    let client_config_path = root.path().join("config/adm/config.json");
    let mut client_config: Value =
        serde_json::from_slice(&fs::read(&client_config_path).unwrap()).unwrap();
    client_config["lifecycle"]["forward"] = true.into();
    fs::write(
        &client_config_path,
        serde_json::to_vec(&client_config).unwrap(),
    )
    .unwrap();
    let unbound = adm_command()
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .env("HERDR_WORKSPACE_ID", "unbound-space")
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args(["herdr", "route-shell", "--", "passed-argument"])
        .output()
        .unwrap();
    assert!(
        unbound.status.success(),
        "{}",
        String::from_utf8_lossy(&unbound.stderr)
    );
    fs::write(root.path().join("lifecycle-url"), lifecycle_url).unwrap();
    assert_eq!(
        fs::read_to_string(&prior_args).unwrap(),
        "passed-argument\n"
    );
    let disabled = adm(root.path(), &["herdr", "disable"]);
    assert!(
        disabled.status.success(),
        "{}",
        String::from_utf8_lossy(&disabled.stderr)
    );
    let restored = fs::read_to_string(&config_path).unwrap();
    assert!(restored.contains(&format!("default_shell = \"{}\"", prior_shell.display())));
    assert_eq!(
        fs::read_to_string(&live_config).unwrap(),
        restored,
        "disable must make the running Herdr server stop routing new panes"
    );
    assert!(restored.contains("shell_mode = \"login\""));
    let updated_shell = root.path().join("updated-shell");
    fs::write(
        &config_path,
        format!(
            "# updated by the user\n[terminal]\ndefault_shell = \"{}\"\nshell_mode = \"login\"\n",
            updated_shell.display()
        ),
    )
    .unwrap();
    let rebound = adm_in_herdr(
        root.path(),
        &["herdr", "bind", "bound-project", "w1"],
        &socket,
    );
    assert!(
        rebound.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&rebound.stdout),
        String::from_utf8_lossy(&rebound.stderr)
    );
    let disabled_again = adm(root.path(), &["herdr", "disable"]);
    assert!(
        disabled_again.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&disabled_again.stdout),
        String::from_utf8_lossy(&disabled_again.stderr)
    );
    let restored_again = fs::read_to_string(&config_path).unwrap();
    assert!(
        restored_again.contains(&format!("default_shell = \"{}\"", updated_shell.display())),
        "{restored_again}"
    );
    assert!(restored_again.contains("# updated by the user"));
    let second_device = root.path().join("second-device");
    let separate = adm_command()
        .env("XDG_CONFIG_HOME", second_device.join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .arg("--state-dir")
        .arg(second_device.join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args(["herdr", "status", "--json"])
        .output()
        .unwrap();
    assert!(
        separate.status.success(),
        "{}",
        String::from_utf8_lossy(&separate.stderr)
    );
    let separate: Value = serde_json::from_slice(&separate.stdout).unwrap();
    assert_eq!(separate["binding_count"], 0);
    assert_eq!(separate["pane_routing"], "disabled");
    assert_eq!(separate["event_delivery"], "unavailable");
}

#[test]
fn herdr_open_returns_ids_from_a_stock_protocol_workspace_create_response() {
    let root = fixture();
    let local_cwd = root.path().join("local-project");
    fs::create_dir_all(&local_cwd).unwrap();
    let expected_cwd = local_cwd.clone();
    let socket = root.path().join("herdr-create.sock");
    let herdr = FakeHerdr::start(&socket, move |listener| {
        let (mut reader, request) = listener.accept();
        assert_eq!(request["method"], "workspace.create");
        assert_eq!(request["params"]["label"], "api-project");
        assert_eq!(
            request["params"]["cwd"],
            expected_cwd.to_string_lossy().as_ref()
        );
        assert_eq!(request["params"]["focus"], false);
        assert_eq!(
            request["params"]["env"],
            serde_json::json!({"ADM_HERDR_INITIAL_PANE":"local"})
        );
        let workspace = serde_json::json!({
            "workspace_id":"w22","number":2,"label":"api-project","focused":false,
            "pane_count":1,"tab_count":1,"active_tab_id":"w22:t3","agent_status":"idle"
        });
        let tab = serde_json::json!({
            "tab_id":"w22:t3","workspace_id":"w22","number":1,"label":"api-project",
            "focused":false,"pane_count":1,"agent_status":"idle"
        });
        let pane = serde_json::json!({
            "pane_id":"w22:p7","terminal_id":"term-7","workspace_id":"w22","tab_id":"w22:t3",
            "focused":false,"agent_status":"idle","revision":1
        });
        writeln!(
            reader.get_mut(),
            "{}",
            serde_json::json!({
                "id":request["id"],"result":{"type":"workspace_created","workspace":workspace,"tab":tab,"root_pane":pane}
            })
        )
        .unwrap();
    });
    let output = adm_in_herdr(
        root.path(),
        &[
            "herdr",
            "create-space",
            "api-project",
            local_cwd.to_str().unwrap(),
        ],
        &socket,
    );
    herdr.finish(&output);
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let opened: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(opened["workspace_id"], "w22");
    assert_eq!(opened["tab_id"], "w22:t3");
    assert_eq!(opened["pane_id"], "w22:p7");

    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "initial-pane-race", "--no-repositories"],
    ));
    let prior_shell = root.path().join("initial-pane-shell");
    let prior_args = root.path().join("initial-pane-args");
    let prior_marker = root.path().join("initial-pane-marker");
    fs::write(
        &prior_shell,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\nprintf '%s\\n' \"${{ADM_HERDR_INITIAL_PANE-unset}}\" > '{}'\n",
            prior_args.display(),
            prior_marker.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&prior_shell, fs::Permissions::from_mode(0o755)).unwrap();
    fs::create_dir_all(root.path().join("config/herdr")).unwrap();
    fs::write(
        root.path().join("config/herdr/config.toml"),
        format!(
            "[terminal]\ndefault_shell = \"{}\"\n",
            prior_shell.display()
        ),
    )
    .unwrap();
    let bound = adm_in_herdr(
        root.path(),
        &["herdr", "bind", "initial-pane-race", "w22"],
        &socket,
    );
    assert!(
        bound.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&bound.stdout),
        String::from_utf8_lossy(&bound.stderr)
    );

    let route = |pane_id: &str| {
        let mut command = adm_command();
        command
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .env("HERDR_ENV", "1")
            .env("HERDR_SOCKET_PATH", &socket)
            .env("HERDR_WORKSPACE_ID", "w22")
            .env("HERDR_PANE_ID", pane_id)
            .env("ADM_HERDR_INITIAL_PANE", "local")
            .arg("--state-dir")
            .arg(root.path().join("state"))
            .arg("--kubectl")
            .arg(root.path().join("kubectl"));
        configure_lifecycle(&mut command, root.path());
        command
            .args(["herdr", "route-shell", "--"])
            .output()
            .unwrap()
    };
    // A sibling pane may enter the router before the root pane starts. It must
    // not consume the root pane's local-only marker.
    let sibling = route("w22:p8");
    assert!(
        sibling.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&sibling.stdout),
        String::from_utf8_lossy(&sibling.stderr)
    );
    let exec: Value =
        serde_json::from_slice(&fs::read(root.path().join("exec-args.json")).unwrap()).unwrap();
    assert!(exec.as_array().unwrap().iter().any(|arg| arg == "/repos"));

    let root_pane = route("w22:p7");
    assert!(
        root_pane.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&root_pane.stdout),
        String::from_utf8_lossy(&root_pane.stderr)
    );
    assert_eq!(fs::read_to_string(prior_args).unwrap(), "\n");
    assert_eq!(fs::read_to_string(prior_marker).unwrap(), "unset\n");
    assert_eq!(
        workspace["id"],
        assert_ok(adm(root.path(), &["list", "--json"]))[0]["id"]
    );
}

#[test]
fn herdr_status_only_reports_event_delivery_when_watcher_and_socket_are_live() {
    use std::io::BufRead;
    use std::sync::mpsc;

    let root = fixture();
    let socket = root.path().join("herdr-status.sock");
    let unavailable = adm_in_herdr(root.path(), &["herdr", "status", "--json"], &socket);
    assert!(unavailable.status.success());
    let unavailable: Value = serde_json::from_slice(&unavailable.stdout).unwrap();
    assert_eq!(unavailable["event_delivery"], "unavailable");
    assert_eq!(unavailable["pane_routing"], "disabled");
    assert!(
        unavailable["event_delivery_error"]
            .as_str()
            .unwrap()
            .contains("no live watcher control socket")
    );

    let (ready_tx, ready_rx) = mpsc::channel();
    let herdr = FakeHerdr::start(&socket, move |listener| {
        let (mut watch_reader, watch_request) = listener.accept();
        assert_eq!(watch_request["method"], "events.subscribe");
        writeln!(
            watch_reader.get_mut(),
            "{}",
            serde_json::json!({
                "id":watch_request["id"],"result":{"type":"subscription_started"}
            })
        )
        .unwrap();
        ready_tx.send(()).unwrap();
        let mut line = String::new();
        let _ = watch_reader.read_line(&mut line);
    });

    let mut watcher = adm_command();
    watcher
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .arg("--kubectl")
        .arg(root.path().join("kubectl"))
        .args(["herdr", "watch", "--socket"])
        .arg(&socket)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_lifecycle(&mut watcher, root.path());
    let mut watcher = watcher.spawn().unwrap();
    if let Err(error) = ready_rx.recv_timeout(std::time::Duration::from_secs(3)) {
        let _ = watcher.kill();
        herdr.finish(&watcher.wait_with_output().unwrap());
        panic!("the watcher subscribed too late: {error}");
    }
    let mut watcher_stdout = std::io::BufReader::new(watcher.stdout.take().unwrap());
    let mut line = String::new();
    watcher_stdout.read_line(&mut line).unwrap();
    assert!(line.contains("\"status\":\"watching\""), "{line}");
    let healthy = adm_in_herdr(root.path(), &["herdr", "status", "--json"], &socket);
    assert!(
        healthy.status.success(),
        "{}",
        String::from_utf8_lossy(&healthy.stderr)
    );
    let healthy: Value = serde_json::from_slice(&healthy.stdout).unwrap();
    assert_eq!(healthy["event_delivery"], "watching");
    let disabled = adm(root.path(), &["herdr", "disable"]);
    if !disabled.status.success() {
        let exited = watcher.try_wait().unwrap();
        let watcher_error = if exited.is_some() {
            let mut error = String::new();
            watcher
                .stderr
                .take()
                .unwrap()
                .read_to_string(&mut error)
                .unwrap();
            error
        } else {
            "watcher process is still running".to_owned()
        };
        panic!(
            "stdout={} stderr={} watcher={watcher_error}",
            String::from_utf8_lossy(&disabled.stdout),
            String::from_utf8_lossy(&disabled.stderr)
        );
    }
    let mut rest = String::new();
    watcher_stdout.read_to_string(&mut rest).unwrap();
    let output = watcher.wait_with_output().unwrap();
    herdr.finish(&output);
    assert!(output.status.success(), "{rest}");
}

#[test]
fn herdr_bind_requires_a_live_herdr_workspace_id() {
    let root = fixture();
    let setup = adm(root.path(), &["herdr"]);
    assert!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    assert!(String::from_utf8_lossy(&setup.stdout).contains("Close-event cleanup is optional"));
    assert_ok(adm(
        root.path(),
        &["create", "--json", "herdr-owned", "--no-repositories"],
    ));
    let hook = adm(root.path(), &["herdr", "hook"]);
    assert!(hook.status.success());
    let hook = String::from_utf8(hook.stdout).unwrap();
    assert!(hook.contains("herdr bind"), "{hook}");
    assert!(hook.contains("herdr status"), "{hook}");
    assert!(hook.contains("no replay cursor"), "{hook}");
    let fake_bin = root.path().join("fake-bin");
    fs::create_dir_all(&fake_bin).unwrap();
    let herdr = fake_bin.join("herdr");
    fs::write(
        &herdr,
        "#!/bin/sh\nif [ \"$1 $2\" = 'server reload-config' ]; then\n  if [ -f \"$(dirname \"$0\")/fail-reload\" ]; then echo 'error: herdr server is not running' >&2; exit 1; fi\n  printf '%s\\n' '{\"result\":{\"diagnostics\":[],\"status\":\"applied\",\"type\":\"config_reload\"}}'\n  exit 0\nfi\nif [ \"$1\" = workspace ] && [ \"$2\" = get ] && [ \"$3\" = live-space ]; then\n  printf '%s\\n' '{\"result\":{\"workspace\":{\"workspace_id\":\"live-space\"}}}'\n  exit 0\nfi\nif [ \"$1\" = workspace ] && [ \"$2\" = rename ] && [ \"$3\" = live-space ]; then exit 0; fi\nprintf '%s\\n' '{\"error\":{\"message\":\"workspace not found\"}}' >&2\nexit 1\n",
    )
    .unwrap();
    let mut permissions = fs::metadata(&herdr).unwrap().permissions();
    permissions.set_mode(0o755);
    fs::set_permissions(&herdr, permissions).unwrap();
    let path = format!("{}:/usr/bin:/bin", fake_bin.display());
    let bind = |space: &str| {
        let mut command = adm_command();
        command
            .env("PATH", &path)
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .env("HERDR_ENV", "1")
            .env("HERDR_SOCKET_PATH", root.path().join("herdr-session.sock"))
            .arg("--state-dir")
            .arg(root.path().join("state"))
            .arg("--kubectl")
            .arg(root.path().join("kubectl"))
            .args(["--runner-url", "http://127.0.0.1:1"]);
        configure_lifecycle(&mut command, root.path());
        command
            .args(["herdr", "bind", "herdr-owned", space])
            .output()
            .unwrap()
    };

    let missing = bind("missing-space");
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("workspace not found"));

    let valid = bind("live-space");
    assert!(
        valid.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&valid.stdout),
        String::from_utf8_lossy(&valid.stderr)
    );

    fs::write(fake_bin.join("fail-reload"), "fail").unwrap();
    let unreloaded = bind("live-space");
    assert!(!unreloaded.status.success());
    let stderr = String::from_utf8_lossy(&unreloaded.stderr);
    assert!(
        stderr.contains("herdr server reload-config")
            && stderr.contains("herdr server is not running"),
        "routing must fail loudly when the running Herdr cannot load it: {stderr}"
    );
}

#[test]
fn status_reports_cluster_connection_errors_with_local_workspace_state() {
    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "offline-status", "--no-repositories"],
    ));
    fs::write(root.path().join("fail-status"), "offline").unwrap();

    let human = adm(root.path(), &["status", "offline-status"]);
    assert!(
        human.status.success(),
        "{}",
        String::from_utf8_lossy(&human.stderr)
    );
    let human = String::from_utf8_lossy(&human.stdout);
    assert!(
        human.contains("offline-status")
            && human.contains("unavailable")
            && human.contains("connection refused"),
        "{human}"
    );

    let status = assert_ok(adm(root.path(), &["status", "offline-status", "--json"]));
    assert_eq!(status["workspace"]["id"], workspace["id"]);
    assert!(status["cluster"]["status"] == "unavailable");
    assert!(
        status["cluster"]["error"]
            .as_str()
            .unwrap()
            .contains("connection refused")
    );
}

#[test]
fn manifest_exposes_the_workspace_security_profile_and_isolated_storage() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(
        root.path(),
        &["manifest", "example", "--no-repositories"],
    ));
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let pod = &deployment["spec"]["template"]["spec"];
    assert_eq!(pod["automountServiceAccountToken"], false);
    let dev = &pod["containers"][0];
    assert_eq!(dev["name"], "dev");
    assert_eq!(
        dev.get("command"),
        None,
        "Kubernetes must preserve the workspace image's tini entrypoint so it forwards termination signals"
    );
    assert_eq!(dev["securityContext"]["runAsUser"], 1000);
    assert_eq!(dev["securityContext"]["allowPrivilegeEscalation"], true);
    assert_eq!(
        dev["securityContext"]["capabilities"]["drop"],
        serde_json::json!(["ALL"])
    );
    assert_eq!(
        dev["securityContext"]["capabilities"]["add"],
        serde_json::json!([
            "CHOWN",
            "DAC_OVERRIDE",
            "FOWNER",
            "SETGID",
            "SETUID",
            "AUDIT_WRITE"
        ])
    );
    assert!(
        items
            .iter()
            .any(|item| item["kind"] == "PersistentVolumeClaim")
    );
    assert!(items.iter().any(|item| item["kind"] == "NetworkPolicy"));
    assert_eq!(deployment["spec"]["strategy"]["type"], "Recreate");
    assert!(pod["containers"].as_array().unwrap().len() == 1);
    assert_eq!(init_mode(pod), "plain");
    assert_eq!(pod["initContainers"][0]["securityContext"]["runAsUser"], 0);
}

#[test]
fn home_directory_lives_on_the_work_volume_seeded_once_from_the_image() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(
        root.path(),
        &[
            "manifest",
            "home",
            "--role",
            "coding",
            "--image",
            "example.com/custom:1",
        ],
    ));
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let pod = &deployment["spec"]["template"]["spec"];
    let dev = &pod["containers"][0];
    // ~ is on the volume, so work an agent keeps outside /repos survives a
    // container restart (an OOM kill wiped ~/clubhouse-promo, 2026-11-29).
    assert!(
        dev["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| mount["name"] == "work"
                && mount["mountPath"] == "/home/node"
                && mount["subPath"] == "home"),
        "{dev}"
    );
    // The first start copies the dev image's own home (dotfiles, the .zshrc
    // link, whatever a custom image put there) onto the volume, as the
    // development user, after initialize has chowned /workspace.
    let init = pod["initContainers"].as_array().unwrap();
    assert_eq!(init[0]["name"], "initialize");
    let seed = init
        .iter()
        .find(|container| container["name"] == "home")
        .expect("home seed init container");
    assert_eq!(seed["image"], "example.com/custom:1");
    assert_eq!(seed["securityContext"]["runAsUser"], 1000);
    let script = seed["command"].as_array().unwrap().last().unwrap();
    assert!(
        script.as_str().unwrap().contains("/workspace/home"),
        "{script}"
    );
    // A bot keeps its files in ~ too, and its agent works there: a bot has
    // no /repos, so ~ is its working directory.
    let bot = assert_ok(adm(
        root.path(),
        &[
            "manifest",
            "home-bot",
            "--role",
            "bot",
            "--image",
            "example.com/bot:1",
        ],
    ));
    let bot_items = bot["items"].as_array().unwrap();
    let bot_pod = &bot_items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert!(
        bot_pod["containers"][0]["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| mount["name"] == "work"
                && mount["mountPath"] == "/home/node"
                && mount["subPath"] == "home"),
        "{bot_pod}"
    );
    let bot_seed = bot_pod["initContainers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|container| container["name"] == "home")
        .expect("bot home seed init container");
    assert_eq!(bot_seed["image"], "example.com/bot:1");
    let bot_runtime: Value = serde_json::from_str(
        bot_items
            .iter()
            .find(|item| {
                item["kind"] == "ConfigMap" && item["metadata"]["name"] == "workspace-runtime"
            })
            .unwrap()["data"]["workspace.json"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(bot_runtime["cwd"], "/home/node");
    assert_eq!(bot_runtime["localRoot"], "/workspace");
}

/// The mode the Pod's `initialize` container runs adm-init-workspace in.
fn init_mode(pod: &Value) -> &str {
    pod["initContainers"][0]["command"][2]
        .as_str()
        .unwrap()
        .rsplit_once("exec /usr/local/bin/adm-init-workspace ")
        .expect("the init container runs adm-init-workspace")
        .1
}

/// ADM-126: `kubectl drain` refuses a node while a Pod on it has an emptyDir
/// of any kind, so no ADM Pod may have one.
#[test]
fn no_pod_has_an_empty_dir_that_would_stop_kubectl_drain() {
    let root = tempfile::tempdir().unwrap();
    let no_empty_dir = |pod: &Value, what: &str| {
        for volume in pod["volumes"].as_array().unwrap() {
            assert!(volume["emptyDir"].is_null(), "{what}: {volume}");
        }
    };
    for role in ["coding", "bot"] {
        let manifest = assert_ok(adm(
            root.path(),
            &["manifest", &format!("drain-{role}"), "--role", role],
        ));
        let mut pods = 0;
        for item in manifest["items"].as_array().unwrap() {
            if item["kind"] != "Deployment" {
                continue;
            }
            pods += 1;
            let pod = &item["spec"]["template"]["spec"];
            no_empty_dir(pod, &format!("{role} {}", item["metadata"]["name"]));
            if item["metadata"]["name"] == "workspace" {
                // ADM-303: only coding workspaces run a repo's tests.
                assert_eq!(
                    pod["containers"][0]["env"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|entry| entry["name"] == "DEV_IMAGE"),
                    role == "coding"
                );
                // Browsers an agent starts itself need more than the 64Mi a
                // container has by default, without using its memory.
                assert!(
                    pod["containers"][0]["volumeMounts"]
                        .as_array()
                        .unwrap()
                        .contains(
                            &json!({"name":"scratch","mountPath":"/dev/shm","subPath":"shm"})
                        ),
                    "{role}: {pod}"
                );
                // Made by the manifest itself: a workspace started after an
                // update still runs its older adm-workspace image, whose
                // script knows no shm folder.
                assert!(
                    pod["initContainers"][0]["command"][2]
                        .as_str()
                        .unwrap()
                        .starts_with(
                            "mkdir -p /var/lib/adm-scratch/shm && chmod 1777 /var/lib/adm-scratch/shm && "
                        ),
                    "{role}: {pod}"
                );
            }
        }
        assert_eq!(pods, if role == "coding" { 2 } else { 1 });
    }
    let control_plane = include_str!("../deploy/lifecycle/control-plane.yaml");
    assert!(!control_plane.contains("emptyDir"));
}

#[test]
fn repository_sidecar_runs_as_the_development_user_and_catalog_is_the_repos_view() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(root.path(), &["manifest", "repos-view"]));
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let pod = &deployment["spec"]["template"]["spec"];
    let dev = &pod["containers"][0];
    // Not /repos: runc creates the working directory as root, and root cannot stat the
    // sidecar's FUSE catalog (UID 1000, no allow_other), so the container would never start.
    assert_eq!(dev["workingDir"], "/workspace");
    // Readiness requires the runtime lease; liveness only requires a live,
    // unfenced runner, so waiting out a slow lifecycle does not restart it.
    assert_eq!(dev["readinessProbe"]["httpGet"]["path"], "/ready");
    assert_eq!(dev["readinessProbe"]["httpGet"]["port"], 7432);
    assert_eq!(dev["livenessProbe"]["httpGet"]["path"], "/health");
    // Asked every second from the start, so a ready runner is noticed at once
    // (ADM-100); unready after 6 s without an answer.
    assert_eq!(dev["readinessProbe"]["periodSeconds"], 1);
    assert_eq!(dev["readinessProbe"]["failureThreshold"], 6);
    assert!(dev["readinessProbe"].get("initialDelaySeconds").is_none());
    let sidecar = pod["containers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|container| container["name"] == "repositories")
        .expect("repository sidecar");
    assert_eq!(sidecar["securityContext"]["runAsUser"], 1000);
    assert_eq!(sidecar["securityContext"]["runAsGroup"], 1000);
    assert_eq!(sidecar["securityContext"]["runAsNonRoot"], true);
    assert_eq!(sidecar["securityContext"]["privileged"], true);
    let command = sidecar["command"].as_array().unwrap();
    assert!(
        command
            .iter()
            .any(|part| part == "/usr/local/bin/adm-repositories")
    );
    assert!(command.iter().any(|part| part == "--mount"));
    assert!(command.iter().any(|part| part == "/workspace/.adm/catalog"));
    assert!(command.iter().any(|part| part == "--uid"));
    assert!(command.iter().any(|part| part == "1000"));
    // Paths git ignores live on the Pod's scratch disk (TASK-87; an emptyDir
    // with a sizeLimit before, which evicted the Pod when it filled), in a
    // folder only the sidecar mounts; the dev container reaches them through
    // /repos (TASK-81).
    let ignored_flag = command
        .iter()
        .position(|part| part == "--ignored")
        .expect("--ignored");
    assert_eq!(command[ignored_flag + 1], "/var/lib/adm-ignored");
    let volumes = pod["volumes"].as_array().unwrap();
    assert!(
        !volumes
            .iter()
            .any(|volume| !volume["emptyDir"]["sizeLimit"].is_null()
                && volume["emptyDir"]["medium"] != "Memory"),
        "a disk emptyDir with a sizeLimit evicts the whole Pod when it fills"
    );
    let scratch = volumes
        .iter()
        .find(|volume| volume["name"] == "scratch")
        .expect("scratch volume");
    let claim = &scratch["ephemeral"]["volumeClaimTemplate"]["spec"];
    assert_eq!(claim["storageClassName"], "adm-scratch");
    assert_eq!(claim["resources"]["requests"]["storage"], "16Gi");
    // Caches (XDG_CACHE_HOME and friends, set in the image) need it in the dev
    // container; a fresh filesystem is owned by root, so the root init
    // container makes the folders UID 1000's.
    assert!(dev["volumeMounts"].as_array().unwrap().iter().any(|mount| {
        mount["name"] == "scratch" && mount["mountPath"] == "/var/lib/adm-scratch"
    }));
    let initialize = &pod["initContainers"][0];
    assert_eq!(initialize["name"], "initialize");
    assert!(
        initialize["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| {
                mount["name"] == "scratch" && mount["mountPath"] == "/var/lib/adm-scratch"
            })
    );
    // The agents are told about it, so the runtime config says /repos is on.
    let runtime: Value = serde_json::from_str(
        items
            .iter()
            .find(|item| {
                item["kind"] == "ConfigMap" && item["metadata"]["name"] == "workspace-runtime"
            })
            .unwrap()["data"]["workspace.json"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(runtime["repositories"], true);
    assert!(
        sidecar["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| {
                mount["name"] == "scratch"
                    && mount["mountPath"] == "/var/lib/adm-ignored"
                    && mount["subPath"] == "ignored"
            })
    );
    // The sidecar opens private repositories with the cluster GitHub login,
    // fetched from the lifecycle controller with the Pod identity (TASK-111).
    // It is given no Secret and no token value.
    let sidecar_env = sidecar["env"].as_array().expect("sidecar environment");
    assert!(sidecar_env.iter().any(|entry| {
        entry["name"] == "ADM_LIFECYCLE_URL"
            && entry["value"]
                .as_str()
                .is_some_and(|url| url.contains("adm-lifecycle"))
    }));
    assert!(
        sidecar_env
            .iter()
            .all(|entry| entry.get("valueFrom").is_none()),
        "{sidecar_env:?}"
    );
    assert!(
        sidecar["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| mount["name"] == "runtime-token"
                && mount["mountPath"] == "/var/run/secrets/kubernetes.io/serviceaccount"
                && mount["readOnly"] == true)
    );
    assert!(
        dev["env"]
            .as_array()
            .unwrap()
            .iter()
            .all(|entry| entry["name"] != "GH_TOKEN"),
        "a coding workspace needs no GH_TOKEN Secret"
    );
    let init = &pod["initContainers"][0];
    assert_eq!(init_mode(pod), "repositories");
    assert_eq!(init["securityContext"]["runAsUser"], 0);
}

#[test]
fn workspace_roles_select_their_release_images_and_custom_images_require_a_role() {
    let root = tempfile::tempdir().unwrap();
    let release = root.path().join("release");
    fs::create_dir_all(&release).unwrap();
    fs::write(release.join("CODE_IMAGE"), "example/adm-code:release\n").unwrap();
    fs::write(release.join("BOT_IMAGE"), "example/adm-bot:release\n").unwrap();
    fs::write(
        release.join("WORKSPACE_IMAGE"),
        "example/adm-workspace:release\n",
    )
    .unwrap();
    fs::write(
        release.join("REPOSITORIES_IMAGE"),
        "example/adm-repositories:release\n",
    )
    .unwrap();
    let code = assert_ok(adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "manifest",
            "code",
        ],
    ));
    let bot = assert_ok(adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "manifest",
            "bot",
            "--role",
            "bot",
        ],
    ));
    let items = code["items"].as_array().unwrap();
    let pod = &items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(pod["containers"][0]["image"], "example/adm-code:release");
    assert_eq!(
        pod["containers"][1]["image"],
        "example/adm-repositories:release"
    );
    assert_eq!(
        pod["initContainers"][0]["image"],
        "example/adm-workspace:release"
    );
    let bot_pod = &bot["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(bot_pod["containers"][0]["image"], "example/adm-bot:release");
    assert_eq!(bot_pod["containers"].as_array().unwrap().len(), 1);

    let custom_without_role = adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "manifest",
            "custom",
            "--image",
            "custom/image:tag",
        ],
    );
    assert!(!custom_without_role.status.success());
    assert!(String::from_utf8_lossy(&custom_without_role.stderr).contains("--role"));

    let custom = assert_ok(adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "manifest",
            "custom",
            "--role",
            "coding",
            "--image",
            "custom/image:tag",
        ],
    ));
    let pod = &custom["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(pod["containers"][0]["image"], "custom/image:tag");
    assert_eq!(
        pod["containers"][1]["image"],
        "example/adm-repositories:release"
    );
}

#[test]
fn create_applies_the_bot_and_coding_role_images_to_their_pod_containers() {
    let root = fixture();
    let release = root.path().join("release-images");
    fs::create_dir_all(&release).unwrap();
    for (filename, image) in [
        ("CODE_IMAGE", "registry.test/adm-code:v110"),
        ("BOT_IMAGE", "registry.test/adm-bot:v110"),
        ("WORKSPACE_IMAGE", "registry.test/adm-workspace:v110"),
        ("REPOSITORIES_IMAGE", "registry.test/adm-repositories:v110"),
    ] {
        fs::write(release.join(filename), format!("{image}\n")).unwrap();
    }
    let created = assert_ok(adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "create",
            "--json",
            "supervisor",
            "--role",
            "bot",
            "--no-attach",
        ],
    ));
    assert_eq!(created["image"], "registry.test/adm-bot:v110");
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.path().join("last-manifest.json")).unwrap()).unwrap();
    let pod = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"]
        .clone();
    assert_eq!(pod["containers"][0]["name"], "bot");
    assert_eq!(pod["containers"][0]["image"], "registry.test/adm-bot:v110");
    assert_eq!(pod["containers"].as_array().unwrap().len(), 1);

    assert_ok(adm(
        root.path(),
        &[
            "--project-dir",
            release.to_str().unwrap(),
            "create",
            "--json",
            "coding",
            "--no-attach",
        ],
    ));
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.path().join("last-manifest.json")).unwrap()).unwrap();
    let pod = &manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(pod["containers"][0]["name"], "dev");
    assert_eq!(pod["containers"][0]["image"], "registry.test/adm-code:v110");
    assert_eq!(pod["containers"][1]["name"], "repositories");
    assert_eq!(
        pod["containers"][1]["image"],
        "registry.test/adm-repositories:v110"
    );
    assert_eq!(
        pod["initContainers"][0]["image"],
        "registry.test/adm-workspace:v110"
    );
}

/// An installed release directory with its `VERSION` and role images, as
/// `install.sh` lays one out.
fn installed_release(root: &Path, version: &str) -> PathBuf {
    let release = root.join(format!("release-{version}"));
    fs::create_dir_all(&release).unwrap();
    fs::write(release.join("VERSION"), format!("{version}\n")).unwrap();
    for (filename, image) in [
        ("CONTROL_IMAGE", "adm-control"),
        ("CODE_IMAGE", "adm-code"),
        ("BOT_IMAGE", "adm-bot"),
        ("WORKSPACE_IMAGE", "adm-workspace"),
        ("REPOSITORIES_IMAGE", "adm-repositories"),
    ] {
        fs::write(
            release.join(filename),
            format!("registry.test/{image}:{version}\n"),
        )
        .unwrap();
    }
    release
}

/// Runs `adm` from installed `release` with its own empty `HOME`, so a
/// command that ran the managed installer would leave `HOME/.local` behind.
fn adm_from_release(root: &Path, release: &Path, arguments: &[&str]) -> Output {
    let home = root.join("update-home");
    fs::create_dir_all(&home).unwrap();
    let mut command = adm_command();
    command
        .env("HOME", &home)
        .env("XDG_CONFIG_HOME", root.join("config"))
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .args(["--runner-url", "http://127.0.0.1:1"])
        .arg("--project-dir")
        .arg(release);
    configure_lifecycle(&mut command, root);
    command.args(arguments).output().expect("run public CLI")
}

fn ran_managed_installer(root: &Path) -> bool {
    root.join("update-home/.local").exists()
}

/// TASK-226: `adm list` shows which ADM release each workspace runs: the tag
/// of its `workspace_image` (the release's stock `adm-workspace`, even under
/// a custom role image), also as `release` in `--json`.
#[test]
fn list_shows_the_release_each_workspace_runs() {
    let root = fixture();
    let old = installed_release(root.path(), "sha-0ld0ld0ld0ld");
    let new = installed_release(root.path(), "sha-n3wn3wn3wn3w");
    assert_ok(adm_from_release(
        root.path(),
        &old,
        &[
            "create",
            "--json",
            "behind",
            "--no-repositories",
            "--no-attach",
        ],
    ));
    assert_ok(adm_from_release(
        root.path(),
        &new,
        &[
            "create",
            "--json",
            "current",
            "--role",
            "bot",
            "--no-attach",
        ],
    ));
    assert_ok(adm_from_release(
        root.path(),
        &new,
        &[
            "create",
            "--json",
            "custom",
            "--role",
            "coding",
            "--image",
            "registry.test/my-project:main",
            "--no-repositories",
            "--no-attach",
        ],
    ));

    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    let releases = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|workspace| {
            (
                workspace["name"].as_str().unwrap(),
                workspace["release"].as_str().unwrap(),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        releases,
        [
            ("behind", "sha-0ld0ld0ld0ld"),
            ("current", "sha-n3wn3wn3wn3w"),
            ("custom", "sha-n3wn3wn3wn3w"),
        ]
    );

    let table = adm(root.path(), &["list"]);
    assert!(table.status.success(), "{table:?}");
    let table = String::from_utf8_lossy(&table.stdout);
    // This lifecycle wasn't installed from a release, so there is nothing to
    // compare with: VERSION names the release itself (ADM-265).
    assert!(
        table.lines().next().unwrap().contains(" VERSION "),
        "{table}"
    );
    for (name, release) in releases {
        let row = table
            .lines()
            .find(|line| line.starts_with(&format!("{name} ")))
            .unwrap_or_else(|| panic!("{table}"));
        assert!(row.contains(&format!("  {release}  ")), "{table}");
    }
}

/// TASK-226: workspaces moved to `adm update-workspace`. `adm update
/// --workspace` fails before installing anything and says what to run.
#[test]
fn update_with_workspace_points_at_update_workspace_and_installs_nothing() {
    let root = tempfile::tempdir().unwrap();
    let release = installed_release(root.path(), "sha-0ld0ld0ld0ld");
    for arguments in [
        vec!["update", "--workspace", "coding"],
        vec![
            "update",
            "--workspace",
            "coding",
            "--operation-id",
            "8d3c6f1e-2b4a-4c5d-9e7f-0a1b2c3d4e5f",
        ],
    ] {
        let output = adm_from_release(root.path(), &release, &arguments);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "{arguments:?}: {stderr}");
        assert!(
            stderr.contains("adm update no longer updates workspaces")
                && stderr.contains("adm update-workspace coding"),
            "{arguments:?}: {stderr}"
        );
        assert!(!ran_managed_installer(root.path()), "{arguments:?}");
    }
}

#[test]
fn repository_options_must_match_the_workspace_role() {
    let fixture = fixture();
    for (args, error) in [
        (
            vec!["create", "bad-repo", "--repo", "owner//project"],
            "repository name",
        ),
        (
            vec![
                "create",
                "no-repos",
                "--no-repositories",
                "--repo",
                "owner/project",
            ],
            "--no-repositories",
        ),
        (
            vec![
                "create",
                "bot-repo",
                "--role",
                "bot",
                "--repo",
                "owner/project",
            ],
            "coding workspaces",
        ),
    ] {
        let output = adm(fixture.path(), &args);
        assert!(!output.status.success(), "args={args:?}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains(error),
            "args={args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        assert_ok(adm(fixture.path(), &["list", "--json"]))
            .as_array()
            .unwrap()
            .len(),
        0,
        "invalid repository requests must fail before provisioning"
    );
    assert_ok(adm(
        fixture.path(),
        &["manifest", "punctuation", "--repo", "_owner/project."],
    ));
}

#[test]
fn missing_replicated_storage_points_at_the_deploy_note() {
    let root = fixture();
    fs::write(root.path().join("missing-storage"), "missing").unwrap();
    let output = adm(root.path(), &["create", "demo"]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("deploy/storage.md"), "{stderr}");
    let failed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(failed.as_array().unwrap().len(), 1);
    assert_eq!(failed[0]["phase"], "failed");
    assert!(
        failed[0]["last_error"]
            .as_str()
            .unwrap()
            .contains("deploy/storage.md")
    );
}

#[test]
fn credential_environment_flags_emit_only_workspace_scoped_secret_references() {
    let root = tempfile::tempdir().unwrap();
    let output = adm(
        root.path(),
        &[
            "manifest",
            "credentials",
            "--credential-env",
            "API_KEY=provider-secret:token",
        ],
    );
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let manifest: Value = serde_json::from_slice(&output.stdout).unwrap();
    let dev = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"]["containers"][0]
        .clone();
    let api_key = dev["env"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == "API_KEY")
        .unwrap();
    assert_eq!(
        api_key["valueFrom"]["secretKeyRef"],
        serde_json::json!({"name":"provider-secret","key":"token"})
    );
    assert!(api_key.get("value").is_none());
}

#[test]
fn manifest_delivers_only_referenced_workspace_credentials_to_the_dev_pod() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(
        root.path(),
        &[
            "manifest",
            "example",
            "--credential-env",
            "OPENAI_API_KEY=provider-auth:openai",
        ],
    ));
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let dev = &deployment["spec"]["template"]["spec"]["containers"][0];
    let credential = dev["env"]
        .as_array()
        .unwrap()
        .iter()
        .find(|env| env["name"] == "OPENAI_API_KEY")
        .unwrap();
    assert_eq!(
        credential["valueFrom"]["secretKeyRef"]["name"],
        "provider-auth"
    );
    assert_eq!(credential["valueFrom"]["secretKeyRef"]["key"], "openai");
    let serialized = serde_json::to_string(&manifest).unwrap();
    assert!(!serialized.contains("synthetic"));
    assert!(!serialized.contains("OPENAI_API_KEY="));
}

#[test]
fn manifest_sets_the_workspace_timezone_from_the_flag_then_this_machine() {
    let tz = |manifest: &Value| {
        let deployment = manifest["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["kind"] == "Deployment")
            .unwrap();
        deployment["spec"]["template"]["spec"]["containers"][0]["env"]
            .as_array()
            .unwrap()
            .iter()
            .find(|env| env["name"] == "TZ")
            .map(|env| env["value"].clone())
    };
    let root = tempfile::tempdir().unwrap();
    let flagged = assert_ok(adm(
        root.path(),
        &["manifest", "example", "--timezone", "America/Toronto"],
    ));
    assert_eq!(tz(&flagged), Some(Value::from("America/Toronto")));
    // A manifest is rendered here, without the installation's settings, so it
    // follows this machine. A zone an older adm setup saved is ignored (ADM-153).
    fs::create_dir_all(root.path().join("config/adm")).unwrap();
    fs::write(
        root.path().join("config/adm/config.json"),
        r#"{"timezone":"Europe/Berlin"}"#,
    )
    .unwrap();
    let mut local = adm_command();
    let local = assert_ok(
        local
            .env("HOME", root.path())
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .env("TZ", "Asia/Tokyo")
            .arg("--kubectl")
            .arg(root.path().join("no-cluster/kubectl"))
            .args(["manifest", "example"])
            .output()
            .unwrap(),
    );
    assert_eq!(tz(&local), Some(Value::from("Asia/Tokyo")));
    // Every machine takes the same names, whatever zones it has itself.
    for real in ["US/Eastern", "UTC", "Etc/UTC"] {
        let output = adm(root.path(), &["manifest", "example", "--timezone", real]);
        assert_eq!(tz(&assert_ok(output)), Some(Value::from(real)));
    }
    for invalid in [
        "Bad Zone",
        "../etc/passwd",
        "America//Toronto",
        "/UTC",
        "Mars/Base",
        "Toronto",
        "america/toronto",
        "Factory",
        "",
    ] {
        let output = adm(root.path(), &["manifest", "example", "--timezone", invalid]);
        assert!(!output.status.success(), "{invalid} accepted");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("IANA zone name"),
            "{invalid}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn manifest_gives_the_workspace_unattended_container_administration() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(
        root.path(),
        &["manifest", "example", "--no-repositories"],
    ));
    let items = manifest["items"].as_array().unwrap();
    let deployment = items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    let pod = &deployment["spec"]["template"]["spec"];
    assert_eq!(pod["automountServiceAccountToken"], false);
    let dev = &pod["containers"][0];
    assert_eq!(dev["name"], "dev");
    assert_eq!(
        dev.get("command"),
        None,
        "Kubernetes must preserve the workspace image's tini entrypoint so it forwards termination signals"
    );
    assert_eq!(dev["securityContext"]["runAsUser"], 1000);
    assert_eq!(dev["securityContext"]["runAsGroup"], 1000);
    assert_eq!(dev["securityContext"]["runAsNonRoot"], true);
    assert_eq!(dev["securityContext"]["allowPrivilegeEscalation"], true);
    assert_eq!(
        dev["securityContext"]["capabilities"]["drop"],
        serde_json::json!(["ALL"])
    );
    assert_eq!(
        dev["securityContext"]["capabilities"]["add"],
        serde_json::json!([
            "CHOWN",
            "DAC_OVERRIDE",
            "FOWNER",
            "SETGID",
            "SETUID",
            "AUDIT_WRITE"
        ])
    );
    assert_eq!(
        dev["securityContext"]["seccompProfile"]["type"],
        "RuntimeDefault"
    );
    assert!(
        items
            .iter()
            .any(|item| item["kind"] == "PersistentVolumeClaim")
    );
    assert!(items.iter().any(|item| item["kind"] == "NetworkPolicy"));
    assert_eq!(deployment["spec"]["strategy"]["type"], "Recreate");
    assert!(pod["containers"].as_array().unwrap().len() == 1);
    assert_eq!(init_mode(pod), "plain");
}

/// Docker for coding workspaces: a rootless dockerd in its own
/// user-namespaced Pod, so nothing the agent runs in a container gets the
/// node or the agent's credentials. It shares only the private work volume
/// (same node, RWO) and talks to the dev container over a socket on it.
#[test]
fn manifest_runs_docker_in_a_separate_user_namespaced_engine_pod() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(root.path(), &["manifest", "example"]));
    let items = manifest["items"].as_array().unwrap();
    let find = |kind: &str, name: &str| {
        items
            .iter()
            .find(|item| item["kind"] == kind && item["metadata"]["name"] == name)
            .unwrap_or_else(|| panic!("missing {kind} {name}"))
    };
    let workspace = find("Deployment", "workspace");
    let engine = find("Deployment", "docker");
    let id = workspace["metadata"]["labels"]["adm.dev/workspace-id"]
        .as_str()
        .unwrap();
    // The engine must never be mistaken for the workspace Pod, whose lookups
    // key on adm.dev/workspace-id; failover finds it by docker-engine-of.
    let engine_labels = &engine["spec"]["template"]["metadata"]["labels"];
    assert_eq!(engine_labels["app.kubernetes.io/managed-by"], "adm");
    assert_eq!(engine_labels["adm.dev/docker-engine-of"], id);
    assert!(engine_labels.get("adm.dev/workspace-id").is_none());
    assert!(engine_labels.get("adm.dev/role").is_none());
    assert_eq!(engine["spec"]["selector"]["matchLabels"], *engine_labels);
    assert_eq!(engine["spec"]["strategy"]["type"], "Recreate");

    let pod = &engine["spec"]["template"]["spec"];
    assert_eq!(pod["hostUsers"], false);
    assert_eq!(pod["automountServiceAccountToken"], false);
    assert_eq!(pod["enableServiceLinks"], false);
    let required =
        &pod["affinity"]["podAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"][0];
    assert_eq!(required["topologyKey"], "kubernetes.io/hostname");
    assert_eq!(
        required["labelSelector"]["matchLabels"]["adm.dev/workspace-id"],
        id
    );
    assert_eq!(
        required["labelSelector"]["matchLabels"]["adm.dev/role"],
        "coding"
    );
    let containers = pod["containers"].as_array().unwrap();
    assert_eq!(containers.len(), 1);
    let docker = &containers[0];
    assert!(
        docker["image"]
            .as_str()
            .unwrap()
            .starts_with("docker.io/library/docker:29.9.3-dind-rootless@sha256:"),
        "{}",
        docker["image"]
    );
    assert_eq!(docker["securityContext"]["privileged"], true);
    assert_eq!(docker["securityContext"]["procMount"], "Unmasked");
    assert_eq!(docker["securityContext"]["runAsUser"], 1000);
    let args = docker["args"].as_array().unwrap();
    assert!(
        args.iter()
            .any(|a| a == "--host=unix:///workspace/.adm/docker/docker.sock")
    );
    // TASK-87: Docker state is disposable, so it lives on the engine's own
    // scratch disk (one Longhorn copy on this node, deleted with the Pod),
    // not on the replicated work volume. Only the socket stays on `work`.
    assert!(
        args.iter()
            .any(|a| a == "--data-root=/var/lib/adm-scratch/docker"),
        "{args:?}"
    );
    let scratch = pod["volumes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["name"] == "scratch")
        .expect("engine scratch volume");
    let claim = &scratch["ephemeral"]["volumeClaimTemplate"]["spec"];
    assert_eq!(claim["storageClassName"], "adm-scratch");
    assert_eq!(claim["accessModes"], serde_json::json!(["ReadWriteOnce"]));
    assert_eq!(claim["resources"]["requests"]["storage"], "16Gi");
    assert!(
        docker["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["name"] == "scratch" && m["mountPath"] == "/var/lib/adm-scratch")
    );
    let prepare = &pod["initContainers"][0];
    let prepare_script = prepare["command"][2].as_str().unwrap();
    assert!(
        prepare_script.contains("/var/lib/adm-scratch/docker"),
        "a fresh scratch filesystem is owned by root; rootless dockerd needs its data root: {prepare_script}"
    );
    // BuildKit's own GC keeps build cache from filling scratch; nothing of
    // ours restarts or prunes the engine.
    assert!(
        args.iter()
            .any(|a| a == "--config-file=/etc/adm-docker/daemon.json"),
        "{args:?}"
    );
    let config: Value = serde_json::from_str(
        find("ConfigMap", "docker-engine-ids")["data"]["daemon.json"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(config["builder"]["gc"]["enabled"], true);
    assert!(config["builder"]["gc"]["defaultMaxUsedSpace"].is_string());
    // TASK-171: Docker Hub pulls go through the cluster image cache, so an
    // image is downloaded from Docker Hub once and copied over the LAN.
    let cache = "adm-image-cache.adm-system.svc.cluster.local:5000";
    assert_eq!(
        config["registry-mirrors"],
        json!([format!("http://{cache}")])
    );
    assert_eq!(config["insecure-registries"], json!([cache]));
    let isolation = find("NetworkPolicy", "workspace-isolation");
    assert!(
        isolation["spec"]["egress"].as_array().unwrap().iter().any(|rule| rule
            == &json!({"to":[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"adm-system"}},"podSelector":{"matchLabels":{"app.kubernetes.io/name":"adm-image-cache"}}}],"ports":[{"protocol":"TCP","port":5000}]})),
        "the engine reaches the image cache: {isolation}"
    );
    let mounts = docker["volumeMounts"].as_array().unwrap();
    assert!(
        mounts
            .iter()
            .any(|m| m["name"] == "work" && m["mountPath"] == "/workspace")
    );
    for file in ["/etc/subuid", "/etc/subgid"] {
        assert!(mounts.iter().any(|m| m["mountPath"] == file), "{file}");
    }
    // Nothing else from the workspace reaches the engine.
    let volumes = pod["volumes"].as_array().unwrap();
    for volume in volumes {
        assert!(
            volume["projected"].is_null() && volume["secret"].is_null(),
            "{volume}"
        );
        assert_ne!(
            volume["persistentVolumeClaim"]["claimName"],
            "repository-bases"
        );
    }
    // A user-namespaced Pod maps only 65536 IDs (0-65535), and rootless (1000)
    // is container root: 1001-65535 then 1-999 give container UIDs up to
    // 65534 (nobody), and the Pod's root is never mapped.
    let ids = find("ConfigMap", "docker-engine-ids");
    assert_eq!(
        ids["data"]["subid"],
        "rootless:1001:64535\nrootless:1:999\n"
    );

    // The workspace Pod prefers the engine's node so the RWO volume follows.
    let preferred = &workspace["spec"]["template"]["spec"]["affinity"]["podAffinity"]["preferredDuringSchedulingIgnoredDuringExecution"]
        [0];
    assert_eq!(
        preferred["podAffinityTerm"]["labelSelector"]["matchLabels"]["adm.dev/docker-engine-of"],
        id
    );
    let dev = &workspace["spec"]["template"]["spec"]["containers"][0];
    let env = dev["env"].as_array().unwrap();
    let value = |name: &str| {
        env.iter()
            .find(|e| e["name"] == name)
            .unwrap_or_else(|| panic!("missing env {name}"))["value"]
            .clone()
    };
    assert_eq!(
        value("DOCKER_HOST"),
        "unix:///workspace/.adm/docker/docker.sock"
    );
    assert_eq!(value("TESTCONTAINERS_HOST_OVERRIDE"), "docker");
    // ADM-303: the workspace knows the image build it runs.
    assert_eq!(value("DEV_IMAGE"), dev["image"]);

    // Published ports answer at docker:PORT from the dev container.
    let service = find("Service", "docker");
    assert_eq!(service["spec"]["clusterIP"], "None");
    assert_eq!(service["spec"]["selector"], *engine_labels);
    let policy = find("NetworkPolicy", "docker-engine");
    assert_eq!(policy["spec"]["podSelector"]["matchLabels"], *engine_labels);
    let from = &policy["spec"]["ingress"][0]["from"][0]["podSelector"]["matchLabels"];
    assert_eq!(from["adm.dev/workspace-id"], id);
    assert_eq!(from["adm.dev/role"], "coding");
    let dev_policy = find("NetworkPolicy", "docker-engine-egress");
    assert_eq!(
        dev_policy["spec"]["egress"][0]["to"][0]["podSelector"]["matchLabels"],
        *engine_labels
    );
    assert_eq!(
        dev_policy["spec"]["policyTypes"],
        serde_json::json!(["Egress"])
    );
}

/// TASK-176: coding workspaces on a node share one cache folder (a hostPath),
/// mounted only into the dev container and the root init container that makes
/// it UID 1000's. The Pod sets no cache variables: the image's own ENV decides
/// where caches go, so a project image that chose a location keeps it (Nick,
/// 2026-12-12). A bot never gets the folder: its /var/lib/adm-node-cache is
/// its own scratch disk.
#[test]
fn coding_workspaces_share_the_node_cache_folder_and_bots_never_get_it() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(root.path(), &["manifest", "shared"]));
    let items = manifest["items"].as_array().unwrap();
    let pod = &items
        .iter()
        .find(|item| item["kind"] == "Deployment" && item["metadata"]["name"] == "workspace")
        .unwrap()["spec"]["template"]["spec"];
    let volume = pod["volumes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|volume| volume["name"] == "node-cache")
        .expect("node cache volume");
    assert_eq!(
        volume["hostPath"],
        json!({"path":"/var/lib/adm/node-cache","type":"DirectoryOrCreate"})
    );
    let mounts_node_cache = |container: &Value| {
        container["volumeMounts"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|mount| mount["name"] == "node-cache")
    };
    let dev = &pod["containers"][0];
    assert_eq!(dev["name"], "dev");
    assert!(dev["volumeMounts"].as_array().unwrap().iter().any(|mount| {
        mount["name"] == "node-cache" && mount["mountPath"] == "/var/lib/adm-node-cache"
    }));
    let initialize = &pod["initContainers"][0];
    assert_eq!(initialize["name"], "initialize");
    assert!(mounts_node_cache(initialize));
    // Nothing else on the Pod sees it: not the /repos sidecar, not the home seed.
    for container in pod["containers"]
        .as_array()
        .unwrap()
        .iter()
        .skip(1)
        .chain(pod["initContainers"].as_array().unwrap().iter().skip(1))
    {
        assert!(!mounts_node_cache(container), "{container}");
    }
    // Nor the workspace's Docker engine.
    let engine = items
        .iter()
        .find(|item| item["kind"] == "Deployment" && item["metadata"]["name"] == "docker")
        .unwrap();
    assert!(!engine.to_string().contains("hostPath"), "{engine}");
    // The image wins: the Pod sets no cache location of its own.
    for name in [
        "GOCACHE",
        "GOMODCACHE",
        "CARGO_HOME",
        "npm_config_cache",
        "pnpm_config_store_dir",
        "XDG_CACHE_HOME",
    ] {
        assert!(
            !dev["env"]
                .as_array()
                .unwrap()
                .iter()
                .any(|entry| entry["name"] == name),
            "{name} must come from the image, not the Pod"
        );
    }

    let bot = assert_ok(adm(root.path(), &["manifest", "helper", "--role", "bot"]));
    let text = bot.to_string();
    assert!(!text.contains("hostPath"), "{text}");
    assert!(!text.contains("/var/lib/adm/node-cache"), "{text}");
    let pod = &bot["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert!(
        pod["containers"][0]["volumeMounts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|mount| {
                mount["name"] == "scratch"
                    && mount["subPath"] == "node-cache"
                    && mount["mountPath"] == "/var/lib/adm-node-cache"
            })
    );
}

/// TASK-176: the image wins, and ADM warns. A project image that puts a cache
/// on the work volume (clubhouse's GOCACHE=/workspace/.adm/go-build-cache)
/// keeps it, and `adm status` and `adm doctor` say it is on replicated storage.
#[test]
fn status_and_doctor_warn_about_a_cache_on_the_replicated_work_volume() {
    let root = fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "clubhouse", "--no-repositories"],
    ));
    let home = root.path().join("exec-home");
    // The fake kubectl runs the placement script on this host, so a Cargo home
    // on the Pod-local scratch disk is a fixture folder: inside a workspace Pod
    // the real /var/lib/adm-scratch/cache/cargo/registry links to the node
    // cache and reads as shared (TASK-123).
    let cargo_home = root.path().join("scratch-cargo");
    fs::write(
        root.path().join("exec-env.json"),
        json!({
            "HOME": home,
            "GOCACHE": "/workspace/.adm/go-build-cache",
            "GOMODCACHE": "/var/lib/adm-node-cache/go-mod",
            "npm_config_cache": "/var/lib/adm-node-cache/npm",
            "pnpm_config_store_dir": "/var/lib/adm-node-cache/pnpm",
            "CARGO_HOME": cargo_home,
        })
        .to_string(),
    )
    .unwrap();
    let status = assert_ok(adm(root.path(), &["status", "clubhouse", "--json"]));
    assert_eq!(
        status["caches"],
        json!([
            {"name":"GOCACHE","path":"/workspace/.adm/go-build-cache","placement":"replicated"},
            {"name":"GOMODCACHE","path":"/var/lib/adm-node-cache/go-mod","placement":"shared"},
            {"name":"npm cache","path":"/var/lib/adm-node-cache/npm","placement":"shared"},
            {"name":"pnpm store","path":"/var/lib/adm-node-cache/pnpm","placement":"shared"},
            {"name":"Cargo registry","path":cargo_home.join("registry"),"placement":"local"},
        ])
    );
    let warning =
        "Warning: GOCACHE is /workspace/.adm/go-build-cache, on the replicated work volume";
    let text = assert_ok_text(adm(root.path(), &["status", "clubhouse"]));
    assert!(text.contains(warning), "{text}");
    assert!(text.contains("/var/lib/adm-node-cache/go-build"), "{text}");
    assert!(!text.contains("Warning: GOMODCACHE"), "{text}");

    let doctor = assert_ok(adm(root.path(), &["doctor", "--json"]));
    assert_eq!(
        doctor["caches"],
        json!([{"workspace":"clubhouse","name":"GOCACHE","path":"/workspace/.adm/go-build-cache","placement":"replicated"}]),
        "{doctor}"
    );
    let text = assert_ok_text(adm(root.path(), &["doctor"]));
    assert!(text.contains("Caches:"), "{text}");
    assert!(
        text.contains(
            "clubhouse: GOCACHE is /workspace/.adm/go-build-cache, on the replicated work volume"
        ),
        "{text}"
    );

    // An unset Cargo home is ~/.cargo, on the work volume, unless ADM linked
    // its registry to the node cache.
    fs::create_dir_all(home.join(".cargo")).unwrap();
    symlink(
        "/var/lib/adm-node-cache/cargo/registry",
        home.join(".cargo/registry"),
    )
    .unwrap();
    fs::write(
        root.path().join("exec-env.json"),
        json!({
            "HOME": home,
            "GOCACHE": "/var/lib/adm-node-cache/go-build",
            "GOMODCACHE": "/var/lib/adm-node-cache/go-mod",
            "npm_config_cache": "/var/lib/adm-node-cache/npm",
            "pnpm_config_store_dir": "/var/lib/adm-node-cache/pnpm",
            "CARGO_HOME": "",
        })
        .to_string(),
    )
    .unwrap();
    let status = assert_ok(adm(root.path(), &["status", "clubhouse", "--json"]));
    assert!(
        status["caches"]
            .as_array()
            .unwrap()
            .iter()
            .all(|cache| cache["placement"] == "shared"),
        "{status}"
    );
    let text = assert_ok_text(adm(root.path(), &["status", "clubhouse"]));
    assert!(!text.contains("Warning"), "{text}");
    let doctor = assert_ok(adm(root.path(), &["doctor", "--json"]));
    assert_eq!(doctor["caches"], json!([]), "{doctor}");
}

/// TASK-176: one LRU cap per node. `adm node-cache-serve` (the adm-node-cache
/// DaemonSet) deletes the least recently used entries first until the folder
/// is under the cap, never one used within the grace period, and never a lock.
/// An extracted module or crate is one entry, removed whole even read-only.
#[test]
fn the_node_cache_evicts_the_least_recently_used_entries_past_its_cap() {
    let root = tempfile::tempdir().unwrap();
    let cache = root.path().join("node-cache");
    let mib = 1usize << 20;
    let now = std::time::SystemTime::now();
    let days_ago = |days: u64| now - std::time::Duration::from_secs(days * 86_400);
    fn age(path: &Path, when: std::time::SystemTime) {
        if path.is_dir() {
            for entry in fs::read_dir(path).unwrap() {
                age(&entry.unwrap().path(), when);
            }
        }
        let times = fs::FileTimes::new().set_accessed(when).set_modified(when);
        fs::File::open(path).unwrap().set_times(times).unwrap();
    }
    let write = |relative: &str, bytes: usize| {
        let path = cache.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, vec![7u8; bytes]).unwrap();
        path
    };
    // A: a downloaded module version, grouped with its .info and .mod; its
    // lock file is never deleted.
    for (file, bytes) in [
        ("v1.0.0.zip", mib),
        ("v1.0.0.info", 10),
        ("v1.0.0.mod", 10),
        ("v1.0.0.lock", 0),
    ] {
        write(
            &format!("go-mod/cache/download/example.com/old/@v/{file}"),
            bytes,
        );
    }
    age(&cache.join("go-mod/cache/download"), days_ago(10));
    // B: the extracted module, read-only as Go leaves it.
    let module = cache.join("go-mod/example.com/old@v1.0.0");
    write("go-mod/example.com/old@v1.0.0/old.go", mib);
    age(&cache.join("go-mod/example.com"), days_ago(9));
    // C: an unpacked crate.
    let krate = cache.join("cargo/registry/src/index.crates.io-1949cf8c6b5b557f/itoa-1.0.11");
    write(
        "cargo/registry/src/index.crates.io-1949cf8c6b5b557f/itoa-1.0.11/src/lib.rs",
        mib,
    );
    write(
        "cargo/registry/src/index.crates.io-1949cf8c6b5b557f/itoa-1.0.11/.cargo-ok",
        6,
    );
    age(&cache.join("cargo/registry/src"), days_ago(8));
    // D: an npm content blob, used three days ago.
    let blob = write("npm/_cacache/content-v2/sha512/ab/cd/abcdef", mib);
    age(&blob, days_ago(3));
    // D2 (ADM-106): in pnpm's store, a package file, and a package that pnpm installed in the
    // store itself, which goes whole although one of its files is newer than the other.
    let pnpm_file = write("pnpm/v11/files/ab/cdef", mib);
    age(&pnpm_file, days_ago(7));
    let linked = cache.join("pnpm/v11/links/@/tool/1.0.0/0123abcd");
    let linked_package = "pnpm/v11/links/@/tool/1.0.0/0123abcd/node_modules/tool";
    let older = write(&format!("{linked_package}/index.js"), mib);
    let newer = write(&format!("{linked_package}/package.json"), 10);
    age(&linked, days_ago(20));
    age(&older, days_ago(20));
    age(&newer, days_ago(6));
    // E: a Go build output used just now.
    let fresh = write("go-build/ef/ef01-d", mib);
    // Never evicted: Go's trim stamp, Cargo's package cache lock and pnpm's index, which another
    // workspace may have open.
    let pnpm_index = ["index.db", "index.db-wal", "index.db-shm"].map(|name| {
        let path = write(&format!("pnpm/v11/{name}"), 10);
        age(&path, days_ago(30));
        path
    });
    let trim = write("go-build/trim.txt", 10);
    age(&trim, days_ago(30));
    let lock = write("cargo/.package-cache", 0);
    age(&lock, days_ago(30));
    for path in [module.join("old.go"), module.clone()] {
        let mode = if path.is_dir() { 0o555 } else { 0o444 };
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
    }
    age(&module, days_ago(9));
    // Listing a folder moves its atime, and the sweep, `du` and backups all do
    // that; it is not a use of the module or crate inside (ADM-194).
    fn list(dir: &Path) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                list(&path);
            }
        }
    }
    list(&cache);

    let sweep = |cap: &str| {
        Command::new(env!("CARGO_BIN_EXE_adm"))
            .env("ADM_STATE_DIR", root.path().join("state"))
            .env("ADM_NODE_CACHE_CAP", cap)
            .args(["node-cache-serve", "--once", "--root"])
            .arg(&cache)
            .output()
            .unwrap()
    };
    let output = sweep(&(5 * mib / 2).to_string());
    let log = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{log}");
    assert!(log.contains("evicted 5 entries"), "{log}");
    let download = cache.join("go-mod/cache/download/example.com/old/@v");
    for gone in [
        download.join("v1.0.0.zip"),
        download.join("v1.0.0.info"),
        download.join("v1.0.0.mod"),
        module.clone(),
        krate.clone(),
        pnpm_file,
        linked,
    ] {
        assert!(
            !gone.exists(),
            "{} should be evicted: {log}",
            gone.display()
        );
    }
    for kept in [
        download.join("v1.0.0.lock"),
        blob.clone(),
        fresh.clone(),
        trim.clone(),
        lock.clone(),
    ] {
        assert!(kept.exists(), "{} should be kept: {log}", kept.display());
    }

    // Past a cap it cannot meet, it still keeps what was used within a day.
    let output = sweep("512Ki");
    let log = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{log}");
    assert!(!blob.exists(), "{log}");
    assert!(fresh.exists(), "{log}");
    assert!(log.contains("over the cap"), "{log}");
    assert!(log.contains("used within the last 24h"), "{log}");
    for kept in pnpm_index {
        assert!(kept.exists(), "{} should be kept: {log}", kept.display());
    }
}

#[test]
fn bots_get_no_docker_engine() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(root.path(), &["manifest", "helper", "--role", "bot"]));
    let text = manifest.to_string();
    assert!(!text.contains("docker"), "{text}");
    // The cache paths are set in the shared base image, so a bot gets the
    // scratch disk too (TASK-87), and no /repos sidecar.
    let pod = &manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert!(pod["volumes"].as_array().unwrap().iter().any(
        |v| v["ephemeral"]["volumeClaimTemplate"]["spec"]["storageClassName"] == "adm-scratch"
    ));
    let bot = &pod["containers"][0];
    assert!(bot["volumeMounts"].as_array().unwrap().iter().any(|mount| {
        mount["name"] == "scratch" && mount["mountPath"] == "/var/lib/adm-scratch"
    }));
}

/// ADM-404: a bot with `--browser` gets its own tightly isolated browser Pod
/// (running `adm-browser-mcp --serve 8931 browser`), Service, `browserUrl` in
/// `workspace.json`, and three NetworkPolicies that keep the browser Pod from
/// ADM's lifecycle, private/cluster addresses and everything else. Bots without
/// `--browser` and coding agents keep the exact manifest they had before.
#[test]
fn a_bot_with_browser_gets_its_own_isolated_browser_pod_and_others_are_unchanged() {
    let root = tempfile::tempdir().unwrap();

    // --browser is only for bots.
    let refused = adm(root.path(), &["manifest", "coder", "--browser"]);
    assert!(!refused.status.success(), "coding --browser must fail");
    let stderr = String::from_utf8_lossy(&refused.stderr);
    assert!(stderr.contains("--browser is only for bots"), "{stderr}");

    // Both ordinary bots and --no-control bots can have a browser.
    for extra in [&[][..], &["--no-control"][..]] {
        let mut args = vec!["manifest", "helper", "--role", "bot", "--browser"];
        args.extend_from_slice(extra);
        let manifest = assert_ok(adm(root.path(), &args));
        let items = manifest["items"].as_array().unwrap();
        let find = |kind: &str, name: &str| {
            items
                .iter()
                .find(|item| item["kind"] == kind && item["metadata"]["name"] == name)
                .unwrap_or_else(|| panic!("missing {kind} {name} for {extra:?}"))
        };

        let workspace = find("Deployment", "workspace");
        let id = workspace["metadata"]["labels"]["adm.dev/workspace-id"]
            .as_str()
            .unwrap();
        let namespace = workspace["metadata"]["namespace"].as_str().unwrap();
        let bot_labels = json!({
            "app.kubernetes.io/managed-by": "adm",
            "adm.dev/workspace-id": id,
            "adm.dev/role": "bot",
        });
        let browser_labels = json!({
            "app.kubernetes.io/managed-by": "adm",
            "adm.dev/browser-of": id,
        });

        // Deployment "browser".
        let browser = find("Deployment", "browser");
        assert_eq!(browser["metadata"]["namespace"], namespace);
        assert_eq!(browser["metadata"]["labels"], browser_labels);
        assert_eq!(browser["spec"]["replicas"], 1);
        assert_eq!(browser["spec"]["strategy"]["type"], "Recreate");
        assert_eq!(browser["spec"]["selector"]["matchLabels"], browser_labels);
        let template_labels = &browser["spec"]["template"]["metadata"]["labels"];
        assert_eq!(*template_labels, browser_labels);
        assert!(template_labels.get("adm.dev/workspace-id").is_none());
        assert!(template_labels.get("adm.dev/role").is_none());

        let pod = &browser["spec"]["template"]["spec"];
        assert_eq!(pod["hostUsers"], false);
        assert_eq!(pod["automountServiceAccountToken"], false);
        assert_eq!(pod["enableServiceLinks"], false);
        assert!(pod.get("volumes").is_none(), "{pod}");
        assert!(pod.get("initContainers").is_none(), "{pod}");
        assert!(pod.get("serviceAccountName").is_none(), "{pod}");
        assert!(pod.get("imagePullSecrets").is_none(), "{pod}");
        assert!(!browser.to_string().contains("emptyDir"), "{browser}");

        let containers = pod["containers"].as_array().unwrap();
        assert_eq!(containers.len(), 1, "{containers:?}");
        let container = &containers[0];
        assert_eq!(container["name"], "browser");
        let command = container["command"].as_array().unwrap();
        let joined = command
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" ");
        assert!(
            joined.ends_with("adm-browser-mcp /tmp/browser --serve 8931 browser"),
            "{command:?}"
        );
        assert!(container.get("env").is_none(), "{container}");
        assert!(container.get("envFrom").is_none(), "{container}");
        assert!(container.get("volumeMounts").is_none(), "{container}");
        assert!(!browser.to_string().contains("ADM_LIFECYCLE_URL"));
        assert!(!browser.to_string().contains("adm-lifecycle"));

        let security = &container["securityContext"];
        assert_eq!(security["runAsUser"], 1000);
        assert_eq!(security["runAsGroup"], 1000);
        assert_eq!(security["runAsNonRoot"], true);
        assert_eq!(security["allowPrivilegeEscalation"], false);
        assert_eq!(security["capabilities"], json!({"drop": ["ALL"]}));
        assert_eq!(
            security["seccompProfile"],
            json!({"type": "RuntimeDefault"})
        );

        let resources = &container["resources"];
        assert_eq!(
            resources["requests"],
            json!({"cpu": "50m", "memory": "128Mi"})
        );
        assert_eq!(
            resources["limits"],
            json!({"cpu": "1", "memory": "1536Mi", "ephemeral-storage": "2Gi"})
        );

        // Service "browser", port 8931.
        let service = find("Service", "browser");
        assert_eq!(service["metadata"]["namespace"], namespace);
        assert_eq!(service["metadata"]["labels"], browser_labels);
        assert_eq!(service["spec"]["selector"], browser_labels);
        let ports = service["spec"]["ports"].as_array().unwrap();
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0]["port"], 8931);
        assert_eq!(ports[0]["targetPort"], 8931);

        // browserUrl in workspace.json.
        let config: Value = serde_json::from_str(
            find("ConfigMap", "workspace-runtime")["data"]["workspace.json"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(config["browserUrl"], "http://browser:8931/mcp");

        // NetworkPolicy "workspace-isolation" excludes the browser Pod.
        let isolation = find("NetworkPolicy", "workspace-isolation");
        assert_eq!(
            isolation["spec"]["podSelector"],
            json!({"matchExpressions": [{"key": "adm.dev/browser-of", "operator": "DoesNotExist"}]})
        );

        // The browser's policies come first, so its Pod never runs without them.
        let position = |kind: &str, name: &str| {
            items
                .iter()
                .position(|item| item["kind"] == kind && item["metadata"]["name"] == name)
                .unwrap()
        };
        for policy in ["browser-isolation", "browser-access"] {
            assert!(position("NetworkPolicy", policy) < position("Deployment", "browser"));
        }

        // NetworkPolicy "browser-isolation": Ingress only from bot's Pod on 8931;
        // Egress only DNS in kube-system and TCP 80/443 to public addresses.
        let browser_isolation = find("NetworkPolicy", "browser-isolation");
        assert_eq!(browser_isolation["metadata"]["namespace"], namespace);
        assert_eq!(browser_isolation["metadata"]["labels"], browser_labels);
        assert_eq!(
            browser_isolation["spec"]["podSelector"],
            json!({"matchLabels": browser_labels})
        );
        assert_eq!(
            browser_isolation["spec"]["policyTypes"],
            json!(["Ingress", "Egress"])
        );
        assert_eq!(
            browser_isolation["spec"]["ingress"],
            json!([{
                "from": [{"podSelector": {"matchLabels": bot_labels}}],
                "ports": [{"protocol": "TCP", "port": 8931}]
            }])
        );
        let browser_egress = browser_isolation["spec"]["egress"].as_array().unwrap();
        assert_eq!(browser_egress.len(), 2, "{browser_isolation}");
        assert_eq!(
            browser_egress[0],
            json!({
                "to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "kube-system"}}}],
                "ports": [{"protocol": "UDP", "port": 53}, {"protocol": "TCP", "port": 53}]
            })
        );
        assert_eq!(browser_egress[1]["to"][0]["ipBlock"]["cidr"], "0.0.0.0/0");
        assert_eq!(
            browser_egress[1]["ports"],
            json!([{"protocol": "TCP", "port": 80}, {"protocol": "TCP", "port": 443}])
        );
        let excepted = browser_egress[1]["to"][0]["ipBlock"]["except"]
            .as_array()
            .unwrap();
        for private in [
            "10.0.0.0/8",
            "100.64.0.0/10",
            "169.254.0.0/16",
            "172.16.0.0/12",
            "192.168.0.0/16",
        ] {
            assert!(
                excepted.iter().any(|range| range == private),
                "missing {private} in {excepted:?}"
            );
        }
        // Same excepted ranges as workspace-isolation's first ipBlock rule.
        let workspace_public = isolation["spec"]["egress"]
            .as_array()
            .unwrap()
            .iter()
            .find(|rule| rule["to"][0]["ipBlock"]["cidr"] == "0.0.0.0/0")
            .unwrap();
        assert_eq!(
            browser_egress[1]["to"], workspace_public["to"],
            "browser-isolation must except the exact same private and cluster ranges"
        );

        // NetworkPolicy "browser-access": bot's Pod may connect to browser on 8931.
        let browser_access = find("NetworkPolicy", "browser-access");
        assert_eq!(browser_access["metadata"]["namespace"], namespace);
        assert_eq!(browser_access["metadata"]["labels"], browser_labels);
        assert_eq!(
            browser_access["spec"]["podSelector"],
            json!({"matchLabels": bot_labels})
        );
        assert_eq!(browser_access["spec"]["policyTypes"], json!(["Egress"]));
        assert_eq!(
            browser_access["spec"]["egress"],
            json!([{
                "to": [{"podSelector": {"matchLabels": browser_labels}}],
                "ports": [{"protocol": "TCP", "port": 8931}]
            }])
        );
    }

    // Bots without --browser and coding agents are completely unchanged.
    for args in [
        &["manifest", "plain-bot", "--role", "bot"][..],
        &["manifest", "plain-coder"][..],
    ] {
        let manifest = assert_ok(adm(root.path(), args));
        let items = manifest["items"].as_array().unwrap();
        assert!(
            items.iter().all(|item| {
                let name = item["metadata"]["name"].as_str().unwrap_or_default();
                !matches!(name, "browser" | "browser-isolation" | "browser-access")
            }),
            "{args:?}: {manifest}"
        );
        let isolation = items
            .iter()
            .find(|item| {
                item["kind"] == "NetworkPolicy" && item["metadata"]["name"] == "workspace-isolation"
            })
            .unwrap();
        assert_eq!(isolation["spec"]["podSelector"], json!({}), "{args:?}");
        let runtime = items
            .iter()
            .find(|item| {
                item["kind"] == "ConfigMap" && item["metadata"]["name"] == "workspace-runtime"
            })
            .unwrap();
        let config: Value =
            serde_json::from_str(runtime["data"]["workspace.json"].as_str().unwrap()).unwrap();
        assert!(config.get("browserUrl").is_none(), "{args:?}: {config}");
    }
}

#[test]
fn sudo_is_the_standard_workspace_policy_and_has_no_opt_in_flag() {
    let root = tempfile::tempdir().unwrap();
    let manifest = assert_ok(adm(root.path(), &["manifest", "normal"]));
    let forbidden = adm(root.path(), &["manifest", "normal", "--allow-sudo"]);
    assert!(
        !forbidden.status.success(),
        "the obsolete opt-in flag must be removed"
    );
    assert!(String::from_utf8_lossy(&forbidden.stderr).contains("unexpected argument"));
    let dev = &manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"]["containers"][0];
    assert_eq!(dev["securityContext"]["allowPrivilegeEscalation"], true);
}

#[test]
fn zsh_completions_load_and_complete_cli_commands_and_flags_offline() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("config/adm")).unwrap();
    fs::write(root.path().join("config/adm/config.json"), "not json").unwrap();
    let output = adm_command()
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("XDG_DATA_HOME", root.path().join("data"))
        .env("ADM_STATE_DIR", root.path().join("state"))
        .env("KUBECONFIG", root.path().join("missing-kubeconfig"))
        .args([
            "--runner-url",
            "http://127.0.0.1:1",
            "--kubectl",
            "/missing/kubectl",
            "completions",
            "zsh",
        ])
        .output()
        .expect("run completion generation through the public CLI");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let script = String::from_utf8(output.stdout).unwrap();
    assert!(script.contains("_adm"), "{script}");
    assert!(script.contains("herdr"), "{script}");
    assert!(script.contains("--branch"), "{script}");
    assert!(script.contains("--browser"), "{script}");
    assert!(script.contains("--base"), "{script}");
    assert!(!root.path().join("data/adm").exists());
    assert!(!root.path().join("state").exists());

    let script_path = root.path().join("_adm");
    fs::write(&script_path, script).unwrap();
    if Command::new("zsh").arg("--version").output().is_err() {
        eprintln!("skipping interactive completion assertions because zsh is unavailable");
        return;
    }
    // Insecure ambient completion paths must not consume the PTY's test input.
    let insecure_completions = root.path().join("insecure-completions");
    fs::create_dir(&insecure_completions).unwrap();
    fs::set_permissions(&insecure_completions, fs::Permissions::from_mode(0o777)).unwrap();
    let driver = root.path().join("completion-test.zsh");
    fs::write(
        &driver,
        r#"zmodload zsh/zpty
zpty adm-completion zsh -f -i
zpty -w adm-completion $'stty -echo\nfpath=("$ADM_TEST_INSECURE_COMPLETIONS" $fpath)\nautoload -Uz compinit\ncompinit -D -i\nsource "$ADM_TEST_COMPLETION_SCRIPT"\ncompdef _adm adm\nfunction adm() { print -r -- "__ADM_RESULT__:$*"; }\nprint __ADM_READY__\n'
zpty -r -m adm-completion output '*__ADM_READY__*'
print -r -- "$output"
for input in $'adm li\t' $'adm herdr b\t' $'adm list --j\t' $'adm --state-d\t' $'adm create complete --bra\t' $'adm create complete --bro\t' $'adm create complete --ba\t' $'adm system-l\t' $'adm system-log --fo\t'; do
  zpty -w adm-completion "$input"
  zpty -r -m adm-completion output '*__ADM_RESULT__*'
  print -r -- "$output"
done
zpty -d adm-completion
"#,
    )
    .unwrap();
    let zsh = Command::new("zsh")
        .env("ZDOTDIR", root.path())
        .env("ADM_TEST_COMPLETION_SCRIPT", &script_path)
        .env("ADM_TEST_INSECURE_COMPLETIONS", &insecure_completions)
        .arg("-f")
        .arg(&driver)
        .output()
        .expect("load completion script in zsh");
    assert!(
        zsh.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&zsh.stdout),
        String::from_utf8_lossy(&zsh.stderr)
    );
    let candidates = String::from_utf8_lossy(&zsh.stdout);
    for candidate in [
        "adm list",
        "adm herdr bind",
        "adm list --json",
        "adm --state-dir",
        "adm create complete --branch",
        "adm create complete --browser",
        "adm create complete --base",
        "adm system-log",
        "adm system-log --follow",
    ] {
        assert!(
            candidates.contains(candidate),
            "missing {candidate:?}: {candidates}"
        );
    }
}

#[test]
fn system_log_merges_cluster_service_logs_in_time_order_with_service_prefixes() {
    // TASK-109: one command for the logs of the cluster-owned ADM services.
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("config")).unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/env python3
import json, os, pathlib, sys
here = pathlib.Path(__file__).parent
args = sys.argv[1:]
with open(here / 'kubectl-invocations', 'a') as calls:
    calls.write(json.dumps({'args': args, 'kubeconfig': os.environ.get('KUBECONFIG')}) + '\n')
container = args[args.index('-c') + 1]
lines = {
    'lifecycle': ['2026-10-30T14:00:01Z lifecycle listening', '2026-10-30T14:00:03.5Z lease renewed'],
    'provider-auth': ['2026-10-30T14:00:01.25Z {"event":"refresh_started"}', '2026-10-30T14:00:02.000000001Z {"event":"refresh_succeeded"}'],
    'failover': ['2026-10-30T14:00:02.5Z adm failover: sweeping'],
    'external-mcp': ['2026-10-30T14:00:02.75Z {"event":"execute"}'],
    'node-cache': ['2026-10-30T14:00:03Z adm node-cache: evicted 3 entries'],
    'agy-gateway': ['2026-10-30T14:00:03.25Z {"status":200}'],
}[container]
for line in lines:
    print(line, flush=True)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let kubeconfig = root.path().join("client-kubeconfig");
    let run = |arguments: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .env("XDG_DATA_HOME", root.path().join("data"))
            .arg("--kubectl")
            .arg(&kubectl)
            .arg("--kubeconfig")
            .arg(&kubeconfig)
            .args(["--lifecycle-namespace", "adm-test", "system-log"])
            .args(arguments)
            .output()
            .expect("run adm system-log")
    };
    let invocations = || {
        let calls = fs::read_to_string(root.path().join("kubectl-invocations")).unwrap_or_default();
        fs::remove_file(root.path().join("kubectl-invocations")).ok();
        let mut calls = calls
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        calls.sort_by_key(|call| call["args"].to_string());
        calls
    };

    let merged = run(&[]);
    assert!(
        merged.status.success(),
        "{}",
        String::from_utf8_lossy(&merged.stderr)
    );
    assert_eq!(
        String::from_utf8(merged.stdout).unwrap(),
        concat!(
            "lifecycle     2026-10-30T14:00:01Z lifecycle listening\n",
            "provider-auth 2026-10-30T14:00:01.25Z {\"event\":\"refresh_started\"}\n",
            "provider-auth 2026-10-30T14:00:02.000000001Z {\"event\":\"refresh_succeeded\"}\n",
            "failover      2026-10-30T14:00:02.5Z adm failover: sweeping\n",
            "external-mcp  2026-10-30T14:00:02.75Z {\"event\":\"execute\"}\n",
            "node-cache    2026-10-30T14:00:03Z adm node-cache: evicted 3 entries\n",
            "agy-gateway   2026-10-30T14:00:03.25Z {\"status\":200}\n",
            "lifecycle     2026-10-30T14:00:03.5Z lease renewed\n",
        )
    );
    let calls = invocations();
    assert_eq!(calls.len(), 6, "{calls:?}");
    // adm-failover, adm-external-mcp and adm-agy-gateway run two replicas
    // (TASK-91, TASK-238, ADM-393) and adm-node-cache one per node (TASK-176),
    // so they are read by label, not one Pod.
    for (call, (workload, container)) in calls.iter().zip([
        (
            "--selector=app.kubernetes.io/name=adm-agy-gateway",
            "agy-gateway",
        ),
        (
            "--selector=app.kubernetes.io/name=adm-external-mcp",
            "external-mcp",
        ),
        ("--selector=app.kubernetes.io/name=adm-failover", "failover"),
        (
            "--selector=app.kubernetes.io/name=adm-node-cache",
            "node-cache",
        ),
        ("deployment/adm-lifecycle", "lifecycle"),
        ("deployment/adm-lifecycle", "provider-auth"),
    ]) {
        assert_eq!(
            call["args"],
            serde_json::json!([
                "logs",
                "-n",
                "adm-test",
                workload,
                "-c",
                container,
                "--timestamps",
                "--since=1h"
            ])
        );
        assert_eq!(call["kubeconfig"], kubeconfig.to_str().unwrap());
    }

    let followed = run(&["--service", "provider-auth", "--since", "10m", "--follow"]);
    assert!(
        followed.status.success(),
        "{}",
        String::from_utf8_lossy(&followed.stderr)
    );
    assert_eq!(
        String::from_utf8(followed.stdout).unwrap(),
        concat!(
            "provider-auth 2026-10-30T14:00:01.25Z {\"event\":\"refresh_started\"}\n",
            "provider-auth 2026-10-30T14:00:02.000000001Z {\"event\":\"refresh_succeeded\"}\n",
        )
    );
    let calls = invocations();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(
        calls[0]["args"],
        serde_json::json!([
            "logs",
            "-n",
            "adm-test",
            "deployment/adm-lifecycle",
            "-c",
            "provider-auth",
            "--timestamps",
            "--since=10m",
            "--follow"
        ])
    );

    let unknown = run(&["--service", "nope"]);
    assert!(!unknown.status.success());
    let stderr = String::from_utf8_lossy(&unknown.stderr);
    assert!(stderr.contains("unknown service nope"), "{stderr}");
    assert!(stderr.contains("lifecycle, provider-auth"), "{stderr}");
    assert!(invocations().is_empty());
}

#[test]
fn herdr_bound_pane_failure_stays_visible_until_the_user_closes_it() {
    use std::io::BufRead;
    use std::os::fd::{FromRawFd, RawFd};

    let root = fixture();
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "pane-failure", "--no-repositories"],
    ));
    let socket = root.path().join("herdr-pane-failure.sock");
    let bound = adm_in_herdr(
        root.path(),
        &["herdr", "bind", "pane-failure", "w31"],
        &socket,
    );
    assert!(
        bound.status.success(),
        "{}",
        String::from_utf8_lossy(&bound.stderr)
    );

    // Herdr closes a pane as soon as its shell exits, so an immediate exit
    // would hide the routing error. A real pane has a terminal on stdin.
    let mut master: RawFd = -1;
    let mut slave: RawFd = -1;
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
            )
        },
        0
    );
    let mut master = unsafe { fs::File::from_raw_fd(master) };
    let slave = unsafe { fs::File::from_raw_fd(slave) };
    let mut command = adm_command();
    command
        .env("XDG_CONFIG_HOME", root.path().join("config"))
        .env("HERDR_ENV", "1")
        .env("HERDR_SOCKET_PATH", &socket)
        .env("HERDR_WORKSPACE_ID", "w31")
        .env("HERDR_PANE_ID", "w31:p2")
        .arg("--state-dir")
        .arg(root.path().join("state"))
        .args(["--kubectl", "/bin/false"]);
    configure_lifecycle(&mut command, root.path());
    let mut child = command
        .args(["herdr", "route-shell", "--"])
        .stdin(Stdio::from(slave.try_clone().unwrap()))
        .stdout(Stdio::from(slave))
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = std::io::BufReader::new(child.stderr.take().unwrap());
    let mut shown = String::new();
    while !shown.contains("Press Enter") {
        let mut line = String::new();
        if stderr.read_line(&mut line).unwrap() == 0 {
            break;
        }
        shown.push_str(&line);
    }
    assert!(
        shown.contains("Press Enter to close this pane"),
        "routing failure must hold the pane open: {shown}"
    );
    assert!(
        shown.contains(workspace["id"].as_str().unwrap()),
        "failure must name the bound immutable workspace: {shown}"
    );
    master.write_all(b"\n").unwrap();
    let status = child.wait().unwrap();
    assert!(!status.success());
}

fn registered_repositories(root: &Path) -> Vec<String> {
    assert_ok(adm(root, &["repos", "list", "--json"]))["repositories"]
        .as_array()
        .unwrap()
        .iter()
        .map(|repository| repository["repo"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn repos_clone_registers_once_and_list_and_remove_manage_the_cluster_registry() {
    let root = fixture();
    fake_github_repository(root.path(), "owner/project", &["trunk"]);
    fake_github_repository(root.path(), "owner/second", &["release"]);
    assert_eq!(registered_repositories(root.path()), Vec::<String>::new());
    let cloned = adm(root.path(), &["repos", "clone", "owner/project"]);
    assert!(
        cloned.status.success(),
        "{}",
        String::from_utf8_lossy(&cloned.stderr)
    );
    // Registering again is not an error and does not duplicate the entry.
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/project"]));
    assert_ok_text(adm(
        root.path(),
        &["repos", "clone", "owner/second", "--ref", "release"],
    ));
    assert_eq!(
        registered_repositories(root.path()),
        ["owner/project", "owner/second"]
    );
    let listed = assert_ok_text(adm(root.path(), &["repos", "list"]));
    assert!(listed.contains("owner/project"), "{listed}");
    assert!(listed.contains("owner/second"), "{listed}");
    assert!(listed.contains("release"), "{listed}");
    assert!(listed.contains("GitHub:"), "{listed}");
    assert_ok_text(adm(root.path(), &["repos", "remove", "owner/second"]));
    assert_eq!(registered_repositories(root.path()), ["owner/project"]);
    let missing = adm(root.path(), &["repos", "remove", "owner/second"]);
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("owner/second is not registered"));
}

/// TASK-171: `adm storage` shows each node's room up to Longhorn's line,
/// what uses it, and what can be removed, biggest first, with the command
/// that removes each. It only reads.
#[test]
fn storage_shows_each_nodes_room_what_uses_it_and_what_can_be_removed() {
    let root = fixture();
    let gib = 1u64 << 30;
    fake_github_repository(root.path(), "owner/small", &["trunk"]);
    fake_github_repository(root.path(), "owner/large", &["trunk"]);
    // A bigger history makes owner/large's base bigger than owner/small's.
    let seed = root.path().join("seed-owner-large");
    let noise: String = (0..200_000).map(|i| format!("{i:x}")).collect();
    fs::write(seed.join("data.txt"), noise).unwrap();
    repository_git(&seed, &["add", "data.txt"]);
    repository_git(
        &seed,
        &[
            "-c",
            "user.name=F",
            "-c",
            "user.email=f@example.invalid",
            "commit",
            "-m",
            "data",
        ],
    );
    let upstream = root.path().join("upstreams/owner/large.git");
    repository_git(
        &seed,
        &["push", upstream.to_str().unwrap(), "HEAD:refs/heads/trunk"],
    );
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/small"]));
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/large"]));
    let big = assert_ok(adm(
        root.path(),
        &["create", "--json", "big", "--no-repositories"],
    ));
    let small = assert_ok(adm(
        root.path(),
        &["create", "--json", "small", "--no-repositories"],
    ));

    let node = |name: &str, used: u64| json!({"metadata":{"name":name},"status":{"diskStatus":{"d":{"storageMaximum":100 * gib,"storageAvailable":(100 - used) * gib}}}});
    fs::write(
        root.path().join("longhorn-nodes.json"),
        json!({"items":[node("node-a", 40), node("node-b", 86), node("node-c", 30)]}).to_string(),
    )
    .unwrap();
    let volume = |name: &str, namespace: &Value, pvc: &str, size: u64| json!({"metadata":{"name":name},"status":{"kubernetesStatus":{"namespace":namespace,"pvcName":pvc},"actualSize":size}});
    fs::write(
        root.path().join("longhorn-volumes.json"),
        json!({"items":[
            volume("v-big-work", &big["namespace"], "work", 3 * gib),
            volume("v-big-scratch", &big["namespace"], "workspace-abc-scratch", 5 * gib),
            volume("v-big-docker", &big["namespace"], "docker-abc-scratch", 4 * gib),
            volume("v-small-work", &small["namespace"], "work", gib),
            volume("v-bases", &json!("adm-system"), "adm-repository-bases", 2 * gib),
            volume("v-state", &json!("adm-system"), "adm-lifecycle-state", gib / 2),
            // The image cache's disk is named after its Pod, one copy.
            volume("v-cache", &json!("adm-system"), "adm-image-cache-6d5f9-x7k2q-cache", 3 * gib),
            volume("v-outline", &json!("outline"), "data", 6 * gib),
        ]})
        .to_string(),
    )
    .unwrap();
    let replica = |volume: &str, node: &str| json!({"spec":{"volumeName":volume,"nodeID":node}});
    let mut replicas = Vec::new();
    for volume in [
        "v-big-work",
        "v-small-work",
        "v-bases",
        "v-state",
        "v-outline",
    ] {
        for node in ["node-a", "node-b", "node-c"] {
            replicas.push(replica(volume, node));
        }
    }
    replicas.push(replica("v-cache", "node-a"));
    replicas.push(replica("v-big-scratch", "node-b"));
    replicas.push(replica("v-big-docker", "node-b"));
    fs::write(
        root.path().join("longhorn-replicas.json"),
        json!({"items":replicas}).to_string(),
    )
    .unwrap();
    // node-c's kubelet is unreachable: its images are unknown, not zero.
    fs::write(
        root.path().join("node-images.json"),
        json!({"node-a":20 * gib,"node-b":25 * gib}).to_string(),
    )
    .unwrap();
    fs::remove_file(root.path().join("kubectl-all-calls")).ok();

    let report = assert_ok(adm(root.path(), &["storage", "--json"]));
    let nodes = report["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 3);
    let b = &nodes[1];
    assert_eq!(b["node"], "node-b");
    assert_eq!(b["usedPercent"], 86);
    assert_eq!(b["level"], "warning");
    assert_eq!(b["usedBytes"], 86 * gib);
    assert_eq!(b["lineBytes"], 85 * gib);
    assert_eq!(b["roomBytes"], 0);
    // Workspaces: both work volumes' copies here plus big's two scratch disks.
    assert_eq!(
        b["usedBy"],
        json!({
            "workspaces": 13 * gib,
            "repositoryBases": 2 * gib,
            "imageCache": 0,
            "admSystem": gib / 2,
            "containerImages": 25 * gib,
            "other": 86 * gib - 13 * gib - 2 * gib - gib / 2 - 25 * gib,
        })
    );
    let a = &nodes[0];
    assert_eq!(a["roomBytes"], 45 * gib);
    assert_eq!(a["usedBy"]["workspaces"], 4 * gib);
    assert_eq!(a["usedBy"]["imageCache"], 3 * gib);
    assert_eq!(nodes[2]["usedBy"]["containerImages"], Value::Null);
    // Work volumes and the bases have a copy on every node: the fullest
    // node sets how much more of them fits.
    assert_eq!(report["replicatedRoomBytes"], 0);

    let workspaces = report["workspaces"].as_array().unwrap();
    assert_eq!(workspaces[0]["name"], "big");
    assert_eq!(workspaces[0]["bytes"], 12 * gib);
    assert_eq!(workspaces[0]["workBytes"], 3 * gib);
    assert_eq!(workspaces[0]["scratchBytes"], 9 * gib);
    assert_eq!(workspaces[0]["scratchNodes"], json!(["node-b"]));
    assert_eq!(workspaces[0]["remove"], "adm destroy big");
    assert_eq!(workspaces[1]["name"], "small");
    assert_eq!(workspaces[1]["bytes"], gib);

    // The bytes of every file in the base on disk.
    let du = |repo: &str| {
        let output = Command::new("find")
            .arg(root.path().join("bases").join(format!("{repo}.git")))
            .args(["-type", "f", "-printf", "%s\\n"])
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|size| size.parse::<u64>().unwrap())
            .sum::<u64>()
    };
    let repositories = report["repositories"].as_array().unwrap();
    assert_eq!(repositories[0]["repo"], "owner/large");
    assert_eq!(repositories[0]["bytes"], du("owner/large"));
    assert_eq!(repositories[0]["remove"], "adm repos remove owner/large");
    assert_eq!(repositories[1]["repo"], "owner/small");
    assert_eq!(repositories[1]["bytes"], du("owner/small"));
    assert!(du("owner/large") > du("owner/small"));

    let text = assert_ok_text(adm(root.path(), &["storage"]));
    for expected in [
        "node-b  86.0Gi used of 85.0Gi allowed (86%), 0 B left",
        "workspaces 13.0Gi, repository bases 2.0Gi, image cache 0 B, ADM system 512.0Mi, container images 25.0Gi, other 45.5Gi",
        "Warning: node-b is 86% used: Longhorn refuses new workspaces above 85% and the kubelet is deleting unused images.",
        "container images unknown",
        "big  12.0Gi  (work 3.0Gi on every node, scratch 9.0Gi on node-b)",
        "Workspaces (remove with adm destroy NAME):",
        "Repositories (remove with adm repos remove OWNER/REPO):",
    ] {
        assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
    }
    assert!(!text.contains("×3"), "{text}");
    assert!(
        text.contains(&format!("owner/large  {}", human_bytes(du("owner/large")))),
        "{text}"
    );
    let listed = assert_ok_text(adm(root.path(), &["repos", "list"]));
    assert!(
        listed.contains(&format!("owner/small  {}", human_bytes(du("owner/small")))),
        "{listed}"
    );

    // The lifecycle fixture renews its Lease (`replace`) every 5 s through the
    // same kubectl, so only the adm commands' own calls count: a renewal landing
    // in this window failed CI (run 49046800490).
    let lifecycle = root.lifecycle.id();
    let calls = fs::read_to_string(root.path().join("kubectl-all-calls")).unwrap();
    let mut checked = 0;
    for line in calls.lines() {
        let entry: Value = serde_json::from_str(line).unwrap();
        if entry["caller"] == lifecycle {
            continue;
        }
        checked += 1;
        let call: Vec<String> = serde_json::from_value(entry["args"].clone()).unwrap();
        let verb = if call[0] == "-n" { &call[2] } else { &call[0] };
        assert!(
            matches!(verb.as_str(), "get" | "port-forward"),
            "adm storage must only read: {call:?}"
        );
    }
    assert!(
        checked > 0,
        "no kubectl call from adm storage was seen:\n{calls}"
    );
}

/// ADM-173: `adm nodes` shows what each node has, uses now and has given to
/// workspaces, and warns by the rule `adm create` and `adm resize` warn by.
#[test]
fn nodes_shows_each_nodes_headroom_and_warns_when_limits_exceed_it() {
    let root = fixture();
    let node = |name: &str, ready: &str| {
        json!({"metadata":{"name":name},"spec":{},"status":{
            "conditions":[{"type":"Ready","status":ready}],
            "capacity":{"cpu":"6","memory":"12Gi"},
            "allocatable":{"cpu":"5500m","memory":"11Gi"}}})
    };
    fs::write(
        root.path().join("nodes.json"),
        json!({"items":[node("node-a", "True"), node("node-b", "True"), node("node-c", "False")]})
            .to_string(),
    )
    .unwrap();
    let container = |requests: [&str; 2], limits: [&str; 2]| {
        json!({"resources":{
            "requests":{"cpu":requests[0],"memory":requests[1]},
            "limits":{"cpu":limits[0],"memory":limits[1]}}})
    };
    let pod = |node: &str, phase: &str, labels: Value, containers: Vec<Value>| {
        json!({"metadata":{"labels":labels},"spec":{"nodeName":node,"containers":containers},
            "status":{"phase":phase}})
    };
    let agent = || container(["500m", "1Gi"], ["2", "4Gi"]);
    let docker = || container(["50m", "128Mi"], ["2", "4Gi"]);
    let repos = || container(["10m", "64Mi"], ["2", "512Mi"]);
    fs::write(
        root.path().join("node-pods.json"),
        json!({"items":[
            // Two coding workspaces on node-a, one with its Docker engine.
            pod("node-a", "Running", json!({"adm.dev/workspace-id":"one"}), vec![agent(), repos()]),
            pod("node-a", "Running", json!({"adm.dev/docker-engine-of":"one"}), vec![docker()]),
            pod("node-a", "Running", json!({"adm.dev/workspace-id":"two"}), vec![agent()]),
            // A Pod that ended holds nothing.
            pod("node-a", "Failed", json!({"adm.dev/workspace-id":"two"}), vec![agent()]),
            // A bot on node-b.
            pod("node-b", "Running", json!({"adm.dev/workspace-id":"three"}),
                vec![container(["100m", "128Mi"], ["500m", "1Gi"])]),
        ]})
        .to_string(),
    )
    .unwrap();
    // metrics-server knows node-a only.
    fs::write(
        root.path().join("node-metrics.json"),
        json!({"items":[{"metadata":{"name":"node-a"},
            "usage":{"cpu":"1250000000n","memory":"5767168Ki"}}]})
        .to_string(),
    )
    .unwrap();
    fs::remove_file(root.path().join("kubectl-all-calls")).ok();

    let text = assert_ok_text(adm(root.path(), &["nodes"]));
    let rows: Vec<Vec<&str>> = text
        .lines()
        .take(7)
        .map(|line| {
            line.split("  ")
                .map(str::trim)
                .filter(|cell| !cell.is_empty())
                .collect()
        })
        .collect();
    let none = "metrics unavailable";
    assert_eq!(
        rows,
        [
            vec![
                "NODE",
                "WORKSPACES",
                "CAPACITY",
                "ALLOCATABLE",
                "USED",
                "REQUESTED",
                "LIMITS"
            ],
            vec![
                "node-a", "2", "memory", "12Gi", "11Gi", "5.5Gi", "2.2Gi", "12.5Gi"
            ],
            vec!["cpu", "6", "5.5", "1.3", "1.1", "8"],
            vec![
                "node-b", "1", "memory", "12Gi", "11Gi", none, "128Mi", "1Gi"
            ],
            vec!["cpu", "6", "5.5", none, "100m", "500m"],
            vec![
                "node-c (not ready)",
                "0",
                "memory",
                "12Gi",
                "11Gi",
                none,
                "0Mi",
                "0Mi"
            ],
            vec!["cpu", "6", "5.5", none, "0m", "0m"],
        ],
        "{text}"
    );
    assert!(
        text.contains("Warning: node-a is overcommitted: its memory limits add up to 12.5Gi, and it has 11Gi allocatable.")
            && text.contains("Warning: node-a is overcommitted: its cpu limits add up to 8, and it has 5.5 allocatable."),
        "{text}"
    );
    assert_eq!(text.matches("Warning:").count(), 2, "{text}");

    let report = assert_ok(adm(root.path(), &["nodes", "--json"]));
    let gib = (1u64 << 30) as f64;
    let a = &report["nodes"][0];
    assert_eq!(a["workspaces"], 2);
    assert_eq!(a["memory"]["used"], json!(5.5 * gib));
    assert_eq!(a["memory"]["limits"], json!(12.5 * gib));
    assert_eq!(a["memory"]["overcommitted"], true);
    assert_eq!(a["cpu"]["limits"], json!(8.0));
    let b = &report["nodes"][1];
    assert_eq!(b["memory"]["used"], Value::Null);
    assert_eq!(b["memory"]["overcommitted"], false);
    assert_eq!(report["nodes"][2]["problem"], "not ready");
    assert_eq!(report["metricsError"], Value::Null);
    assert_eq!(report["warnings"].as_array().unwrap().len(), 2);

    // Without metrics-server the rest still shows, with why.
    fs::remove_file(root.path().join("node-metrics.json")).unwrap();
    let text = assert_ok_text(adm(root.path(), &["nodes"]));
    assert_eq!(text.matches(none).count(), 6, "{text}");
    assert!(
        text.contains("Current use is unavailable: ") && text.contains("have a resource type"),
        "{text}"
    );

    // It only reads. The lifecycle fixture's own Lease renewals don't count.
    let lifecycle = root.lifecycle.id();
    let calls = fs::read_to_string(root.path().join("kubectl-all-calls")).unwrap();
    let own: Vec<Value> = calls
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|entry| entry["caller"] != lifecycle)
        .collect();
    assert!(!own.is_empty(), "{calls}");
    assert!(own.iter().all(|entry| entry["args"][0] == "get"), "{own:?}");
}

fn human_bytes(bytes: u64) -> String {
    match bytes {
        b if b >= 1 << 30 => format!("{:.1}Gi", b as f64 / (1u64 << 30) as f64),
        b if b >= 1 << 20 => format!("{:.1}Mi", b as f64 / (1u64 << 20) as f64),
        b if b >= 1 << 10 => format!("{:.1}Ki", b as f64 / (1u64 << 10) as f64),
        b => format!("{b} B"),
    }
}

/// TASK-171: `adm images list` shows the image cache and every image a
/// workspace's Docker holds, with its size and the workspaces and nodes
/// holding it; `adm images prune` empties the cache, or with `--workspaces`
/// removes images no container uses, and says how much it freed.
#[test]
fn images_lists_cached_and_unpacked_images_and_prune_frees_them() {
    let root = fixture();
    let gib = 1u64 << 30;
    let mib = 1u64 << 20;
    let a = assert_ok(adm(
        root.path(),
        &["create", "--json", "alpha", "--no-repositories"],
    ));
    let b = assert_ok(adm(
        root.path(),
        &["create", "--json", "beta", "--no-repositories"],
    ));
    assert_ok(adm(
        root.path(),
        &["create", "--json", "bot", "--role", "bot"],
    ));
    let image = |id: &str, size: u64, tags: &[&str], in_use: bool| json!({"Id":id,"Size":size,"RepoTags":tags,"inUse":in_use});
    fs::write(
        root.path().join(format!(
            "docker-images-{}.json",
            a["namespace"].as_str().unwrap()
        )),
        json!([
            image("sha256:pg", 600 * mib, &["postgres:17"], true),
            image("sha256:bb", 4 * mib, &["busybox:1.36"], false),
            image("sha256:gh", 50 * mib, &["ghcr.io/owner/tool:1"], false),
        ])
        .to_string(),
    )
    .unwrap();
    fs::write(
        root.path().join(format!(
            "docker-images-{}.json",
            b["namespace"].as_str().unwrap()
        )),
        json!([image("sha256:pg", 600 * mib, &["postgres:17"], false)]).to_string(),
    )
    .unwrap();
    fs::write(
        root.path().join("cache-catalog.json"),
        json!({"repositories":["library/busybox","library/postgres"]}).to_string(),
    )
    .unwrap();
    fs::write(
        root.path().join("longhorn-volumes.json"),
        json!({"items":[{"metadata":{"name":"v-cache"},"status":{"kubernetesStatus":{"namespace":"adm-system","pvcName":"adm-image-cache-6d5f9-x7k2q-cache"},"actualSize":2 * gib}}]}).to_string(),
    )
    .unwrap();
    fs::write(
        root.path().join("longhorn-replicas.json"),
        json!({"items":[{"spec":{"volumeName":"v-cache","nodeID":"node-c"}}]}).to_string(),
    )
    .unwrap();

    let listed = assert_ok(adm(root.path(), &["images", "list", "--json"]));
    assert_eq!(listed["cache"]["bytes"], 2 * gib);
    assert_eq!(listed["cache"]["nodes"], json!(["node-c"]));
    assert_eq!(
        listed["cache"]["repositories"],
        json!(["library/busybox", "library/postgres"])
    );
    let images = listed["images"].as_array().unwrap();
    assert_eq!(images[0]["image"], "postgres:17");
    assert_eq!(images[0]["bytes"], 600 * mib);
    assert_eq!(images[0]["cached"], true);
    assert_eq!(
        images[0]["workspaces"],
        json!([{"name":"alpha","node":"node-a"},{"name":"beta","node":"node-a"}])
    );
    let tool = images
        .iter()
        .find(|i| i["image"] == "ghcr.io/owner/tool:1")
        .unwrap();
    assert_eq!(
        tool["cached"], false,
        "only Docker Hub images go through the cache"
    );
    let text = assert_ok_text(adm(root.path(), &["images", "list"]));
    for expected in [
        "Image cache: 2.0Gi on node-c, 2 repositories (adm images prune empties it)",
        "postgres:17  600.0Mi  cached  alpha (node-a), beta (node-a)",
        "busybox:1.36  4.0Mi  cached  alpha (node-a)",
        "ghcr.io/owner/tool:1  50.0Mi  -  alpha (node-a)",
    ] {
        assert!(text.contains(expected), "missing {expected:?} in:\n{text}");
    }

    let pruned = assert_ok(adm(
        root.path(),
        &["images", "prune", "--workspaces", "--json"],
    ));
    assert_eq!(pruned["freedBytes"], 54 * mib + 600 * mib);
    let listed = assert_ok(adm(root.path(), &["images", "list", "--json"]));
    assert_eq!(listed["images"].as_array().unwrap().len(), 1, "{listed}");
    assert_eq!(
        listed["cache"]["bytes"],
        2 * gib,
        "--workspaces leaves the cache"
    );

    let text = assert_ok_text(adm(root.path(), &["images", "prune"]));
    assert!(
        text.contains("Emptied the image cache: freed 2.0Gi"),
        "{text}"
    );
    let listed = assert_ok(adm(root.path(), &["images", "list", "--json"]));
    assert_eq!(listed["cache"]["repositories"], json!([]));
}

/// ADM-295: workspaces share the lifecycle's repository bases only on
/// Longhorn, and only when the claim itself is Longhorn's and shared.
#[test]
fn without_longhorn_or_a_shared_claim_a_workspace_keeps_its_own_repositories() {
    let root = fixture();
    let root = root.path();
    let mounts_bases = |name: &str| {
        assert_ok(adm(root, &["create", "--json", name]));
        let applied: Value =
            serde_json::from_slice(&fs::read(root.join("last-manifest.json")).unwrap()).unwrap();
        let items = applied["items"].as_array().unwrap();
        let pod = &items
            .iter()
            .find(|item| item["kind"] == "Deployment" && item["metadata"]["name"] == "workspace")
            .unwrap()["spec"]["template"]["spec"];
        assert!(
            pod["containers"]
                .as_array()
                .unwrap()
                .iter()
                .any(|container| container["name"] == "repositories"),
            "{name} has /repos either way"
        );
        let volume = items.iter().any(|item| item["kind"] == "PersistentVolume");
        assert_eq!(volume, pod.to_string().contains("repository-bases"));
        volume
    };
    let local = r#"{"provisioner":"rancher.io/local-path"}"#;
    let longhorn = r#"{"provisioner":"driver.longhorn.io"}"#;
    let refused = "Error from server (Forbidden): adm-scratch is forbidden";
    for (name, class, mode, driver, shares) in [
        (
            "shared",
            longhorn,
            "ReadWriteMany",
            "driver.longhorn.io",
            true,
        ),
        (
            "doubt",
            refused,
            "ReadWriteMany",
            "driver.longhorn.io",
            true,
        ),
        ("local", local, "ReadWriteOnce", "driver.longhorn.io", false),
        // Longhorn was added later: the claim is still on the old storage.
        (
            "later",
            longhorn,
            "ReadWriteOnce",
            "driver.longhorn.io",
            false,
        ),
        ("nfs", longhorn, "ReadWriteMany", "nfs.csi.k8s.io", false),
    ] {
        fs::write(root.join("scratch-class"), class).unwrap();
        fs::write(root.join("bases-access-modes"), mode).unwrap();
        fs::write(root.join("bases-driver"), driver).unwrap();
        assert_eq!(mounts_bases(name), shares, "{name}");
    }
}

/// ADM-295: each disk report says that it needs Longhorn, instead of failing
/// or showing zero.
#[test]
fn without_longhorn_the_disk_reports_say_that_they_need_it() {
    let root = fixture();
    let root = root.path();
    fs::write(
        root.join("scratch-class"),
        r#"{"provisioner":"rancher.io/local-path"}"#,
    )
    .unwrap();
    assert_ok(adm(
        root,
        &["create", "--json", "demo", "--no-repositories"],
    ));
    fs::write(
        root.join("cache-catalog.json"),
        r#"{"repositories":["library/busybox"]}"#,
    )
    .unwrap();
    fs::remove_file(root.join("kubectl-all-calls")).unwrap();

    let storage = adm(root, &["storage"]);
    let stderr = String::from_utf8_lossy(&storage.stderr);
    assert!(!storage.status.success(), "{stderr}");
    assert!(
        stderr.contains("adm storage needs Longhorn, and this installation runs without it"),
        "{stderr}"
    );

    let status = assert_ok_text(adm(root, &["status", "demo"]));
    assert!(
        status.contains("Disk: not available without Longhorn"),
        "{status}"
    );
    let status = assert_ok(adm(root, &["status", "demo", "--json"]));
    assert_eq!(status["disk"], json!({"diskUnavailable":"needs Longhorn"}));

    let doctor = assert_ok_text(adm(root, &["doctor"]));
    assert!(
        doctor.contains(
            "Disk:\n  not available: disk reports need Longhorn (deploy/storage.md)\nCaches:"
        ),
        "{doctor}"
    );

    let images = assert_ok_text(adm(root, &["images", "list"]));
    assert!(
        images.contains("Image cache: size unknown without Longhorn, 1 repositories"),
        "{images}"
    );
    let images = assert_ok(adm(root, &["images", "list", "--json"]));
    assert_eq!(images["cache"]["diskUnavailable"], "needs Longhorn");
    assert!(images["cache"]["bytes"].is_null(), "{images}");
    let pruned = assert_ok_text(adm(root, &["images", "prune"]));
    assert_eq!(
        pruned.trim(),
        "Emptied the image cache. It refills as workspaces pull."
    );

    let calls = fs::read_to_string(root.join("kubectl-all-calls")).unwrap();
    // `adm list` and doctor read volumes and nodes beside the question, to be
    // no slower with Longhorn. The rest waits for the answer.
    for kind in ["replicas", "settings", "recurringjobs"] {
        assert!(!calls.contains(&format!("{kind}.longhorn.io")), "{kind}");
    }
}

#[test]
fn repos_clone_of_a_repository_the_github_login_cannot_reach_registers_nothing() {
    let root = fixture();
    let output = adm(root.path(), &["repos", "clone", "owner/unreachable"]);
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("owner/unreachable is not reachable with the GitHub login"),
        "{stderr}"
    );
    assert_eq!(registered_repositories(root.path()), Vec::<String>::new());
    // The same refusal applies when `adm create --repo` would register it.
    let created = adm(
        root.path(),
        &["create", "cannot-reach", "--repo", "owner/unreachable"],
    );
    assert!(!created.status.success());
    assert!(
        assert_ok(adm(root.path(), &["list", "--json"]))
            .as_array()
            .unwrap()
            .is_empty(),
        "nothing is provisioned for a repository that cannot be reached"
    );
}

#[test]
fn repos_remove_refuses_while_a_workspace_uses_the_repository_and_names_it() {
    let root = repository_branch_fixture();
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/project"]));
    let workspace = assert_ok(adm(
        root.path(),
        &["create", "--json", "api-fix", "--repo", "owner/project"],
    ));
    let refused = adm(root.path(), &["repos", "remove", "owner/project"]);
    assert!(!refused.status.success());
    let stderr = String::from_utf8_lossy(&refused.stderr);
    let expected = format!(
        "owner/project is used by workspaces api-fix ({}); destroy them or remove the repo from them first",
        workspace["id"].as_str().unwrap()
    );
    assert!(stderr.contains(&expected), "{stderr}");
    assert_eq!(registered_repositories(root.path()), ["owner/project"]);
    let listed = assert_ok_text(adm(root.path(), &["repos", "list"]));
    assert!(listed.contains("api-fix"), "{listed}");
    assert_ok(adm(
        root.path(),
        &["destroy", "--json", "api-fix", "--wait"],
    ));
    assert_ok_text(adm(root.path(), &["repos", "remove", "owner/project"]));
    assert_eq!(registered_repositories(root.path()), Vec::<String>::new());
}

#[test]
fn create_with_repo_registers_a_repository_that_is_not_registered_yet() {
    let root = repository_branch_fixture();
    assert_ok(adm(
        root.path(),
        &["create", "--json", "new-repo", "--repo", "owner/project"],
    ));
    assert_eq!(registered_repositories(root.path()), ["owner/project"]);
}

#[test]
fn create_defaults_to_the_repository_sidecar_and_the_registry_is_the_repos_view() {
    let root = fixture();
    fake_github_repository(root.path(), "owner/project", &["trunk"]);
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/project"]));
    let manifest = assert_ok(adm(root.path(), &["manifest", "defaults"]));
    let items = manifest["items"].as_array().unwrap();
    let pod = &items
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    let sidecar = pod["containers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|container| container["name"] == "repositories")
        .expect("coding workspaces get the repositories sidecar by default");
    let command = sidecar["command"].as_array().unwrap();
    assert!(
        !command.iter().any(|part| part == "--catalog"),
        "the sidecar reads the cluster registry, not a per-workspace file"
    );
    assert!(
        !items
            .iter()
            .any(|item| item["metadata"]["name"] == "repositories"),
        "no per-workspace catalog ConfigMap"
    );
    assert_eq!(init_mode(pod), "repositories");

    let created = assert_ok(adm(root.path(), &["create", "--json", "with-view"]));
    assert_eq!(created["repositories"], true);
    let plain = assert_ok(adm(
        root.path(),
        &["create", "--json", "plain-repos", "--no-repositories"],
    ));
    assert_eq!(plain["repositories"], false);
    let no_sidecar = assert_ok(adm(
        root.path(),
        &["manifest", "plain", "--no-repositories"],
    ));
    let pod = &no_sidecar["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap()["spec"]["template"]["spec"];
    assert_eq!(pod["containers"].as_array().unwrap().len(), 1);
    let bot = assert_ok(adm(root.path(), &["manifest", "bot", "--role", "bot"]));
    assert!(
        !bot["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["metadata"]["name"] == "repositories"),
        "bots get no repository catalog"
    );
}

#[test]
fn catalog_flag_is_removed() {
    let root = fixture();
    for command in ["create", "manifest"] {
        let output = adm(
            root.path(),
            &[command, "old-flag", "--catalog", "catalog.json"],
        );
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("unexpected argument '--catalog'"),
            "{stderr}"
        );
    }
}

fn assert_ok_text(output: Output) -> String {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn repositories_from_workspaces_created_with_the_old_catalog_flag_join_the_registry() {
    let root = fixture();
    let legacy = assert_ok(adm(
        root.path(),
        &["create", "--json", "legacy", "--no-repositories"],
    ));
    // A workspace stored before the registry carries its own catalog in its
    // spec; only GitHub entries with an explicit branch can be registered.
    let catalog = r#"{"repositories":[
        {"owner":"example","name":"api","remote":"https://github.com/example/api.git","ref":"refs/heads/trunk"},
        {"owner":"example","name":"docs","remote":"https://github.com/example/docs","ref":"refs/heads/main"},
        {"owner":"local","name":"fixture","remote":"file:///srv/fixture","ref":"refs/heads/main"}]}"#;
    let database =
        rusqlite::Connection::open(root.path().join("lifecycle-state/workspaces.sqlite")).unwrap();
    database
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.catalog',json(?1)) WHERE id=?2",
            rusqlite::params![catalog, legacy["id"].as_str().unwrap()],
        )
        .unwrap();
    database
        .execute("DELETE FROM registry_migrations", [])
        .unwrap();
    assert_eq!(
        registered_repositories(root.path()),
        ["example/api", "example/docs"]
    );
    let listed = assert_ok(adm(root.path(), &["repos", "list", "--json"]));
    assert_eq!(listed["repositories"][0]["branch"], "trunk");
}

#[test]
fn create_with_new_repo_makes_an_empty_private_repository_and_opens_the_workspace_in_it() {
    let root = fixture();
    let upstreams = root.path().join("upstreams");
    fs::create_dir_all(&upstreams).unwrap();
    // The workspace Pod's checkout clones from the fake github.com too.
    fs::write(
        root.path().join("git-rewrite"),
        format!("url.file://{}/.insteadOf", upstreams.display()),
    )
    .unwrap();
    let created = assert_ok(adm(
        root.path(),
        &["create", "--json", "fresh-app", "--new-repo", "owner/fresh"],
    ));
    // GitHub has the repository with one empty commit on main.
    let bare = upstreams.join("owner/fresh.git");
    let git_dir = bare.to_str().unwrap();
    assert_eq!(
        repository_git(
            root.path(),
            &[
                "--git-dir",
                git_dir,
                "rev-list",
                "--count",
                "refs/heads/main"
            ]
        ),
        "1"
    );
    assert_eq!(
        repository_git(
            root.path(),
            &["--git-dir", git_dir, "ls-tree", "-r", "refs/heads/main"]
        ),
        ""
    );
    assert_eq!(registered_repositories(root.path()), ["owner/fresh"]);
    assert_eq!(created["repository"], "owner/fresh");
    assert_eq!(created["cwd"], "/repos/owner/fresh");
    // The checkout holds only .git, so `npx create-next-app .` accepts it.
    let checkout = root
        .path()
        .join("pv")
        .join(created["namespace"].as_str().unwrap())
        .join("repos/owner/fresh");
    let entries: Vec<_> = fs::read_dir(&checkout)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(entries, [".git"]);
    assert_eq!(
        repository_git(&checkout, &["rev-parse", "--abbrev-ref", "HEAD"]),
        "main"
    );

    // Retrying with the repository already registered carries on.
    assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "fresh-app-retry",
            "--new-repo",
            "owner/fresh",
        ],
    ));
    // A repository that exists on GitHub but is not registered points at --repo.
    fake_github_repository(root.path(), "owner/existing", &["trunk"]);
    let existing = adm(
        root.path(),
        &["create", "not-new", "--new-repo", "owner/existing"],
    );
    assert!(!existing.status.success());
    let stderr = String::from_utf8_lossy(&existing.stderr);
    assert!(
        stderr.contains("owner/existing already exists on GitHub; use --repo owner/existing"),
        "{stderr}"
    );
    assert!(
        !registered_repositories(root.path()).contains(&"owner/existing".to_owned()),
        "nothing is registered when the create is refused"
    );
    let conflicting = adm(
        root.path(),
        &[
            "create",
            "both",
            "--new-repo",
            "owner/a",
            "--repo",
            "owner/a",
        ],
    );
    assert!(!conflicting.status.success());
    assert!(String::from_utf8_lossy(&conflicting.stderr).contains("cannot be used with"));
}

/// Stands in for the Pod's `adm-claude` (image/adm-claude): records each call.
fn install_fake_adm_claude(root: &Path) {
    let script = root.join("herdr-bin/adm-claude");
    fs::write(
        &script,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$(dirname \"$0\")/../claude-calls\"\n",
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
}

fn claude_calls(root: &Path) -> Vec<String> {
    let calls = fs::read_to_string(root.join("claude-calls")).unwrap_or_default();
    let calls = calls.lines().map(str::to_owned).collect();
    let _ = fs::remove_file(root.join("claude-calls"));
    calls
}

fn exec_command(root: &Path) -> Vec<String> {
    serde_json::from_slice(&fs::read(root.join("exec-args.json")).unwrap()).unwrap()
}

// TASK-255: `adm create` makes agents, `adm NAME` opens one in its own
// harness: the Pi terminal for Pi, `adm-claude attach` for Claude Code. It
// never creates, and `adm attach NAME` does the same.
#[test]
fn adm_name_opens_an_agent_in_its_own_harness_and_never_creates() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    install_fake_adm_claude(root.path());
    assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "plain",
            "--no-repositories",
            "--no-attach",
        ],
    ));
    let manifest: Value =
        serde_json::from_slice(&fs::read(root.path().join("last-manifest.json")).unwrap()).unwrap();
    let deployment = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "Deployment")
        .unwrap();
    // The size is the namespace's LimitRange (TASK-310), not the template's.
    assert!(
        deployment["spec"]["template"]["spec"]["containers"][0]["resources"].is_null(),
        "{deployment}"
    );
    let size = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "LimitRange")
        .unwrap();
    assert_eq!(
        size["spec"]["limits"][0]["default"]["memory"], "4Gi",
        "coding workspaces default to 4Gi: Claude, the runner and a JS install OOMed at 2Gi"
    );
    let work = manifest["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["kind"] == "PersistentVolumeClaim" && item["metadata"]["name"] == "work")
        .unwrap();
    assert_eq!(
        work["spec"]["resources"]["requests"]["storage"], "8Gi",
        "the work volume holds only important files; 8Gi is a tripwire, thin so blank costs nothing (TASK-87)"
    );
    let claude = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "clauded",
            "--no-repositories",
            "--harness",
            "claude",
            "--prompt",
            "fix the build",
            "--no-attach",
        ],
    ));
    assert_eq!(claude["harness"], "claude", "{claude}");
    assert_eq!(
        claude_calls(root.path()),
        ["start --task"],
        "the lifecycle started Claude on its task"
    );
    fs::remove_file(root.path().join("last-manifest.json")).unwrap();

    // A Pi agent: the Pi terminal, never Claude.
    let (status, stderr) = interactive_cli(root.path(), &project, &["plain"]);
    assert!(status.success(), "{stderr}");
    let attached = fs::read_to_string(root.path().join("attach-invocations.jsonl")).unwrap();
    assert_eq!(attached.lines().count(), 1, "{attached}");
    assert!(claude_calls(root.path()).is_empty());

    // A Claude Code agent: Claude's tmux session, never the Pi terminal.
    for command in [&["clauded"][..], &["attach", "clauded"][..]] {
        let (status, stderr) = interactive_cli(root.path(), &project, command);
        assert!(status.success(), "{command:?}: {stderr}");
        assert_eq!(claude_calls(root.path()), ["attach"], "{command:?}");
        let exec = exec_command(root.path());
        assert!(exec.contains(&"-it".to_owned()), "{exec:?}");
        assert_eq!(exec[exec.len() - 2..], ["adm-claude", "attach"]);
        // ADM-2: how to leave without quitting Claude.
        assert!(
            stderr.contains("Ctrl-b d detaches and leaves it running; Ctrl-C goes to Claude Code"),
            "{command:?}: {stderr}"
        );
        let attached = fs::read_to_string(root.path().join("attach-invocations.jsonl")).unwrap();
        assert_eq!(attached.lines().count(), 1, "{command:?}: {attached}");
    }
    for help in [&["--help"][..], &["attach", "--help"]] {
        let text = String::from_utf8(adm(root.path(), help).stdout).unwrap();
        assert!(
            text.contains("Ctrl-b d") && text.contains("Ctrl-C goes to"),
            "{help:?}: {text}"
        );
    }
    // Pi's chat options mean nothing to Claude.
    let (status, stderr) = interactive_cli(root.path(), &project, &["attach", "clauded", "--new"]);
    assert!(!status.success());
    assert!(stderr.contains("--new is for a Pi agent"), "{stderr}");
    assert!(claude_calls(root.path()).is_empty());

    // An unknown name is never created.
    let missing = adm(root.path(), &["nosuch"]);
    assert!(!missing.status.success(), "{missing:?}");
    assert!(
        String::from_utf8_lossy(&missing.stderr)
            .contains("no agent nosuch; create it with adm create nosuch"),
        "{missing:?}"
    );
    assert!(!root.path().join("last-manifest.json").exists());
    // `adm NAME` takes no create or attach options.
    let options = adm(root.path(), &["plain", "--cpu", "3"]);
    assert!(!options.status.success(), "{options:?}");
    assert!(
        String::from_utf8_lossy(&options.stderr).contains("adm NAME takes no options"),
        "{options:?}"
    );

    // A workspace can't be named after an adm command, so `adm NAME` is never
    // ambiguous.
    for name in ["list", "claude", "settings"] {
        let refused = adm(
            root.path(),
            &["create", name, "--no-repositories", "--no-attach"],
        );
        assert!(!refused.status.success(), "{name}: {refused:?}");
        assert!(
            String::from_utf8_lossy(&refused.stderr).contains(&format!(
                "{name} is an adm command, so adm {name} could not open it"
            )),
            "{name}: {refused:?}"
        );
    }
    assert!(!root.path().join("last-manifest.json").exists());
}

// ADM-406: `adm NAME`, `adm attach NAME` and `adm create --harness agy` at a
// terminal open agy's own screen: the runner opens it, then the terminal attaches
// to it in the Pod, and keeps saying that it is there. Never ADM's Pi terminal.
#[test]
fn adm_name_opens_agys_own_screen_and_says_what_is_in_the_way() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    // The workspace's runner is the stub.
    let runner_url = fs::read_to_string(root.path().join("runner-url")).unwrap();
    fs::write(
        root.path().join("port-forward-target"),
        runner_url.rsplit_once(':').unwrap().1.trim_end_matches('/'),
    )
    .unwrap();
    // The Pod's image/adm-agy-screen: an attach lasts until a beat came.
    let helper = root.path().join("herdr-bin/adm-agy-screen");
    fs::write(
        &helper,
        r#"#!/bin/sh
root=$(dirname "$0")/..
printf '%s\n' "$*" >> "$root/screen-calls"
if [ "$1" = attach ] && [ ! -f "$root/leave-at-once" ]; then
  while ! grep -q "^beat $2" "$root/screen-calls"; do sleep 0.05; done
fi
"#,
    )
    .unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
    let calls = |file: &str| {
        let text = fs::read_to_string(root.path().join(file)).unwrap_or_default();
        let _ = fs::remove_file(root.path().join(file));
        text.lines().map(str::to_owned).collect::<Vec<_>>()
    };
    let runner_says = |status: &str, body: Value| {
        fs::write(
            root.path().join("screen-answer.json"),
            json!({"status": status, "body": body}).to_string(),
        )
        .unwrap();
    };

    for command in [
        &["create", "agy-dev", "--no-repositories", "--harness", "agy"][..],
        &["agy-dev"],
        &["attach", "agy-dev"],
    ] {
        let (status, stderr) = interactive_cli(root.path(), &project, command);
        assert!(status.success(), "{command:?}: {stderr}");
        let id = listed_workspace(root.path(), "agy-dev")["id"].clone();
        assert_eq!(
            calls("screen-requests"),
            [format!(
                "POST /v1/workspaces/{}/screen",
                id.as_str().unwrap()
            )],
            "{command:?}"
        );
        let screen = calls("screen-calls");
        let token = screen[0].strip_prefix("attach ").unwrap().to_owned();
        assert!(token.len() > 20, "{screen:?}");
        assert_eq!(screen[1], format!("beat {token}"), "{screen:?}");
        assert!(stderr.contains("Ctrl-b d leaves"), "{command:?}: {stderr}");
    }

    // A working agent: `adm NAME` fails and says so; a create has done its part.
    let busy = "agy is working on a turn, so its screen can't open yet";
    runner_says(
        "409 Conflict",
        json!({"error": {"code": "AGENT_BUSY", "message": busy}}),
    );
    let (status, stderr) = interactive_cli(root.path(), &project, &["agy-dev"]);
    assert!(!status.success() && stderr.contains(busy), "{stderr}");
    // This fixture has no Pod that takes a `--prompt`; the stub plays the turn.
    let task = [
        "create",
        "agy-task",
        "--no-repositories",
        "--harness",
        "agy",
    ];
    let (status, stderr) = interactive_cli(root.path(), &project, &task);
    assert!(status.success(), "{stderr}");
    assert!(
        stderr.contains("agy-task is working on its task")
            && stderr.contains("adm agy-task opens agy's screen once it is done"),
        "{stderr}"
    );

    // A workspace whose runner is older than the screen.
    runner_says(
        "404 Not Found",
        json!({"error": {"code": "NOT_FOUND", "message": "Unknown endpoint"}}),
    );
    let (status, stderr) = interactive_cli(root.path(), &project, &["agy-dev"]);
    assert!(!status.success());
    assert!(
        stderr.contains("adm update-workspace agy-dev") && !stderr.contains("404"),
        "{stderr}"
    );
    assert!(calls("screen-calls").is_empty(), "nothing to attach to");

    // agy that fails at once takes its last words from the terminal.
    runner_says("200 OK", json!({"opened": true}));
    fs::write(root.path().join("leave-at-once"), "").unwrap();
    fs::write(
        root.path().join("workspace-answer.json"),
        json!({"status": "idle", "screenError": "agy's screen ended with status 3:\nno such model"})
            .to_string(),
    )
    .unwrap();
    let (status, stderr) = interactive_cli(root.path(), &project, &["agy-dev"]);
    assert!(!status.success());
    assert!(stderr.contains("status 3:\nno such model"), "{stderr}");

    for flag in ["--new", "--diagnostics"] {
        let (status, stderr) = interactive_cli(root.path(), &project, &["attach", "agy-dev", flag]);
        assert!(!status.success(), "{flag} must be refused");
        assert!(
            stderr.contains(&format!("{flag} is for a Pi agent")) && stderr.contains("agy"),
            "{flag}: {stderr}"
        );
    }
    let piped = adm(root.path(), &["agy-dev"]);
    assert!(!piped.status.success());
    assert!(
        String::from_utf8_lossy(&piped.stderr).contains("opens only in a terminal"),
        "{piped:?}"
    );
    assert!(
        !root.path().join("attach-invocations.jsonl").exists(),
        "never ADM's own terminal"
    );
}

/// Replaces a file whole, so the fake kubectl never reads half of it.
fn replace_file(path: &Path, content: &[u8]) {
    let scratch = path.with_extension("tmp");
    fs::write(&scratch, content).unwrap();
    fs::rename(&scratch, path).unwrap();
}

/// Runs `adm ARGUMENTS` in a PTY like `interactive_cli`, answering its
/// questions through `tests/support/pty-dialogue.py`; returns the screen.
fn dialogue_cli(
    root: &Path,
    project: &Path,
    dialogue: Value,
    arguments: &[&str],
) -> (std::process::ExitStatus, String) {
    let mut command = Command::new("python3");
    without_host_adm_environment(&mut command)
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/support/pty-dialogue.py"
        ))
        .arg(dialogue.to_string())
        .arg("--")
        .arg(env!("CARGO_BIN_EXE_adm"))
        .env("XDG_CONFIG_HOME", root.join("config"))
        .env("ADM_ATTACH_TEST_ROOT", root)
        .env(
            "PATH",
            format!(
                "{}:{}:{}",
                root.join("node-bin").display(),
                root.join("herdr-bin").display(),
                std::env::var("PATH").unwrap_or_default()
            ),
        )
        .arg("--project-dir")
        .arg(project)
        .arg("--state-dir")
        .arg(root.join("state"))
        .arg("--kubectl")
        .arg(root.join("kubectl"))
        .args(["--runner-url"])
        .arg(fs::read_to_string(root.join("runner-url")).unwrap());
    configure_lifecycle(&mut command, root);
    let output = command.args(arguments).output().unwrap();
    (
        output.status,
        String::from_utf8_lossy(&output.stdout).into_owned(),
    )
}

fn listed_workspace(root: &Path, name: &str) -> Value {
    assert_ok(adm(root, &["list", "--json"]))
        .as_array()
        .unwrap()
        .iter()
        .find(|workspace| workspace["name"] == name)
        .unwrap_or_else(|| panic!("no workspace {name}"))
        .clone()
}

// TASK-255 part 3: in a terminal, `adm create` asks for what its flags left
// out (name, repository, harness, model, image), each with its default. The
// image question offers the release image, then the 5 images used most
// recently for that role (live or deleted workspaces), newest first.
#[test]
fn interactive_create_asks_only_for_what_flags_left_out_and_offers_recent_images() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    install_fake_adm_claude(root.path());
    fake_github_repository(root.path(), "owner/project", &["trunk"]);
    assert_ok_text(adm(root.path(), &["repos", "clone", "owner/project"]));
    // Earlier workspaces, oldest first. tool:a is used twice, x:1's workspace
    // is deleted, and old:1 is the sixth most recent, so it drops off.
    for (name, role, image) in [
        ("a1", "coding", "ghcr.io/me/tool:a"),
        ("old", "coding", "ghcr.io/me/old:1"),
        ("b", "coding", "ghcr.io/me/tool:b"),
        ("x1", "coding", "ghcr.io/me/x:1"),
        ("x2", "coding", "ghcr.io/me/x:2"),
        ("x3", "coding", "ghcr.io/me/x:3"),
        ("a2", "coding", "ghcr.io/me/tool:a"),
        ("helper", "bot", "ghcr.io/me/bot:1"),
    ] {
        let mut arguments = vec![
            "create",
            "--json",
            name,
            "--no-attach",
            "--role",
            role,
            "--image",
            image,
        ];
        if role == "coding" {
            arguments.push("--no-repositories");
        }
        assert_ok(adm(root.path(), &arguments));
    }
    assert_ok(adm(root.path(), &["destroy", "--json", "x1", "--wait"]));

    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([
            ["Name for the new agent?", "fresh\r"],
            ["Repository to check out?", "2\r"],
            ["Harness?", "\r"],
            ["Model?", "faux/faux-1\r"],
            ["Image?", "2\r"]
        ]),
        &["create"],
    );
    assert!(status.success(), "{screen}");
    assert!(
        screen.contains("1. none: every registered repository stays under /repos (default)"),
        "{screen}"
    );
    assert!(screen.contains("2. owner/project"), "{screen}");
    assert!(
        screen.contains("1. pi (default-harness, default)"),
        "{screen}"
    );
    assert!(screen.contains("2. claude"), "{screen}");
    let images: Vec<&str> = screen
        .lines()
        .skip_while(|line| !line.contains("(release image, default)"))
        .take_while(|line| !line.contains("Image?"))
        .collect();
    assert!(images[0].trim_start().starts_with("1. "), "{screen}");
    let recent: Vec<&str> = images[1..images.len() - 1]
        .iter()
        .map(|line| line.split_whitespace().nth(1).unwrap())
        .collect();
    assert_eq!(
        recent,
        [
            "ghcr.io/me/tool:a",
            "ghcr.io/me/x:3",
            "ghcr.io/me/x:2",
            "ghcr.io/me/x:1",
            "ghcr.io/me/tool:b"
        ],
        "{screen}"
    );
    assert!(images[1].contains("in use"), "{screen}");
    // x:1's only workspace was deleted (just now, in this test).
    assert!(images[4].contains("last created just now"), "{screen}");
    assert!(
        images.last().unwrap().contains("another: type an image"),
        "{screen}"
    );
    assert!(
        !screen.contains("old:1") && !screen.contains("bot:1"),
        "{screen}"
    );
    let fresh = listed_workspace(root.path(), "fresh");
    assert_eq!(fresh["repository"], "owner/project", "{fresh}");
    assert_eq!(fresh["image"], "ghcr.io/me/tool:a", "{fresh}");
    assert_eq!(
        fresh["requested_model"],
        json!({"provider":"faux","id":"faux-1"}),
        "{fresh}"
    );
    assert_eq!(fresh["harness"], "pi", "{fresh}");
    assert!(
        fs::read_to_string(root.path().join("attach-invocations.jsonl")).is_ok(),
        "then it attaches, as before"
    );

    // ADM-303: a repository that may name its own image is offered that first,
    // so taking the release image is a choice.
    assert_ok_text(adm(
        root.path(),
        &["repos", "dev-image", "owner/project", "ghcr.io/me/dev"],
    ));
    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([["Model?", "faux/faux-1\r"], ["Image?", "2\r"]]),
        &[
            "create",
            "released",
            "--harness",
            "pi",
            "--repo",
            "owner/project",
        ],
    );
    assert!(status.success(), "{screen}");
    assert!(
        screen.contains("1. ghcr.io/me/dev, the build the repository's .dev-image names (default)"),
        "{screen}"
    );
    let released = listed_workspace(root.path(), "released");
    assert!(
        screen.contains(&format!(
            "2. {} (release image)",
            released["image"].as_str().unwrap()
        )),
        "{released}: {screen}"
    );
    assert_ok_text(adm(
        root.path(),
        &["repos", "dev-image", "owner/project", "--clear"],
    ));

    // Flags answer their questions. A Claude agent is asked for a Claude
    // model, offered default-model-claude (TASK-255).
    assert_ok_text(adm(
        root.path(),
        &["settings", "set", "default-model-claude", "sonnet"],
    ));
    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([
            ["Repository to check out?", "1\r"],
            ["Model?", "\r"],
            ["Image?", "\r"]
        ]),
        &["create", "clauded", "--harness", "claude"],
    );
    assert!(status.success(), "{screen}");
    for question in ["Name for", "Harness?"] {
        assert!(!screen.contains(question), "{question}: {screen}");
    }
    assert!(
        screen.contains("Enter for sonnet, the default-model-claude"),
        "{screen}"
    );
    assert_eq!(claude_calls(root.path()), ["start", "attach"]);
    let clauded = listed_workspace(root.path(), "clauded");
    assert_eq!(clauded["harness"], "claude", "{clauded}");
    assert_eq!(clauded["repository"], Value::Null, "{clauded}");
    assert_eq!(
        clauded["requested_model"],
        json!({"provider":"claude","id":"sonnet"}),
        "{clauded}"
    );

    // Never asks without a terminal or with --no-attach.
    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([]),
        &["create", "quiet", "--no-attach"],
    );
    assert!(status.success(), "{screen}");
    assert!(!screen.contains('?'), "{screen}");
    let unnamed = adm(root.path(), &["create"]);
    assert!(
        String::from_utf8_lossy(&unnamed.stderr).contains("adm: creating workspace auto-"),
        "{unnamed:?}"
    );
    let created = assert_ok_text(unnamed);
    assert!(created.starts_with("Created auto-"), "{created}");

    // In a terminal, Enter takes the made-up name it offers (ADM-86).
    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([["Name for the new agent? (Enter for auto-", "\r"]]),
        &[
            "create",
            "--no-repositories",
            "--role",
            "coding",
            "--harness",
            "claude",
            "--model",
            "sonnet",
            "--image",
            "registry.example/adm-code:named",
        ],
    );
    assert!(status.success(), "{screen}");
    let offered = screen
        .split("(Enter for ")
        .nth(1)
        .and_then(|rest| rest.split(')').next())
        .unwrap();
    assert_eq!(listed_workspace(root.path(), offered)["name"], offered);
}

// TASK-255: `adm claude` and `adm create --claude` are gone; what's left
// prints the replacement and fails, without asking the cluster anything.
#[test]
fn adm_claude_and_create_claude_print_their_replacement() {
    let root = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        adm_command()
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .args(["--state-dir"])
            .arg(root.path().join("state"))
            .args(["--kubectl", "/missing/kubectl"])
            .args(args)
            .output()
            .unwrap()
    };
    for args in [
        &["claude", "w"][..],
        &["claude", "w", "--repo", "owner/repo", "--no-attach"][..],
    ] {
        let output = run(args);
        assert!(!output.status.success(), "{args:?}: {output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("adm claude was removed"), "{stderr}");
        assert!(stderr.contains("adm create w --harness claude"), "{stderr}");
        assert!(stderr.contains("adm w"), "{stderr}");
        assert!(!stderr.contains("kubectl"), "{stderr}");
    }
    let output = run(&["create", "w", "--claude", "--no-attach"]);
    assert!(!output.status.success(), "{output:?}");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("--claude was removed"), "{stderr}");
    assert!(stderr.contains("--harness claude"), "{stderr}");
    assert!(!stderr.contains("kubectl"), "{stderr}");
}

// TASK-240: whether Claude Code runs in a workspace is the runner's
// `claudeCode` (the in-Pod marker adm-claude writes), shown as HARNESS
// `claude+pi` beside `pi`, in the table, --json, status and inspect. ADM no
// longer makes such workspaces (TASK-255), but old ones still show up.
#[test]
fn list_status_and_inspect_show_which_workspaces_run_claude_code() {
    let root = fixture();
    let plain = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "plain-bot",
            "--role",
            "bot",
            "--no-attach",
        ],
    ));
    let claude = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "claude-bot",
            "--role",
            "bot",
            "--no-attach",
        ],
    ));
    let runner_reports = |workspace: &Value, status: Value| {
        fs::write(
            root.path().join(format!(
                "runtime-status-{}.json",
                workspace["id"].as_str().unwrap()
            )),
            status.to_string(),
        )
        .unwrap();
    };
    let pi_model = json!({"provider":"xai","id":"grok-4.7"});
    runner_reports(
        &plain,
        json!({"activity":{"status":"idle"},"selectedModel":pi_model}),
    );
    runner_reports(
        &claude,
        json!({"activity":{"status":"idle"},"selectedModel":pi_model,"claudeCode":true}),
    );

    let harness_of = |listed: &Value, name: &str| {
        listed
            .as_array()
            .unwrap()
            .iter()
            .find(|workspace| workspace["name"] == name)
            .unwrap()["harness"]
            .clone()
    };
    let listed = assert_ok(adm(root.path(), &["list", "--json"]));
    assert_eq!(harness_of(&listed, "plain-bot"), "pi", "{listed}");
    assert_eq!(harness_of(&listed, "claude-bot"), "claude+pi", "{listed}");

    let status = adm(root.path(), &["status", "claude-bot"]);
    let status = String::from_utf8_lossy(&status.stdout).into_owned();
    assert!(
        status.contains("Harness: claude+pi (Claude Code runs next to Pi"),
        "{status}"
    );
    assert!(
        status.contains("adm update refuses to run until it is gone"),
        "{status}"
    );
    let status = assert_ok(adm(root.path(), &["status", "claude-bot", "--json"]));
    assert_eq!(status["workspace"]["harness"], "claude+pi", "{status}");
    let plain_status = adm(root.path(), &["status", "plain-bot"]);
    assert!(
        !String::from_utf8_lossy(&plain_status.stdout).contains("Claude Code"),
        "{plain_status:?}"
    );
    let inspect = adm(root.path(), &["inspect", "claude-bot"]);
    let inspect = String::from_utf8_lossy(&inspect.stdout).into_owned();
    assert!(inspect.contains("  Harness: claude+pi\n"), "{inspect}");
    assert!(inspect.contains("  Pi model: "), "{inspect}");
}

// TASK-230: `adm create NAME --harness claude --mcp a` gives the Claude Code
// agent only connector a.
#[test]
fn a_claude_agent_gets_only_the_connectors_named_with_mcp() {
    let root = fixture();
    install_fake_adm_claude(root.path());
    let workspace = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "limited",
            "--no-repositories",
            "--harness",
            "claude",
            "--prompt",
            "hi",
            "--mcp",
            "a",
            "--no-attach",
        ],
    ));
    assert_eq!(workspace["connectors"], json!(["a"]), "{workspace}");
    assert_eq!(claude_calls(root.path()), ["start --task"]);
    // Another --mcp for the same name goes through admission and is refused.
    let changed = adm(
        root.path(),
        &[
            "create",
            "limited",
            "--no-repositories",
            "--harness",
            "claude",
            "--prompt",
            "hi",
            "--mcp",
            "b",
            "--no-attach",
        ],
    );
    assert!(!changed.status.success(), "{changed:?}");
    assert!(claude_calls(root.path()).is_empty());
}

/// TASK-255: Claude agents created before the lifecycle checked models can
/// carry a Pi model (Nick's grok-4.7). They are not migrated, so `adm status`
/// and `adm doctor` say so and how to fix it; a Claude model is not flagged.
#[test]
fn status_and_doctor_flag_a_claude_agent_that_carries_a_model_claude_cannot_run() {
    let root = fixture();
    install_fake_adm_claude(root.path());
    let create = |name: &str| {
        assert_ok(adm(
            root.path(),
            &[
                "create",
                "--json",
                name,
                "--no-repositories",
                "--harness",
                "claude",
                "--prompt",
                "hi",
                "--model",
                "sonnet",
                "--no-attach",
            ],
        ))
    };
    let stale = create("stale-model");
    create("good-model");
    let database =
        rusqlite::Connection::open(root.path().join("lifecycle-state/workspaces.sqlite")).unwrap();
    database
        .execute(
            "UPDATE workspaces SET spec=json_set(spec,'$.model',json(?1)) WHERE id=?2",
            rusqlite::params![
                r#"{"provider":"xai","id":"grok-4.7"}"#,
                stale["id"].as_str().unwrap()
            ],
        )
        .unwrap();
    let warning = "model xai/grok-4.7 can't run on harness claude";
    let advice = "adm destroy stale-model";

    let status = assert_ok_text(adm(root.path(), &["status", "stale-model"]));
    assert!(
        status.contains(warning) && status.contains(advice),
        "{status}"
    );
    let good = assert_ok_text(adm(root.path(), &["status", "good-model"]));
    assert!(!good.contains("can't run"), "{good}");

    let doctor = adm(root.path(), &["doctor"]);
    let report = String::from_utf8_lossy(&doctor.stdout);
    assert!(
        report.contains(&format!(
            "stale-model ({}): {warning}",
            stale["id"].as_str().unwrap()
        )) && report.contains(advice)
            && !report.contains("good-model ("),
        "{report}"
    );
}

/// TASK-91 scope 4: an unreachable lifecycle is explained from the kubeconfig,
/// not left as a bare port-forward or connection error.
#[test]
fn an_unreachable_lifecycle_is_explained_from_its_pod_and_node() {
    let root = tempfile::tempdir().unwrap();
    let kubectl = root.path().join("kubectl");
    fs::write(
        &kubectl,
        r#"#!/usr/bin/python3
import json,pathlib,sys
root=pathlib.Path(__file__).parent
args=sys.argv[1:]
crash=(root/'crashloop').exists()
if args[:2]==['get','nodes']:
    print(json.dumps({'items':[
        {'metadata':{'name':'debian-k3s-1'},'status':{'conditions':[{'type':'Ready','status':'True','lastTransitionTime':'2026-10-30T09:00:00Z'}]}},
        {'metadata':{'name':'debian-k3s-2'},'status':{'conditions':[{'type':'Ready','status':'True' if crash else 'Unknown','lastTransitionTime':'2026-11-01T07:01:00Z'}]}},
    ]}))
elif args[:2]==['get','storageclass']:
    print(json.dumps({'metadata':{'name':args[2]},'provisioner':'driver.longhorn.io'}))
elif args[:6]==['-n','adm-system','get','pods','-l','app.kubernetes.io/name=adm-lifecycle']:
    if crash:
        pod={'metadata':{'name':'adm-lifecycle-7d9f-abcde'},'spec':{'nodeName':'debian-k3s-1'},'status':{'phase':'Running','conditions':[{'type':'Ready','status':'False'}],'containerStatuses':[{'name':'provider-auth','ready':True,'state':{'running':{}}},{'name':'lifecycle','ready':False,'state':{'waiting':{'reason':'CrashLoopBackOff','message':'back-off 5m0s restarting failed container'}}}]}}
    else:
        pod={'metadata':{'name':'adm-lifecycle-7d9f-abcde'},'spec':{'nodeName':'debian-k3s-2'},'status':{'phase':'Running','conditions':[{'type':'Ready','status':'False'}],'containerStatuses':[{'name':'lifecycle','ready':True,'state':{'running':{}}}]}}
    print(json.dumps({'items':[pod]}))
elif args[2:4]==['port-forward','service/adm-lifecycle']:
    sys.stderr.write('error: error upgrading connection: error dialing backend: dial tcp 10.0.0.12:10250: connect: no route to host\n')
    sys.exit(1)
else:
    print('unexpected kubectl args: '+repr(args),file=sys.stderr);sys.exit(2)
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    let invoke = |arguments: &[&str]| {
        adm_command()
            .env("HOME", root.path())
            .env("XDG_CONFIG_HOME", root.path().join("config"))
            .arg("--state-dir")
            .arg(root.path().join("state"))
            .arg("--kubectl")
            .arg(&kubectl)
            .args(arguments)
            .output()
            .unwrap()
    };
    let down = "lifecycle Pod adm-lifecycle-7d9f-abcde is on NotReady node debian-k3s-2 since 2026-11-01T07:01:00Z";
    let not_automatic = "adm-failover moves the lifecycle to a healthy node once debian-k3s-2 has been NotReady for 3 min";

    // The default command-scoped port-forward cannot reach the Pod.
    let list = invoke(&["list"]);
    assert!(!list.status.success());
    let error = String::from_utf8_lossy(&list.stderr);
    assert!(error.contains(down), "{error}");
    assert!(error.contains(not_automatic), "{error}");
    assert!(error.contains("no route to host"), "{error}");

    let doctor = invoke(&["doctor", "--json"]);
    assert!(
        doctor.status.success(),
        "{}",
        String::from_utf8_lossy(&doctor.stderr)
    );
    let report: Value = serde_json::from_slice(&doctor.stdout).unwrap();
    assert_eq!(report["lifecycle"]["status"], "unavailable", "{report}");
    assert!(
        report["lifecycle"]["error"]
            .as_str()
            .unwrap()
            .contains("no route to host"),
        "{report}"
    );
    assert_eq!(report["lifecycle"]["reason"], down, "{report}");
    assert!(
        report["lifecycle"]["action"]
            .as_str()
            .unwrap()
            .contains(not_automatic),
        "{report}"
    );
    assert_eq!(report["providers"]["status"], "unavailable", "{report}");
    assert_eq!(report["cluster"][1]["ready"], false, "{report}");
    let doctor = invoke(&["doctor"]);
    assert!(doctor.status.success());
    let text = String::from_utf8_lossy(&doctor.stdout);
    assert!(text.contains(&format!("  Why: {down}")), "{text}");

    // An explicit URL that refuses connections gets the same explanation.
    let url = format!("http://127.0.0.1:{}", support::held_port());
    let list = invoke(&["--lifecycle-url", &url, "list"]);
    assert!(!list.status.success());
    let error = String::from_utf8_lossy(&list.stderr);
    assert!(error.contains(down), "{error}");
    assert!(error.contains("Connection refused"), "{error}");

    // A crash-looping lifecycle on a healthy node names the failing container.
    fs::write(root.path().join("crashloop"), "").unwrap();
    let list = invoke(&["list"]);
    assert!(!list.status.success());
    let error = String::from_utf8_lossy(&list.stderr);
    assert!(
        error.contains("lifecycle Pod adm-lifecycle-7d9f-abcde on node debian-k3s-1 is not ready: container lifecycle CrashLoopBackOff: back-off 5m0s restarting failed container"),
        "{error}"
    );
    assert!(error.contains("adm system-log"), "{error}");
    assert!(!error.contains(not_automatic), "{error}");
}

/// TASK-251: the scheduler places Pods by requests, so tiny requests let busy
/// workspaces pile onto two nodes while a third sat idle. A coding workspace
/// reserves 500m / 1Gi (never more than its own limit), and every workspace
/// Pod softly avoids nodes that already run other workspaces. Each workspace
/// has its own namespace, and topologySpreadConstraints only count Pods in
/// the incoming Pod's namespace, so the spread is a cross-namespace
/// preferred podAntiAffinity.
#[test]
fn workspace_pods_reserve_real_resources_and_spread_across_nodes() {
    let root = tempfile::tempdir().unwrap();
    let manifest_for = |arguments: &[&str]| -> Vec<Value> {
        let mut all = vec!["manifest"];
        all.extend_from_slice(arguments);
        assert_ok(adm(root.path(), &all))["items"]
            .as_array()
            .unwrap()
            .clone()
    };
    let find = |items: &[Value], kind: &str, name: &str| -> Value {
        items
            .iter()
            .find(|item| item["kind"] == kind && item["metadata"]["name"] == name)
            .unwrap_or_else(|| panic!("missing {kind} {name}"))
            .clone()
    };
    let spread_term = |pod: &Value| -> Value {
        let preferred =
            pod["affinity"]["podAntiAffinity"]["preferredDuringSchedulingIgnoredDuringExecution"]
                .as_array()
                .unwrap_or_else(|| panic!("no preferred podAntiAffinity: {pod}"));
        assert_eq!(preferred.len(), 1, "{preferred:?}");
        preferred[0].clone()
    };
    // A bot is no reason to keep a coding agent off a node (ADM-249).
    let assert_spreads_among = |role: &str, pod: &Value| {
        let term = spread_term(pod);
        let term = &term["podAffinityTerm"];
        assert_eq!(term["topologyKey"], "kubernetes.io/hostname");
        assert_eq!(
            term["labelSelector"],
            json!({"matchLabels": {"app.kubernetes.io/managed-by": "adm", "adm.dev/role": role}})
        );
        // Every workspace namespace, not only this one.
        assert_eq!(
            term["namespaceSelector"]["matchLabels"]["app.kubernetes.io/managed-by"],
            "adm"
        );
        assert!(pod.get("topologySpreadConstraints").is_none());
    };

    // Default coding workspace: requests 500m / 1Gi under a 2 / 4Gi limit.
    let items = manifest_for(&["spread-coding"]);
    let workspace = find(&items, "Deployment", "workspace");
    let pod = &workspace["spec"]["template"]["spec"];
    // The agent's container is sized by the namespace's LimitRange (TASK-310).
    let size =
        |items: &[Value]| find(items, "LimitRange", "workspace-size")["spec"]["limits"][0].clone();
    let resources = size(&items);
    assert_eq!(
        resources["defaultRequest"],
        json!({"cpu": "500m", "memory": "1Gi"})
    );
    assert_eq!(resources["default"], json!({"cpu": "2", "memory": "4Gi"}));
    assert_spreads_among("coding", pod);
    // The engine-node preference stays and outweighs the spread, so a
    // rescheduled Pod still returns to where its RWO volume is attached.
    let engine_preference =
        &pod["affinity"]["podAffinity"]["preferredDuringSchedulingIgnoredDuringExecution"][0];
    assert!(
        engine_preference["weight"].as_i64().unwrap()
            > 10 * spread_term(pod)["weight"].as_i64().unwrap(),
        "{pod}"
    );
    // The docker engine keeps its small requests and its pin to the workspace.
    let engine = find(&items, "Deployment", "docker");
    let engine_pod = &engine["spec"]["template"]["spec"];
    assert_eq!(
        engine_pod["containers"][0]["resources"]["requests"],
        json!({"cpu": "50m", "memory": "128Mi"})
    );
    assert!(
        engine_pod["affinity"]["podAffinity"]["requiredDuringSchedulingIgnoredDuringExecution"][0]
            ["topologyKey"]
            == "kubernetes.io/hostname"
    );
    assert!(engine_pod["affinity"].get("podAntiAffinity").is_none());

    // A bot's limits default to 500m / 1Gi (ADM-210); given ones win.
    let resources = size(&manifest_for(&["small-bot", "--role", "bot"]));
    assert_eq!(
        resources["default"],
        json!({"cpu": "500m", "memory": "1Gi"})
    );
    assert_eq!(
        resources["defaultRequest"],
        json!({"cpu": "100m", "memory": "128Mi"})
    );
    let resources = size(&manifest_for(&[
        "big-bot", "--role", "bot", "--cpu", "3", "--memory", "2Gi",
    ]));
    assert_eq!(resources["default"], json!({"cpu": "3", "memory": "2Gi"}));

    // A smaller workspace requests exactly its limits.
    let items = manifest_for(&["spread-small", "--cpu", "250m", "--memory", "512Mi"]);
    let resources = size(&items);
    assert_eq!(
        resources["defaultRequest"],
        json!({"cpu": "250m", "memory": "512Mi"})
    );
    assert_eq!(
        resources["default"],
        json!({"cpu": "250m", "memory": "512Mi"})
    );
    // Partly smaller: each request is capped on its own.
    let items = manifest_for(&["spread-mixed", "--cpu", "0.3", "--memory", "8Gi"]);
    let resources = size(&items);
    assert_eq!(
        resources["defaultRequest"],
        json!({"cpu": "0.3", "memory": "1Gi"})
    );

    // Bots keep their small requests but spread too.
    let items = manifest_for(&["spread-bot", "--role", "bot"]);
    let bot = find(&items, "Deployment", "workspace");
    let bot_pod = &bot["spec"]["template"]["spec"];
    assert_eq!(
        size(&items)["defaultRequest"],
        json!({"cpu": "100m", "memory": "128Mi"})
    );
    assert_spreads_among("bot", bot_pod);
}

fn install_fake_shell_session(root: &Path) {
    let script = root.join("herdr-bin/adm-shell-session");
    fs::write(
        &script,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$(dirname \"$0\")/../shell-session-calls\"\n",
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
}

/// What the fake `adm-shell-session` was asked, first word of each call.
fn shell_session_calls(root: &Path) -> Vec<String> {
    let calls = fs::read_to_string(root.join("shell-session-calls")).unwrap_or_default();
    let _ = fs::remove_file(root.join("shell-session-calls"));
    calls.lines().map(str::to_owned).collect()
}

// TASK-268: a workspace with no agent (harness none) is just a shell. `adm
// NAME`, `adm attach NAME` and `adm create` in a terminal open a shell session
// there, never the Pi terminal or Claude Code.
#[test]
fn adm_name_opens_a_shell_in_a_workspace_with_no_agent() {
    let root = fixture();
    let project = install_terminal_fixture(root.path());
    install_fake_adm_claude(root.path());
    install_fake_shell_session(root.path());
    let shell = assert_ok(adm(
        root.path(),
        &[
            "create",
            "--json",
            "shell-only",
            "--no-repositories",
            "--harness",
            "none",
            "--no-attach",
        ],
    ));
    assert_eq!(shell["harness"], "none", "{shell}");
    assert!(shell_session_calls(root.path()).is_empty());

    for command in [&["shell-only"][..], &["attach", "shell-only"]] {
        let (status, stderr) = interactive_cli(root.path(), &project, command);
        assert!(status.success(), "{command:?}: {stderr}");
        let calls = shell_session_calls(root.path());
        assert_eq!(calls.len(), 2, "{command:?}: {calls:?}");
        assert!(calls[0].starts_with("reserve "), "{calls:?}");
        assert!(
            calls[1].starts_with("attach ")
                && calls[1].contains("-- env ZDOTDIR=/workspace/.adm/zsh zsh -l"),
            "{calls:?}"
        );
        assert!(stderr.contains("adm: shell session"), "{stderr}");
        assert!(
            !root.path().join("attach-invocations.jsonl").exists(),
            "{command:?} opened the Pi terminal"
        );
        assert!(claude_calls(root.path()).is_empty());
    }
    // Pi's chat options mean nothing here.
    let (status, stderr) =
        interactive_cli(root.path(), &project, &["attach", "shell-only", "--new"]);
    assert!(!status.success());
    assert!(
        stderr.contains("--new is for a Pi agent; shell-only has no agent (harness none)"),
        "{stderr}"
    );
    assert!(shell_session_calls(root.path()).is_empty());
    // Without a terminal there is no shell to open.
    let refused = adm(root.path(), &["shell-only"]);
    assert!(!refused.status.success());
    assert!(
        String::from_utf8_lossy(&refused.stderr).contains("adm exec shell-only -- CMD"),
        "{refused:?}"
    );

    // Listed and shown with harness none.
    fs::write(
        root.path().join(format!(
            "runtime-status-{}.json",
            shell["id"].as_str().unwrap()
        )),
        r#"{"activity":{"status":"none"}}"#,
    )
    .unwrap();
    let table = assert_ok_text(adm(root.path(), &["list"]));
    let row = table
        .lines()
        .find(|line| line.starts_with("shell-only"))
        .unwrap_or_else(|| panic!("{table}"));
    let columns: Vec<&str> = row.split_whitespace().collect();
    assert_eq!(columns[1], "ready", "{table}");
    assert!(table.starts_with("WORKSPACES "), "{table}");
    assert_eq!(
        listed_workspace(root.path(), "shell-only")["harness"],
        "none"
    );
    let status = assert_ok_text(adm(root.path(), &["status", "shell-only"]));
    assert!(
        status.contains("Harness: none (no agent; open a shell with adm shell-only)"),
        "{status}"
    );

    // adm create in a terminal opens the new workspace's shell; the
    // interactive create offers none and asks no model for it.
    let (status, screen) = dialogue_cli(
        root.path(),
        &project,
        json!([["Harness?", "4\r"], ["Image?", "\r"]]),
        &["create", "shell-two", "--no-repositories"],
    );
    assert!(status.success(), "{screen}");
    assert!(screen.contains("4. none"), "{screen}");
    assert!(!screen.contains("Model?"), "{screen}");
    assert_eq!(
        listed_workspace(root.path(), "shell-two")["harness"],
        "none"
    );
    let calls = shell_session_calls(root.path());
    assert!(
        calls.len() == 2 && calls[1].starts_with("attach "),
        "{calls:?}"
    );
    assert!(!root.path().join("attach-invocations.jsonl").exists());
}

/// ADM-82: `adm destroy` prints one line, and `adm inspect` shows when the
/// workspace was made as a date.
#[test]
fn destroy_prints_one_line_and_inspect_a_date() {
    let root = fixture();
    let created = assert_ok(adm(
        root.path(),
        &["create", "--json", "polished", "--no-repositories"],
    ));
    let id = created["id"].as_str().unwrap();

    let inspected = assert_ok_text(adm(root.path(), &["inspect", "polished"]));
    let made = inspected
        .lines()
        .find_map(|line| line.trim().strip_prefix("Created at: "))
        .unwrap_or_else(|| panic!("{inspected}"));
    assert!(
        made.starts_with("20") && made.contains("Z (") && made.ends_with(')'),
        "{made}"
    );

    let destroyed = assert_ok_text(adm(root.path(), &["destroy", "polished"]));
    assert!(
        destroyed == format!("Destroyed polished ({id})\n")
            || destroyed.starts_with(&format!("Destroying polished ({id}): accepted")),
        "{destroyed}"
    );
    let waited = assert_ok_text(adm(root.path(), &["destroy", id, "--wait"]));
    assert_eq!(waited, format!("Destroyed polished ({id})\n"));
}

/// ADM-82: the connection options every command takes are listed once, by
/// `adm --help`, and still work after a command.
#[test]
fn only_the_top_level_help_lists_the_connection_options() {
    let help = |arguments: &[&str]| {
        let output = adm_command().args(arguments).output().unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    let options = [
        "--state-dir",
        "--kubectl",
        "--kubeconfig",
        "--runner-url",
        "--lifecycle-url",
        "--lifecycle-namespace",
        "--lifecycle-token-file",
        "--runtime-status-port",
        "--project-dir",
    ];
    let top = help(&["--help"]);
    for option in options {
        assert!(top.contains(option), "{option}: {top}");
    }
    for arguments in [
        &["help", "create"][..],
        &["create", "--help"],
        &["prompt", "--help"],
        &["prompt", "-h"],
        &["repos", "--help"],
        &["repos", "status", "--help"],
    ] {
        let text = help(arguments);
        for option in options {
            assert!(!text.contains(option), "{arguments:?} {option}: {text}");
        }
        assert!(text.contains("adm --help"), "{arguments:?}: {text}");
    }
    assert!(help(&["prompt", "--help"]).contains("--model <PROVIDER/MODEL_ID>"));
    let root = tempfile::tempdir().unwrap();
    for arguments in [
        ["--lifecycle-url", "http://127.0.0.1:9", "list", "--json"],
        ["list", "--json", "--lifecycle-url", "http://127.0.0.1:9"],
    ] {
        let output = adm_command()
            .env("HOME", root.path())
            .env("XDG_CONFIG_HOME", root.path())
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("127.0.0.1:9"),
            "{output:?}"
        );
    }
}

/// ADM-82: `adm --version` names the release, as `adm doctor` names the
/// lifecycle's, so the two can be matched.
#[test]
fn version_names_the_installed_release() {
    let root = tempfile::tempdir().unwrap();
    let release = installed_release(root.path(), "sha-3ec55f0");
    let version = |project_dir: &Path| {
        let output = adm_command()
            .env("ADM_PROJECT_DIR", project_dir)
            .arg("--version")
            .output()
            .unwrap();
        String::from_utf8(output.stdout).unwrap()
    };
    let crate_version = env!("CARGO_PKG_VERSION");
    assert_eq!(
        version(&release),
        format!("adm {crate_version} (sha-3ec55f0)\n")
    );
    assert_eq!(
        version(root.path()),
        format!("adm {crate_version} (unreleased build)\n")
    );
}
