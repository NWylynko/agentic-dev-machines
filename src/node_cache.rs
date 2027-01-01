//! The shared per-node cache folder (TASK-176). Coding workspaces on a node
//! share one host folder, mounted at [`NODE_CACHE_MOUNT`], for the language
//! caches that are filed by content and written atomically: Go's build and
//! module caches, Cargo's registry and git checkouts, npm's cache and pnpm's
//! store, whose packages pnpm copies into `node_modules` (ADM-106). The image's ENV points them there (`image/Dockerfile`); the Pod sets nothing,
//! so a project image that chose its own location keeps it, and `adm status`
//! and `adm doctor` warn when that location is on the replicated work volume.
//! Bots never get the folder.
//!
//! `adm node-cache-serve` (DaemonSet `adm-node-cache`, one per node) keeps the
//! folder under one cap, deleting the least recently used entries first.

use crate::Cli;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

/// Where the folder is mounted in the dev container (and the sweep's own Pod).
pub const NODE_CACHE_MOUNT: &str = "/var/lib/adm-node-cache";
/// The folder on each node.
pub const NODE_CACHE_HOST_PATH: &str = "/var/lib/adm/node-cache";
/// The cap when `ADM_NODE_CACHE_CAP` is unset. The DaemonSet sets the same
/// value in `deploy/lifecycle/control-plane.yaml`: change it there.
const DEFAULT_CAP: &str = "20Gi";
/// An entry used this recently is never deleted, even past the cap. Use is
/// read from files' atime and mtime; under the usual `relatime` mount a read moves
/// atime at least once a day, so a day guarantees an entry being read right
/// now looks used. Go also moves a build cache entry's mtime on use.
const GRACE_SECONDS: i64 = 24 * 3600;
const DEFAULT_INTERVAL_SECONDS: u64 = 300;

/// The pod volume coding workspaces mount the folder from.
pub fn host_volume() -> Value {
    json!({"name":"node-cache","hostPath":{"path":NODE_CACHE_HOST_PATH,"type":"DirectoryOrCreate"}})
}

pub fn mount() -> Value {
    json!({"name":"node-cache","mountPath":NODE_CACHE_MOUNT})
}

/// A bot's /var/lib/adm-node-cache is a folder on its own scratch disk, so the
/// image's cache paths work there too without sharing anything.
pub fn bot_mount() -> Value {
    json!({"name":"scratch","mountPath":NODE_CACHE_MOUNT,"subPath":"node-cache"})
}

pub fn serve(root: &Path, once: bool) -> Result<()> {
    let cap = match std::env::var("ADM_NODE_CACHE_CAP") {
        Ok(value) if !value.trim().is_empty() => parse_size(&value)?,
        _ => parse_size(DEFAULT_CAP)?,
    };
    let interval = match std::env::var("ADM_NODE_CACHE_INTERVAL_SECONDS") {
        Ok(value) if !value.trim().is_empty() => value
            .trim()
            .parse::<u64>()
            .context("ADM_NODE_CACHE_INTERVAL_SECONDS must be a whole number of seconds")?,
        _ => DEFAULT_INTERVAL_SECONDS,
    };
    if once {
        return sweep_and_log(root, cap);
    }
    eprintln!(
        "adm node-cache: keeping {} under {} every {interval}s, never deleting an entry used within the last 24h",
        root.display(),
        human(cap)
    );
    loop {
        if let Err(error) = sweep_and_log(root, cap) {
            eprintln!("adm node-cache: sweep failed: {error:#}");
        }
        thread::sleep(Duration::from_secs(interval.max(1)));
    }
}

fn sweep_and_log(root: &Path, cap: u64) -> Result<()> {
    let now = crate::workspaces::now() as i64;
    let sweep = sweep(root, cap, now)?;
    if sweep.evicted > 0 {
        eprintln!(
            "adm node-cache: evicted {} {} ({}), least recently used first; {} of {} cap",
            sweep.evicted,
            if sweep.evicted == 1 {
                "entry"
            } else {
                "entries"
            },
            human(sweep.evicted_bytes),
            human(sweep.total),
            human(cap)
        );
    }
    if sweep.total > cap {
        eprintln!(
            "adm node-cache: {} over the cap ({} of {}): every remaining entry was used within the last 24h",
            human(sweep.total - cap),
            human(sweep.total),
            human(cap)
        );
    }
    Ok(())
}

#[derive(Debug, Default)]
struct Sweep {
    total: u64,
    evicted: usize,
    evicted_bytes: u64,
}

/// One thing that is deleted whole: a file, an extracted module or crate, or
/// a module version's download files.
#[derive(Debug, Default)]
struct Entry {
    paths: Vec<PathBuf>,
    bytes: u64,
    last_used: i64,
}

