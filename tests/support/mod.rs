//! Shared by the Rust integration tests (TASK-123).
//!
//! Every workspace Pod sets `ADM_LIFECYCLE_URL`, `ADM_POD_UID` and friends,
//! and the CLI reads them as defaults. A fixture's `adm` (or a nested `adm`
//! that a fake Herdr or a node script starts) must never inherit them, or
//! `cargo test` inside a workspace talks to the cluster's real lifecycle.
#![allow(dead_code)]

use std::process::Command;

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
