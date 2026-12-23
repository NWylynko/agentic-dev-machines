//! Ending at once when Kubernetes stops a Pod. `adm` is PID 1 in its control
//! plane containers, and the kernel drops a signal that PID 1 has no handler
//! for, so every restart waited out the 30 s grace period (ADM-243).

use anyhow::{Result, ensure};
use std::{
    io::Read,
    os::fd::IntoRawFd,
    sync::atomic::{AtomicI32, Ordering},
    thread,
};

static WAKE: AtomicI32 = AtomicI32::new(-1);

/// Only what a signal handler may do: one write.
extern "C" fn wake(_signal: libc::c_int) {
    unsafe { libc::write(WAKE.load(Ordering::Relaxed), [0u8].as_ptr().cast(), 1) };
}

/// Runs `before_exit` on SIGTERM, on a thread of its own, and exits with
/// status 0. A handler rather than a blocked signal: child processes would
/// inherit the block, and kubectl would no longer end on SIGTERM.
pub fn exit_on_sigterm(before_exit: impl FnOnce() + Send + 'static) -> Result<()> {
    let (mut reader, writer) = std::io::pipe()?;
    WAKE.store(writer.into_raw_fd(), Ordering::Relaxed);
    thread::spawn(move || {
        if reader.read_exact(&mut [0]).is_ok() {
            before_exit();
            std::process::exit(0);
        }
    });
    let handler = wake as extern "C" fn(libc::c_int);
    let previous = unsafe { libc::signal(libc::SIGTERM, handler as libc::sighandler_t) };
    ensure!(
        previous != libc::SIG_ERR,
        "handle SIGTERM: {}",
        std::io::Error::last_os_error()
    );
    Ok(())
}
