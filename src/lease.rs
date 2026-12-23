use crate::Cli;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    os::unix::process::CommandExt,
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const NAME: &str = "adm-lifecycle-owner";
const DURATION_SECONDS: u64 = 15;
/// The owner stops acting this long before a competing lifecycle could treat its
/// Lease as expired. It covers the whole-second `adm.dev/renew-unix` stamp and
/// clock skew between nodes.
const LEASE_FENCE_MARGIN: Duration = Duration::from_secs(3);

/// The lifecycle's Kubernetes Lease ownership, held in memory (TASK-96). Only the
/// renewal loop reads the Lease. `verify` checks `owned` and `valid_until` (start
/// of the last successful renewal + Lease duration - margin), so fencing starts
/// no kubectl process.
#[derive(Clone)]
pub struct LeaseFence {
    holder: String,
    epoch: u64,
    owned: Arc<AtomicBool>,
    valid_until: Arc<Mutex<Instant>>,
}

fn lease_fence_deadline(renewal_started: Instant) -> Instant {
    renewal_started + Duration::from_secs(DURATION_SECONDS) - LEASE_FENCE_MARGIN
}

impl LeaseFence {
    pub fn is_owned(&self) -> bool {
        self.owned.load(Ordering::Acquire)
    }
    pub fn epoch(&self) -> u64 {
        self.epoch
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn run(cli: &Cli, args: &[&str], input: Option<&[u8]>) -> Result<Vec<u8>> {
    let mut command = cli.kubectl_command()?;
    command
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if input.is_some() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    let mut child = command
        .spawn()
        .context("start kubectl for lifecycle Lease")?;
    if let Some(input) = input {
        use std::io::Write;
        child.stdin.take().unwrap().write_all(input)?;
    }
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "kubectl {}: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(output.stdout)
}

fn get(cli: &Cli) -> Result<Value> {
    Ok(serde_json::from_slice(&run(
        cli,
        &[
            "get",
            "lease",
            NAME,
            "-n",
            &cli.lifecycle_namespace,
            "-o",
            "json",
        ],
        None,
    )?)?)
}

fn timestamp() -> String {
    let seconds = unix_now() as libc::time_t;
    let mut tm = unsafe { std::mem::zeroed::<libc::tm>() };
    unsafe { libc::gmtime_r(&seconds, &mut tm) };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000000Z",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec
    )
}

fn lease_document(namespace: &str, holder: &str, epoch: u64) -> Value {
    json!({
        "apiVersion":"coordination.k8s.io/v1","kind":"Lease",
        "metadata":{"name":NAME,"namespace":namespace,"annotations":{"adm.dev/fencing-token":epoch.to_string(),"adm.dev/renew-unix":unix_now().to_string()}},
        "spec":{"holderIdentity":holder,"leaseDurationSeconds":DURATION_SECONDS,"acquireTime":timestamp(),"renewTime":timestamp(),"leaseTransitions":epoch.saturating_sub(1)}
    })
}

fn replace(cli: &Cli, mut lease: Value, holder: &str, epoch: u64) -> Result<()> {
    lease["spec"]["holderIdentity"] = holder.into();
    lease["spec"]["leaseDurationSeconds"] = DURATION_SECONDS.into();
    lease["spec"]["renewTime"] = timestamp().into();
    lease["metadata"]["annotations"]["adm.dev/fencing-token"] = epoch.to_string().into();
    lease["metadata"]["annotations"]["adm.dev/renew-unix"] = unix_now().to_string().into();
    run(
        cli,
        &["replace", "-f", "-"],
        Some(&serde_json::to_vec(&lease)?),
    )?;
    Ok(())
}

fn lease_is_fresh(lease: &Value) -> bool {
    let renewed = lease["metadata"]["annotations"]["adm.dev/renew-unix"]
        .as_str()
        .unwrap_or("0")
        .parse::<u64>()
        .unwrap_or(0);
    let duration = lease["spec"]["leaseDurationSeconds"]
        .as_u64()
        .unwrap_or(DURATION_SECONDS);
    renewed.saturating_add(duration) > unix_now()
}

pub fn acquire(cli: &Cli) -> Result<LeaseFence> {
    let holder = uuid::Uuid::new_v4().to_string();
    let acquisition_started = Instant::now();
    let current = get(cli);
    let epoch = match current {
        Ok(mut lease) => {
            let prior_holder = lease["spec"]["holderIdentity"].as_str().unwrap_or("");
            let prior_epoch = lease["metadata"]["annotations"]["adm.dev/fencing-token"]
                .as_str()
                .unwrap_or("0")
                .parse::<u64>()
                .unwrap_or(0);
            ensure!(
                prior_holder.is_empty() || !lease_is_fresh(&lease),
                "lifecycle Lease is held by another active owner"
            );
            let epoch = prior_epoch.saturating_add(1);
            replace(cli, lease.take(), &holder, epoch)?;
            epoch
        }
        Err(error) if format!("{error:#}").contains("NotFound") => {
            let document = lease_document(&cli.lifecycle_namespace, &holder, 1);
            run(
                cli,
                &["create", "-f", "-"],
                Some(&serde_json::to_vec(&document)?),
            )?;
            1
        }
        Err(error) => return Err(error).context("read lifecycle Lease"),
    };
    let fence = LeaseFence {
        holder: holder.clone(),
        epoch,
        owned: Arc::new(AtomicBool::new(true)),
        valid_until: Arc::new(Mutex::new(lease_fence_deadline(acquisition_started))),
    };
    let renew_cli = cli.clone_for_lifecycle();
    let renew_fence = fence.clone();
    thread::spawn(move || {
        while renew_fence.is_owned() {
            thread::sleep(Duration::from_secs(DURATION_SECONDS / 3));
            if !renew_fence.is_owned() {
                break;
            }
            let renewal_started = Instant::now();
            let result = get(&renew_cli).and_then(|lease| {
                ensure!(
                    lease["spec"]["holderIdentity"] == renew_fence.holder
                        && lease["metadata"]["annotations"]["adm.dev/fencing-token"]
                            .as_str()
                            .and_then(|token| token.parse::<u64>().ok())
                            == Some(renew_fence.epoch)
                        && lease_is_fresh(&lease),
                    "lifecycle Lease fencing token changed"
                );
                replace(&renew_cli, lease, &renew_fence.holder, renew_fence.epoch)
            });
            if let Err(error) = result {
                eprintln!("adm lifecycle lost Kubernetes Lease ownership: {error:#}");
                renew_fence.owned.store(false, Ordering::Release);
                break;
            }
            *renew_fence
                .valid_until
                .lock()
                .expect("lifecycle Lease deadline lock") = lease_fence_deadline(renewal_started);
        }
    });
    Ok(fence)
}

/// Hands the Lease over when Kubernetes stops this lifecycle (ADM-243), so the
/// next one takes over at once instead of exiting until the Lease runs out.
/// Nothing may write once the Lease is free, so this process first becomes
/// `adm __release-lease`: exec ends every other thread, wherever it is. Returns
/// only if that failed; then the Lease runs out as after a crash.
pub fn hand_over(cli: &Cli, fence: &LeaseFence) -> std::io::Error {
    let program = match std::env::current_exe() {
        Ok(program) => program,
        Err(error) => return error,
    };
    let mut command = Command::new(program);
    command.arg("--kubectl").arg(&cli.kubectl);
    if let Some(kubeconfig) = &cli.kubeconfig {
        command.arg("--kubeconfig").arg(kubeconfig);
    }
    command
        .arg("--lifecycle-namespace")
        .arg(&cli.lifecycle_namespace)
        .args(["__release-lease", "--holder", &fence.holder])
        .arg("--epoch")
        .arg(fence.epoch.to_string())
        .exec()
}

/// The second half of `hand_over`: ends every kubectl the lifecycle left
/// running, then clears the Lease's holder.
pub fn release(cli: &Cli, holder: &str, epoch: u64) -> Result<()> {
    end_children()?;
    let lease = get(cli)?;
    ensure!(
        lease["spec"]["holderIdentity"] == holder,
        "another lifecycle holds the Lease"
    );
    replace(cli, lease, "", epoch)
}

/// Kills this process's children and waits until none is left.
fn end_children() -> Result<()> {
    loop {
        let mut children = Vec::new();
        for entry in std::fs::read_dir("/proc").context("list processes")? {
            let Ok(pid) = entry?.file_name().to_string_lossy().parse::<libc::pid_t>() else {
                continue;
            };
            // A process that ended since is no child to wait for.
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            // PID (NAME) STATE PPID; NAME may hold spaces and parentheses.
            let parent = stat
                .rsplit_once(") ")
                .and_then(|(_, rest)| rest.split(' ').nth(1));
            if parent == Some(std::process::id().to_string().as_str()) {
                children.push(pid);
            }
        }
        if children.is_empty() {
            return Ok(());
        }
        for pid in children {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
                libc::waitpid(pid, std::ptr::null_mut(), 0);
            }
        }
    }
}

