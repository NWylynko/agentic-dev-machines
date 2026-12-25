//! Shared by the Rust integration tests (TASK-123).
//!
//! Every workspace Pod sets `ADM_LIFECYCLE_URL`, `ADM_POD_UID` and friends,
//! and the CLI reads them as defaults. A fixture's `adm` (or a nested `adm`
//! that a fake Herdr or a node script starts) must never inherit them, or
//! `cargo test` inside a workspace talks to the cluster's real lifecycle.
#![allow(dead_code)]

#[cfg(target_os = "linux")]
pub mod api_proxy;
#[cfg(target_os = "linux")]
pub mod api_server;
pub mod kubectl_api;
pub mod lease_stub;

use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Command, Output},
    thread::JoinHandle,
};
#[cfg(target_os = "linux")]
use std::{
    net::Ipv4Addr,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
};

/// A port that stays this test's: bound but never listened on, so the system
/// gives it to no other server (ADM-187), and every connection goes to the one
/// that the test starts on it. `shared_by` is the option which that server
/// binds with too: `SO_REUSEADDR` for Rust's `TcpListener`.
#[cfg(target_os = "linux")]
pub fn reserve_port(shared_by: libc::c_int) -> (u16, OwnedFd) {
    unsafe {
        let descriptor = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        assert!(descriptor >= 0, "{}", std::io::Error::last_os_error());
        let socket = OwnedFd::from_raw_fd(descriptor);
        let on: libc::c_int = 1;
        let shared = libc::setsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            shared_by,
            (&raw const on).cast(),
            size_of_val(&on) as libc::socklen_t,
        );
        assert_eq!(shared, 0, "{}", std::io::Error::last_os_error());
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_addr.s_addr = u32::from(Ipv4Addr::LOCALHOST).to_be();
        let size = size_of_val(&address) as libc::socklen_t;
        let bound = libc::bind(socket.as_raw_fd(), (&raw const address).cast(), size);
        assert_eq!(bound, 0, "{}", std::io::Error::last_os_error());
        // Only asks for the address: the socket doesn't listen.
        let listener = TcpListener::from(socket);
        let port = listener.local_addr().unwrap().port();
        (port, listener.into())
    }
}

/// A port on 127.0.0.1 that refuses every connection until a Rust server which
/// names it listens there, also after a restart. It is held until the test's
/// process ends: a server that got it in between, such as a Lease stub, would
/// answer in the other's place (ADM-319, ADM-321).
#[cfg(target_os = "linux")]
pub fn held_port() -> u16 {
    let (port, held) = reserve_port(libc::SO_REUSEADDR);
    std::mem::forget(held);
    port
}

/// macOS lets no server on a port that is held, so there another one can still
/// get it.
#[cfg(not(target_os = "linux"))]
pub fn held_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.local_addr().unwrap().port()
}

/// A `kubectl` in `folder` for a command that needs nothing from the cluster
/// but its own addresses, as `adm manifest` does (ADM-161).
pub fn cluster_addresses_kubectl(folder: &Path) -> PathBuf {
    let kubectl = folder.join("kubectl");
    fs::create_dir_all(folder).unwrap();
    fs::write(
        &kubectl,
        r#"#!/bin/sh
case "$*" in
  "get nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services "*) ;;
  *" get nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services "*) ;;
  *) echo "this fixture has no cluster: kubectl $*" >&2; exit 1 ;;
esac
echo '{"kind":"List","items":[{"kind":"Node","metadata":{"name":"test-node"},"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"192.168.7.10"},{"type":"Hostname","address":"test-node"}]}},{"kind":"ServiceCIDR","metadata":{"name":"kubernetes"},"spec":{"cidrs":["10.43.0.0/16"]}},{"kind":"EndpointSlice","metadata":{"name":"kubernetes","namespace":"default","labels":{"kubernetes.io/service-name":"kubernetes"}},"endpoints":[{"addresses":["192.168.7.10"]}],"ports":[{"name":"https","port":6443,"protocol":"TCP"}]},{"kind":"Service","metadata":{"name":"kubernetes","namespace":"default"},"spec":{"clusterIPs":["10.43.0.1"],"ports":[{"name":"https","port":443,"targetPort":6443}]}}]}'
"#,
    )
    .unwrap();
    fs::set_permissions(&kubectl, fs::Permissions::from_mode(0o755)).unwrap();
    kubectl
}