fn sweep(root: &Path, cap: u64, now: i64) -> Result<Sweep> {
    if !root.is_dir() {
        return Ok(Sweep::default());
    }
    if mounted_noatime(root)? {
        bail!(
            "{} is on a filesystem mounted noatime, so it cannot tell which entries are in use; nothing is evicted",
            root.display()
        );
    }
    let mut total = 0;
    let mut entries = Vec::new();
    walk(root, root, &mut total, &mut entries);
    let mut sweep = Sweep {
        total,
        ..Sweep::default()
    };
    if total <= cap {
        return Ok(sweep);
    }
    entries.sort_unstable_by_key(|entry| entry.last_used);
    for entry in entries {
        if sweep.total <= cap || entry.last_used > now - GRACE_SECONDS {
            break;
        }
        let mut removed = true;
        for path in &entry.paths {
            if let Err(error) = remove(path) {
                eprintln!(
                    "adm node-cache: could not delete {}: {error:#}",
                    path.display()
                );
                removed = false;
            }
        }
        if removed {
            sweep.total = sweep.total.saturating_sub(entry.bytes);
            sweep.evicted += 1;
            sweep.evicted_bytes += entry.bytes;
        }
    }
    Ok(sweep)
}

/// The sweep only runs in-cluster, on Linux; elsewhere (the macOS client)
/// there is no `ST_NOATIME`, and nothing to sweep.
#[cfg(not(target_os = "linux"))]
fn mounted_noatime(_root: &Path) -> Result<bool> {
    Ok(false)
}

#[cfg(target_os = "linux")]
fn mounted_noatime(root: &Path) -> Result<bool> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(root.as_os_str().as_bytes())?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: path is NUL-terminated and stat is a valid out pointer.
    if unsafe { libc::statvfs(path.as_ptr(), &mut stat) } != 0 {
        return Err(std::io::Error::last_os_error()).context("statvfs the node cache");
    }
    Ok(stat.f_flag & libc::ST_NOATIME != 0)
}

/// A folder counts by mtime only: listing one moves its atime, and this
/// sweep lists every folder each time it runs (ADM-194).
fn used(metadata: &fs::Metadata) -> i64 {
    if metadata.is_dir() {
        metadata.mtime()
    } else {
        metadata.atime().max(metadata.mtime())
    }
}

fn allocated(metadata: &fs::Metadata) -> u64 {
    metadata.blocks() * 512
}

/// Adds every file's and folder's allocated bytes to `total` and files each
/// deletable thing under one entry. Files may vanish mid-walk (Go trims its
/// own cache), so anything unreadable is skipped. A full cache has about a
/// million files, so an entry keeps its path once and nothing more (ADM-106).
fn walk(root: &Path, dir: &Path, total: &mut u64, entries: &mut Vec<Entry>) {
    // A module version's .zip, .info, .mod and .ziphash go together.
    let mut versions: HashMap<String, Entry> = HashMap::new();
    let Ok(listing) = fs::read_dir(dir) else {
        return;
    };
    for item in listing.flatten() {
        let path = item.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        let relative: Vec<String> = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .components()
            .map(|part| part.as_os_str().to_string_lossy().into_owned())
            .collect();
        if metadata.is_dir() {
            if is_whole_entry(&relative) {
                let mut entry = Entry {
                    paths: vec![path.clone()],
                    ..Entry::default()
                };
                measure(&path, &metadata, &mut entry);
                *total += entry.bytes;
                entries.push(entry);
            } else {
                *total += allocated(&metadata);
                walk(root, &path, total, entries);
            }
            continue;
        }
        *total += allocated(&metadata);
        let name = relative.last().map(String::as_str).unwrap_or_default();
        if is_kept(name) {
            continue;
        }
        if relative.len() >= 2 && relative[relative.len() - 2] == "@v" {
            let entry = versions.entry(module_version(name)).or_default();
            entry.paths.push(path);
            entry.bytes += allocated(&metadata);
            entry.last_used = entry.last_used.max(used(&metadata));
        } else {
            entries.push(Entry {
                paths: vec![path],
                bytes: allocated(&metadata),
                last_used: used(&metadata),
            });
        }
    }
    entries.extend(versions.into_values());
}

fn measure(path: &Path, metadata: &fs::Metadata, entry: &mut Entry) {
    entry.bytes += allocated(metadata);
    entry.last_used = entry.last_used.max(used(metadata));
    if metadata.is_dir()
        && let Ok(listing) = fs::read_dir(path)
    {
        for item in listing.flatten() {
            if let Ok(child) = fs::symlink_metadata(item.path()) {
                measure(&item.path(), &child, entry);
            }
        }
    }
}