/// This lifecycle can no longer prove it is the owner: its Kubernetes Lease
/// was lost or went unrenewed, or a newer owner's fencing token is in the
/// store (ADM-199). That is the lifecycle being unavailable, not a refusal of
/// the caller, so HTTP answers 503: runners read any 4xx on renew as a lost
/// fence and would exit during a brief API outage.
#[derive(Debug)]
pub struct LifecycleOwnershipLost(pub String);

impl std::fmt::Display for LifecycleOwnershipLost {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for LifecycleOwnershipLost {}

/// Fails once the renewal loop saw the Lease change hands, or once the last
/// successful renewal is too old to rule out another owner. Either is final.
pub fn verify(fence: &LeaseFence) -> Result<()> {
    ensure!(
        fence.is_owned(),
        LifecycleOwnershipLost("lifecycle service lost its Kubernetes Lease".into())
    );
    let valid_until = *fence
        .valid_until
        .lock()
        .expect("lifecycle Lease deadline lock");
    if Instant::now() >= valid_until {
        let error = format!(
            "lifecycle service has not renewed its Kubernetes Lease within {DURATION_SECONDS}s minus a {}s margin",
            LEASE_FENCE_MARGIN.as_secs()
        );
        if fence.owned.swap(false, Ordering::AcqRel) {
            eprintln!("adm lifecycle lost Kubernetes Lease ownership: {error}");
        }
        return Err(LifecycleOwnershipLost(error).into());
    }
    Ok(())
}
