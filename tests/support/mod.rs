//! Shared by the Rust integration tests (TASK-123).
//!
//! Every workspace Pod sets `ADM_LIFECYCLE_URL`, `ADM_POD_UID` and friends,
//! and the CLI reads them as defaults. A fixture's `adm` (or a nested `adm`
//! that a fake Herdr or a node script starts) must never inherit them, or
//! `cargo test` inside a workspace talks to the cluster's real lifecycle.
#![allow(dead_code)]

use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Output},
    thread::JoinHandle,
};

/// The `adm` under test, without any `ADM_*` variable from the host.
pub fn adm_command() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_adm"));
    without_host_adm_environment(&mut command);
    command
}

/// Removes every `ADM_*` variable this test process inherited from `command`'s
/// environment. Call it before setting the test's own `ADM_*` values; use it
/// directly for commands (node, python) that start `adm` themselves.
pub fn without_host_adm_environment(command: &mut Command) -> &mut Command {
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("ADM_") {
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
