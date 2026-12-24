use crate::Cli;
use anyhow::{Context, Result, anyhow, bail, ensure};
use k8s_openapi::{
    api::coordination::v1::Lease,
    apimachinery::pkg::apis::meta::v1::{MicroTime, ObjectMeta},
    jiff::Timestamp,
};
use kube::{Api, api::PostParams};
use std::{
    future::Future,
    os::unix::process::CommandExt,
    path::Path,
    process::Command,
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
/// A renewal makes two requests, so one that hangs leaves time for another try.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const RETRY: Duration = Duration::from_secs(1);
const RELEASE_TIMEOUT: Duration = Duration::from_secs(10);
const FENCING_TOKEN: &str = "adm.dev/fencing-token";
const RENEWED: &str = "adm.dev/renew-unix";

/// The lifecycle's Kubernetes Lease ownership, held in memory (TASK-96). Only the
/// renewal loop reads the Lease. `verify` checks `owned` and `valid_until` (start
/// of the last answered renewal + Lease duration - margin), so fencing asks
/// Kubernetes nothing.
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
    fn valid_until(&self) -> Instant {
        *self.valid_until.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// Final: a lifecycle that lost its Lease never acts again.
    fn lose(&self, why: &str) {
        if self.owned.swap(false, Ordering::AcqRel) {
            eprintln!("adm lifecycle lost Kubernetes Lease ownership: {why}");
        }
    }
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn annotation(lease: &Lease, name: &str) -> u64 {
    lease
        .metadata
        .annotations
        .as_ref()
        .and_then(|annotations| annotations.get(name))
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
}

fn holder(lease: &Lease) -> &str {
    lease
        .spec
        .as_ref()
        .and_then(|spec| spec.holder_identity.as_deref())
        .unwrap_or("")
}

/// Whether its owner may still be acting, by this node's clock.
fn is_fresh(lease: &Lease) -> bool {
    let duration = lease
        .spec
        .as_ref()
        .and_then(|spec| spec.lease_duration_seconds)
        .and_then(|seconds| u64::try_from(seconds).ok())
        .unwrap_or(DURATION_SECONDS);
    annotation(lease, RENEWED).saturating_add(duration) > unix_now()
}

/// `lease` as `holder` writes it now. A release from before ADM-168 reads both
/// annotations, and takes a Lease without a fresh `RENEWED` for a free one.
fn stamped(mut lease: Lease, holder: &str, epoch: u64) -> Lease {
    let now = MicroTime(Timestamp::now());
    let annotations = lease.metadata.annotations.get_or_insert_default();
    annotations.insert(FENCING_TOKEN.into(), epoch.to_string());
    annotations.insert(RENEWED.into(), unix_now().to_string());
    let spec = lease.spec.get_or_insert_default();
    spec.holder_identity = Some(holder.into());
    spec.lease_duration_seconds = Some(DURATION_SECONDS as i32);
    spec.renew_time = Some(now.clone());
    spec.acquire_time.get_or_insert(now);
    lease
}

/// A request that failed or wasn't answered in time. A write may have been
/// applied all the same.
async fn answered<T>(limit: Duration, request: impl Future<Output = kube::Result<T>>) -> Result<T> {
    match tokio::time::timeout(limit, request).await {
        Ok(answer) => Ok(answer?),
        Err(_) => bail!("the Kubernetes API didn't answer within {limit:?}"),
    }
}

/// Why this process doesn't hold the Lease, or may not hold it.
enum NotHeld {
    /// Another owner has it, or nobody can: asking again changes nothing.
    Lost(anyhow::Error),
    /// Unknown, so worth asking again while the last renewal still counts.
    Unanswered(anyhow::Error),
}

/// One renewal. It reads the Lease first, so a write of this owner's own that
/// was applied without an answer is no conflict the next time.
async fn renew(api: &Api<Lease>, owner: &str, epoch: u64, limit: Duration) -> Result<(), NotHeld> {
    let lease = answered(limit, api.get_opt(NAME))
        .await
        .map_err(NotHeld::Unanswered)?
        .ok_or_else(|| NotHeld::Lost(anyhow!("the lifecycle Lease is gone")))?;
    if holder(&lease) != owner || annotation(&lease, FENCING_TOKEN) != epoch {
        return Err(NotHeld::Lost(anyhow!(
            "lifecycle Lease fencing token changed"
        )));
    }
    answered(
        limit,
        api.replace(NAME, &PostParams::default(), &stamped(lease, owner, epoch)),
    )
    .await
    .map_err(NotHeld::Unanswered)?;
    Ok(())
}

/// Takes the Lease once it is free, with a token above every earlier owner's:
/// the Lease's own, and the highest the database has seen. The result says when
/// the write that took it began. The database is not opened before that, since
/// an owner may still be writing to it.
async fn take(api: &Api<Lease>, owner: &str, state: &Path) -> Result<(u64, Instant)> {
    loop {
        let found = when_free(api, state).await?;
        let stored = crate::workspaces::stored_fencing_token(state)?;
        let started = Instant::now();
        let options = PostParams::default();
        let (epoch, answer) = match found {
            Some(mut lease) => {
                let epoch = annotation(&lease, FENCING_TOKEN).max(stored) + 1;
                lease.spec.get_or_insert_default().acquire_time = None;
                let lease = stamped(lease, owner, epoch);
                let write = api.replace(NAME, &options, &lease);
                (epoch, answered(REQUEST_TIMEOUT, write).await)
            }
            None => {
                let lease = Lease {
                    metadata: ObjectMeta {
                        name: Some(NAME.into()),
                        ..Default::default()
                    },
                    ..Default::default()
                };
                let lease = stamped(lease, owner, stored + 1);
                let write = api.create(&options, &lease);
                (stored + 1, answered(REQUEST_TIMEOUT, write).await)
            }
        };
        match answer {
            Ok(_) => return Ok((epoch, started)),
            // Another lifecycle was faster: wait for that one.
            Err(error) if is_conflict(&error) => continue,
            Err(error) => return Err(error).context("take lifecycle Lease"),
        }
    }
}

fn is_conflict(error: &anyhow::Error) -> bool {
    matches!(
        error.downcast_ref(),
        Some(kube::Error::Api(status)) if status.is_conflict() || status.is_already_exists()
    )
}

/// The Lease, or that there is none, once no other lifecycle can be the owner.
/// This process waits for that instead of exiting: the kubelet would start it
/// again only after 10, 20 or 40 s, however soon the Lease is free.
async fn when_free(api: &Api<Lease>, state: &Path) -> Result<Option<Lease>> {
    let mut gone_since = None;
    let mut waiting = false;
    loop {
        let why = match answered(REQUEST_TIMEOUT, api.get_opt(NAME)).await {
            Ok(Some(lease)) if holder(&lease).is_empty() || !is_fresh(&lease) => {
                return Ok(Some(lease));
            }
            Ok(Some(lease)) => {
                gone_since = None;
                format!(
                    "the lifecycle Lease is held by another active owner, {}",
                    holder(&lease)
                )
            }
            Ok(None) => {
                let since = *gone_since.get_or_insert_with(Instant::now);
                if !crate::workspaces::store_exists(state)
                    || since.elapsed() >= Duration::from_secs(DURATION_SECONDS)
                {
                    return Ok(None);
                }
                "the lifecycle Lease is gone, and its last owner may not have noticed yet".into()
            }
            // The API server can restart while this one waits.
            Err(_) if waiting => {
                tokio::time::sleep(RETRY).await;
                continue;
            }
            Err(error) => return Err(error).context("read lifecycle Lease"),
        };
        if !waiting {
            eprintln!("adm lifecycle waits to become the owner: {why}");
            waiting = true;
        }
        tokio::time::sleep(RETRY).await;
    }
}

/// Takes the Lease and keeps it, on a thread, runtime and connection of its
/// own: nothing else the lifecycle does can hold up a renewal. Returns once
/// this process is the owner.
pub fn acquire(cli: &Cli) -> Result<LeaseFence> {
    let cli = cli.clone_for_lifecycle();
    let (acquired, result) = std::sync::mpsc::sync_channel(1);
    thread::spawn(move || {
        let run = async {
            let owner = uuid::Uuid::new_v4().to_string();
            let taken = async {
                let api = lease_api(&cli).await?;
                let (epoch, started) = take(&api, &owner, &cli.state_path()).await?;
                Ok((api, epoch, started))
            };
            let (api, epoch, started) = match taken.await {
                Ok(taken) => taken,
                Err(error) => {
                    let _ = acquired.send(Err(error));
                    return;
                }
            };
            let fence = LeaseFence {
                holder: owner,
                epoch,
                owned: Arc::new(AtomicBool::new(true)),
                valid_until: Arc::new(Mutex::new(lease_fence_deadline(started))),
            };
            if acquired.send(Ok(fence.clone())).is_ok() {
                keep(&api, &fence).await;
            }
        };
        match crate::cluster::runtime() {
            Ok(runtime) => runtime.block_on(run),
            Err(error) => {
                let _ = acquired.send(Err(error));
            }
        }
    });
    result.recv().context("take the lifecycle Lease")?
}

/// Renews until the Lease is lost. A renewal that failed is tried again for as
/// long as the last good one still counts: a restart of the API server takes
/// seconds, and the Lease outlives it.
async fn keep(api: &Api<Lease>, fence: &LeaseFence) {
    let mut failure = None;
    let mut wait = Duration::from_secs(DURATION_SECONDS / 3);
    while fence.is_owned() {
        let left = fence
            .valid_until()
            .saturating_duration_since(Instant::now());
        tokio::time::sleep(wait.min(left)).await;
        let started = Instant::now();
        let left = fence.valid_until().saturating_duration_since(started);
        if left.is_zero() {
            let error = failure.unwrap_or_else(|| anyhow!("no renewal in time"));
            return fence.lose(&format!("{error:#}"));
        }
        match renew(api, &fence.holder, fence.epoch, REQUEST_TIMEOUT.min(left)).await {
            // An answer after the deadline comes too late: `verify` may have
            // refused work already, and lost is final.
            Ok(()) if Instant::now() < fence.valid_until() => {
                *fence.valid_until.lock().unwrap_or_else(|p| p.into_inner()) =
                    lease_fence_deadline(started);
                if failure.take().is_some() {
                    eprintln!("adm lifecycle renewed its Kubernetes Lease again");
                }
                wait = Duration::from_secs(DURATION_SECONDS / 3);
            }
            Ok(()) => failure = Some(anyhow!("the renewal took too long")),
            Err(NotHeld::Lost(error)) => return fence.lose(&format!("{error:#}")),
            Err(NotHeld::Unanswered(error)) => {
                if failure.is_none() {
                    eprintln!(
                        "adm lifecycle could not renew its Kubernetes Lease, trying again: {error:#}"
                    );
                }
                failure = Some(error);
                wait = RETRY;
            }
        }
    }
}

async fn lease_api(cli: &Cli) -> Result<Api<Lease>> {
    Ok(Api::namespaced(
        crate::cluster::client(cli).await?,
        &cli.lifecycle_namespace,
    ))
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
/// running, then clears the Lease's holder. While the API doesn't answer, the
/// Lease is left to run out, well inside the Pod's 30 s.
pub fn release(cli: &Cli, owner: &str, epoch: u64) -> Result<()> {
    end_children()?;
    crate::cluster::runtime()?.block_on(async {
        let api = lease_api(cli).await?;
        let clear = async {
            loop {
                let lease = api.get(NAME).await?;
                ensure!(
                    holder(&lease) == owner && annotation(&lease, FENCING_TOKEN) == epoch,
                    "another lifecycle holds the Lease"
                );
                let free = stamped(lease, "", epoch);
                match api.replace(NAME, &PostParams::default(), &free).await {
                    // The lifecycle's last renewal, sent just before it stopped.
                    Err(kube::Error::Api(status)) if status.is_conflict() => continue,
                    answer => return answer.map(drop).map_err(anyhow::Error::from),
                }
            }
        };
        tokio::time::timeout(RELEASE_TIMEOUT, clear)
            .await
            .unwrap_or_else(|_| {
                bail!("the Kubernetes API didn't answer within {RELEASE_TIMEOUT:?}")
            })
    })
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
    if Instant::now() >= fence.valid_until() {
        let error = format!(
            "lifecycle service has not renewed its Kubernetes Lease within {DURATION_SECONDS}s minus a {}s margin",
            LEASE_FENCE_MARGIN.as_secs()
        );
        fence.lose(&error);
        return Err(LifecycleOwnershipLost(error).into());
    }
    Ok(())
}