/// Makes `script` the `kubectl` at `path`. The script goes in a module beside a
/// one-line launcher, because Python keeps the compiled form of a module but
/// compiles the program it is given again on every start: for the lifecycle's
/// fake that was a third of each call, and one create makes a dozen (ADM-291).
pub fn write_python_kubectl(path: &Path, script: &str) {
    fs::write(path.with_file_name("fake_kubectl.py"), script).unwrap();
    fs::write(path, "#!/usr/bin/env python3\nimport fake_kubectl\n").unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// The `adm` under test, without any `ADM_*` variable from the host.
pub fn adm_command() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_adm"));
    without_host_adm_environment(&mut command);
    command
}

/// Removes every `ADM_*` variable this test process inherited from `command`'s
/// environment, and those that lead a `kubectl` to a cluster: in a workspace
/// that would be the one it runs in (ADM-161). Call it before setting the test's own `ADM_*` values; use it
/// directly for commands (node, python) that start `adm` themselves.
pub fn without_host_adm_environment(command: &mut Command) -> &mut Command {
    for (name, _) in std::env::vars_os() {
        let host = name.to_string_lossy();
        if host.starts_with("ADM_") || host.starts_with("KUBERNETES_") || host == "KUBECONFIG" {
            command.env_remove(name);
        }
    }
    command
}

/// What a fake server's `finish` sends it: the command is over, stop accepting.
pub const COMMAND_ENDED: &str = "the command under test has ended";

/// The result of the fake server `name`, whose command has ended with `output`.
/// A server that panicked fails the test with the command's own output.
pub fn join_fake_server<T>(name: &str, server: JoinHandle<T>, output: &Output) -> T {
    server.join().unwrap_or_else(|panic| {
        let reason = panic
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or("it panicked");
        panic!(
            "{name}: {reason}\nthe command ended with {}\nstdout={}\nstderr={}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

/// A fake HTTP server whose `script` answers the requests a command must send.
/// `finish` ends its wait for one that never came (ADM-236).
pub struct FakeHttpServer<T> {
    pub port: u16,
    server: JoinHandle<T>,
}

/// The connections a fake HTTP server's script takes, each with its request.
pub struct HttpListener(TcpListener);

impl HttpListener {
    /// The next connection and its request, up to the end of its headers.
    pub fn accept(&self) -> (TcpStream, String) {
        let (mut stream, _) = self.0.accept().unwrap();
        let mut request = Vec::new();
        let mut chunk = [0; 4096];
        while !request.windows(4).any(|part| part == b"\r\n\r\n") {
            match stream.read(&mut chunk).unwrap() {
                0 => break,
                count => request.extend_from_slice(&chunk[..count]),
            }
        }
        let request = String::from_utf8_lossy(&request).into_owned();
        assert!(
            request.trim_end() != COMMAND_ENDED,
            "the command never sent the request the server waits for"
        );
        (stream, request)
    }
}

impl<T: Send + 'static> FakeHttpServer<T> {
    pub fn start(script: impl FnOnce(HttpListener) -> T + Send + 'static) -> Self {
        let listener = HttpListener(TcpListener::bind("127.0.0.1:0").unwrap());
        Self {
            port: listener.0.local_addr().unwrap().port(),
            server: std::thread::spawn(move || script(listener)),
        }
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The script's result, once the command it served has ended with `output`.
    pub fn finish(self, output: &Output) -> T {
        // Refused when the script is done and its listener is gone.
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", self.port)) {
            let _ = write!(stream, "{COMMAND_ENDED}\r\n\r\n");
        }
        join_fake_server("fake HTTP server", self.server, output)
    }
}

/// A cluster with no GitHub login. Every test lifecycle asks it for image pull
/// credentials unless the test names its own authority in `service-env.json`.
pub fn logged_out_authority_url() -> &'static str {
    static URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    URL.get_or_init(|| {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        serve_github_login(listener, None);
        url
    })
}

/// The shared authority's GitHub login route: `login`, or logged out.
pub fn serve_github_login(listener: TcpListener, login: Option<serde_json::Value>) {
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => request.extend_from_slice(&chunk[..count]),
                }
            }
            let (status, body) = if request.starts_with(b"GET /v1/connectors ") {
                // No MCP connectors: every create reads the default ones (ADM-218).
                ("200 OK", "[]".to_owned())
            } else if !request.starts_with(b"GET /v1/runtime/repos/token ") {
                (
                    "404 Not Found",
                    r#"{"error":{"code":"NOT_FOUND"}}"#.to_owned(),
                )
            } else if let Some(login) = &login {
                ("200 OK", login.to_string())
            } else {
                (
                    "409 Conflict",
                    r#"{"error":{"code":"GITHUB_NOT_LOGGED_IN","message":"not logged in"}}"#
                        .to_owned(),
                )
            };
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
}