/// Folders deleted whole, never file by file: an extracted Go module
/// (`go-mod/PATH@VERSION`) or VCS checkout, an unpacked crate, a Cargo git
/// database or checkout, a package installed in pnpm's store. A half-deleted one would look complete to its tool.
fn is_whole_entry(relative: &[String]) -> bool {
    let parts: Vec<&str> = relative.iter().map(String::as_str).collect();
    match parts.as_slice() {
        ["go-mod", "cache", "vcs", _] => true,
        ["go-mod", "cache", ..] => false,
        ["go-mod", .., last] => last.contains('@'),
        ["cargo", "registry", "src", _, _] => true,
        ["cargo", "git", "db", _] => true,
        ["cargo", "git", "checkouts", _, _] => true,
        // A package that pnpm installed in its store (SCOPE/NAME/VERSION/HASH), such as
        // the pnpm version that a project pins.
        ["pnpm", _, "links", _, _, _, _] => true,
        _ => false,
    }
}

/// Never deleted: lock files (another Pod may hold one) and the caches' own
/// bookkeeping, such as pnpm's index, a database that another Pod may have open.
/// All are small. pnpm downloads a package again when the index names a file that is gone.
fn is_kept(name: &str) -> bool {
    name.ends_with(".lock")
        || name.starts_with(".package-cache")
        || name.starts_with(".global-cache")
        || name.starts_with("index.db")
        || matches!(
            name,
            "README" | "trim.txt" | "testexpire.txt" | "CACHEDIR.TAG"
        )
}

fn module_version(name: &str) -> String {
    let mut stem = name;
    while let Some(rest) = [".zip", ".ziphash", ".info", ".mod", ".partial", ".tmp"]
        .iter()
        .find_map(|suffix| stem.strip_suffix(suffix))
    {
        stem = rest;
    }
    format!("{stem}.*")
}

/// Go leaves extracted modules read-only; the owner may make them writable.
fn remove(path: &Path) -> Result<()> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_dir() {
        return match fs::remove_file(path) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        };
    }
    make_writable(path);
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

fn make_writable(dir: &Path) {
    if let Ok(metadata) = fs::symlink_metadata(dir)
        && metadata.is_dir()
    {
        let mode = metadata.permissions().mode();
        if mode & 0o700 != 0o700 {
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode | 0o700));
        }
        if let Ok(listing) = fs::read_dir(dir) {
            for item in listing.flatten() {
                make_writable(&item.path());
            }
        }
    }
}

/// Sizes as Kubernetes writes them (`30Gi`, `512Mi`, `64Ki`) or plain bytes.
pub fn parse_size(value: &str) -> Result<u64> {
    let value = value.trim();
    let (number, unit) = value
        .find(|c: char| !c.is_ascii_digit())
        .map_or((value, ""), |at| value.split_at(at));
    let multiplier: u64 = match unit {
        "" => 1,
        "Ki" => 1 << 10,
        "Mi" => 1 << 20,
        "Gi" => 1 << 30,
        "Ti" => 1 << 40,
        _ => bail!("node cache cap {value:?} must be bytes or end in Ki, Mi, Gi or Ti"),
    };
    let number: u64 = number
        .parse()
        .with_context(|| format!("node cache cap {value:?} must start with a whole number"))?;
    number
        .checked_mul(multiplier)
        .with_context(|| format!("node cache cap {value:?} is too large"))
}

fn human(bytes: u64) -> String {
    crate::longhorn_storage::human_bytes(bytes)
}

/// Where each shared cache really is in a workspace's dev container, from
/// the environment agent shells get (image ENV plus Pod env), with each
/// tool's own default when unset. Cargo has no setting for its registry, so
/// it is `$CARGO_HOME/registry`, followed if ADM linked it.
const CACHE_PLACEMENT_SCRIPT: &str = r#"h=${HOME:-/home/node}
printf 'GOCACHE\t%s\n' "${GOCACHE:-${XDG_CACHE_HOME:-$h/.cache}/go-build}"
g=${GOPATH:-$h/go}
printf 'GOMODCACHE\t%s\n' "${GOMODCACHE:-${g%%:*}/pkg/mod}"
printf 'npm cache\t%s\n' "${npm_config_cache:-${NPM_CONFIG_CACHE:-$h/.npm}}"
printf 'pnpm store\t%s\n' "${pnpm_config_store_dir:-${XDG_DATA_HOME:-$h/.local/share}/pnpm/store}"
r=${CARGO_HOME:-$h/.cargo}/registry
if [ -L "$r" ]; then r=$(readlink "$r"); fi
printf 'Cargo registry\t%s\n' "$r""#;

/// What to set in an image to move each cache onto the shared folder.
fn shared_location(name: &str) -> &'static str {
    match name {
        "GOCACHE" => "set GOCACHE=/var/lib/adm-node-cache/go-build",
        "GOMODCACHE" => "set GOMODCACHE=/var/lib/adm-node-cache/go-mod",
        "npm cache" => "set npm_config_cache=/var/lib/adm-node-cache/npm",
        "pnpm store" => "set pnpm_config_store_dir=/var/lib/adm-node-cache/pnpm",
        _ => {
            "leave CARGO_HOME unset or under /var/lib/adm-scratch, and ADM links its registry and git folders into /var/lib/adm-node-cache/cargo"
        }
    }
}

fn placement(path: &str) -> &'static str {
    let under = |root: &str| path == root || path.starts_with(&format!("{root}/"));
    if under(NODE_CACHE_MOUNT) {
        "shared"
    } else if under("/workspace") || under("/home/node") {
        "replicated"
    } else {
        "local"
    }
}

/// Each shared cache's path and placement (`shared`, `replicated` or
/// `local`) in a coding workspace's dev container.
pub fn cache_placement(cli: &Cli, namespace: &str, role: &str) -> Result<Value> {
    let output = crate::workspaces::kubectl(
        cli,
        &[
            "exec",
            "-n",
            namespace,
            "deployment/workspace",
            "-c",
            crate::workspaces::workspace_container_name(role),
            "--",
            "sh",
            "-c",
            CACHE_PLACEMENT_SCRIPT,
        ],
        None,
    )
    .context("read the cache locations in the workspace container")?;
    Ok(Value::Array(
        String::from_utf8_lossy(&output)
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .map(|(name, path)| json!({"name":name,"path":path,"placement":placement(path)}))
            .collect(),
    ))
}

/// One line per cache on the replicated work volume.
pub fn replicated_cache_lines(caches: &Value) -> Vec<String> {
    caches
        .as_array()
        .into_iter()
        .flatten()
        .filter(|cache| cache["placement"] == "replicated")
        .map(|cache| {
            let name = cache["name"].as_str().unwrap_or_default();
            format!(
                "{name} is {}, on the replicated work volume: up to 3 copies of a cache that can be rebuilt, shared with no other workspace; {} in the image (docs/custom-images.md)",
                cache["path"].as_str().unwrap_or_default(),
                shared_location(name)
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_parse_like_kubernetes_quantities() {
        assert_eq!(parse_size("30Gi").unwrap(), 30 << 30);
        assert_eq!(parse_size("512Ki").unwrap(), 512 << 10);
        assert_eq!(parse_size("1234").unwrap(), 1234);
        assert!(parse_size("30GB").is_err());
        assert!(parse_size("Gi").is_err());
    }

    #[test]
    fn whole_entries_are_extracted_modules_crates_and_checkouts() {
        let parts = |path: &str| path.split('/').map(str::to_owned).collect::<Vec<_>>();
        assert!(is_whole_entry(&parts("go-mod/github.com/x/y@v1.2.3")));
        assert!(!is_whole_entry(&parts("go-mod/github.com/x")));
        assert!(!is_whole_entry(&parts(
            "go-mod/cache/download/github.com/x/y/@v"
        )));
        assert!(is_whole_entry(&parts("go-mod/cache/vcs/abc123")));
        assert!(is_whole_entry(&parts(
            "cargo/registry/src/index.crates.io-1949cf8c6b5b557f/itoa-1.0.11"
        )));
        assert!(!is_whole_entry(&parts(
            "cargo/registry/cache/index.crates.io-1949cf8c6b5b557f"
        )));
        assert!(is_whole_entry(&parts(
            "cargo/git/checkouts/repo-abc/1a2b3c"
        )));
        assert!(is_whole_entry(&parts(
            "pnpm/v11/links/@/alpha/1.0.0/04056f"
        )));
        assert!(!is_whole_entry(&parts("pnpm/v11/links/@/alpha/1.0.0")));
        assert!(!is_whole_entry(&parts("pnpm/v11/files/ab")));
        assert_eq!(module_version("v1.2.3.zip"), "v1.2.3.*");
        assert_eq!(module_version("v1.2.3.ziphash"), "v1.2.3.*");
        assert_eq!(module_version("v0.0.0-2024.mod"), "v0.0.0-2024.*");
    }

    #[test]
    fn placement_follows_the_folder() {
        assert_eq!(placement("/var/lib/adm-node-cache/go-build"), "shared");
        assert_eq!(placement("/workspace/.adm/go-build-cache"), "replicated");
        assert_eq!(placement("/home/node/.npm"), "replicated");
        assert_eq!(placement("/var/lib/adm-scratch/cache/npm"), "local");
        assert_eq!(placement("/workspacefoo"), "local");
    }
}
