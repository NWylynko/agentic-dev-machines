//! `adm images` (TASK-171): the cluster image cache (a Docker Hub
//! pull-through registry, `deploy/lifecycle/control-plane.yaml`) and the
//! images each coding workspace's Docker has unpacked on its scratch disk.
//! Each workspace keeps its own unpacked copy; the cache only saves the
//! download. Runs from the client with the operator's kubectl.
use crate::longhorn_storage::{NEEDS_LONGHORN, human_bytes, runs_without_longhorn};
use crate::{Cli, workspaces};
use anyhow::{Context, Result};
use clap::Subcommand;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Subcommand, Debug)]
pub enum ImagesAction {
    /// List the image cache and every image a workspace's Docker holds, with sizes.
    List {
        /// Print the list as JSON.
        #[arg(long)]
        json: bool,
    },
    /// Empty the image cache, or with --workspaces remove the images no
    /// container uses from every workspace's Docker. Prints what it freed.
    Prune {
        /// Prune every coding workspace's Docker instead of the cache.
        #[arg(long)]
        workspaces: bool,
        /// Print the result as JSON.
        #[arg(long)]
        json: bool,
    },
}

pub fn run_images(cli: &Cli, action: &ImagesAction) -> Result<()> {
    match action {
        ImagesAction::List { json } => {
            let listed = list_images(cli)?;
            if *json {
                crate::print_json(&listed)
            } else {
                print_images(&listed);
                Ok(())
            }
        }
        ImagesAction::Prune { workspaces, json } => {
            let pruned = if *workspaces {
                prune_workspace_images(cli)?
            } else {
                empty_image_cache(cli)?
            };
            if *json {
                return crate::print_json(&pruned);
            }
            println!("{}", pruned["message"].as_str().unwrap_or_default());
            Ok(())
        }
    }
}

const ENGINE_HOST: &str = "DOCKER_HOST=unix:///workspace/.adm/docker/docker.sock";

/// One line per image: ID, bytes, and its tags as JSON.
fn engine_images_script() -> String {
    format!(
        "export {ENGINE_HOST}; ids=$(docker image ls -qa --no-trunc | sort -u); [ -z \"$ids\" ] || docker image inspect --format '{{{{.Id}}}} {{{{.Size}}}} {{{{json .RepoTags}}}}' $ids"
    )
}

struct EngineImage {
    id: String,
    bytes: u64,
    tags: Vec<String>,
}

struct CodingWorkspace {
    name: String,
    namespace: String,
    node: String,
}

fn coding_workspaces(cli: &Cli) -> Result<Vec<CodingWorkspace>> {
    Ok(cli
        .request_lifecycle("GET", "/v1/workspaces", None)
        .context("list workspaces")?
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["role"] == "coding" && w["phase"] != "deleted" && w["phase"] != "stopped")
        .filter_map(|w| {
            Some(CodingWorkspace {
                name: w["name"].as_str()?.to_owned(),
                namespace: w["namespace"].as_str()?.to_owned(),
                // The engine must share the workspace Pod's node (podAffinity).
                node: w["runtime_status"]["nodeName"]
                    .as_str()
                    .filter(|node| !node.is_empty())
                    .unwrap_or("?")
                    .to_owned(),
            })
        })
        .collect())
}

fn engine_exec(cli: &Cli, namespace: &str, script: &str) -> Result<Vec<u8>> {
    workspaces::kubectl(
        cli,
        &[
            "exec",
            "-n",
            namespace,
            "deployment/docker",
            "-c",
            "docker",
            "--",
            "sh",
            "-c",
            script,
        ],
        None,
    )
}

fn engine_images(cli: &Cli, namespace: &str) -> Result<Vec<EngineImage>> {
    let output = engine_exec(cli, namespace, &engine_images_script())?;
    String::from_utf8_lossy(&output)
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let mut parts = line.splitn(3, ' ');
            let (Some(id), Some(bytes), Some(tags)) = (parts.next(), parts.next(), parts.next())
            else {
                anyhow::bail!("unexpected docker image line: {line}");
            };
            Ok(EngineImage {
                id: id.to_owned(),
                bytes: bytes
                    .parse()
                    .with_context(|| format!("image size in {line}"))?,
                tags: serde_json::from_str::<Option<Vec<String>>>(tags)
                    .with_context(|| format!("image tags in {line}"))?
                    .unwrap_or_default(),
            })
        })
        .collect()
}

/// The repository a Docker Hub reference is cached under (`postgres:17` →
/// `library/postgres`); `None` for other registries, which the cache never sees.
fn docker_hub_repository(reference: &str) -> Option<String> {
    let name = reference.split('@').next()?;
    let name = match name.rsplit_once(':') {
        Some((name, tag)) if !tag.contains('/') => name,
        _ => name,
    };
    let name = name
        .strip_prefix("docker.io/")
        .or_else(|| name.strip_prefix("index.docker.io/"))
        .unwrap_or(name);
    match name.split_once('/') {
        None => Some(format!("library/{name}")),
        Some((first, _)) if first.contains('.') || first.contains(':') || first == "localhost" => {
            None
        }
        Some(_) => Some(name.to_owned()),
    }
}

fn cache_repositories(cli: &Cli) -> Result<Vec<String>> {
    let path = format!(
        "/api/v1/namespaces/{}/services/{}:5000/proxy/v2/_catalog",
        cli.lifecycle_namespace,
        workspaces::IMAGE_CACHE_NAME
    );
    let catalog: Value =
        serde_json::from_slice(&workspaces::kubectl(cli, &["get", "--raw", &path], None)?)
            .context("decode the image cache's catalog")?;
    Ok(catalog["repositories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r.as_str().map(str::to_owned))
        .collect())
}

pub fn list_images(cli: &Cli) -> Result<Value> {
    let repositories = cache_repositories(cli).context("read the image cache")?;
    let without_longhorn = runs_without_longhorn(cli);
    let disk = if without_longhorn {
        None
    } else {
        crate::storage_report::image_cache_disk(cli)?
    };
    let mut images: BTreeMap<String, (u64, Vec<Value>)> = BTreeMap::new();
    let mut errors = Vec::new();
    for workspace in coding_workspaces(cli)? {
        match engine_images(cli, &workspace.namespace) {
            Ok(found) => {
                for image in found {
                    let names = if image.tags.is_empty() {
                        vec![format!(
                            "<untagged {}>",
                            image
                                .id
                                .trim_start_matches("sha256:")
                                .get(..12)
                                .unwrap_or(&image.id)
                        )]
                    } else {
                        image.tags
                    };
                    for name in names {
                        let entry = images.entry(name).or_insert((image.bytes, Vec::new()));
                        entry
                            .1
                            .push(json!({"name":workspace.name,"node":workspace.node}));
                    }
                }
            }
            Err(error) => {
                errors.push(json!({"workspace":workspace.name,"error":format!("{error:#}")}))
            }
        }
    }
    let mut rows: Vec<Value> = images
        .into_iter()
        .map(|(image, (bytes, holders))| {
            let cached = docker_hub_repository(&image).is_some_and(|r| repositories.contains(&r));
            json!({"image":image,"bytes":bytes,"cached":cached,"workspaces":holders})
        })
        .collect();
    rows.sort_by(|a, b| {
        b["bytes"]
            .as_u64()
            .cmp(&a["bytes"].as_u64())
            .then_with(|| a["image"].as_str().cmp(&b["image"].as_str()))
    });
    let mut listed = json!({
        "cache": {
            "bytes": disk.as_ref().map(|(bytes, _)| *bytes),
            "nodes": disk.map(|(_, nodes)| nodes).unwrap_or_default(),
            "repositories": repositories,
        },
        "images": rows,
        "errors": errors,
    });
    if without_longhorn {
        listed["cache"]["diskUnavailable"] = json!(NEEDS_LONGHORN);
    }
    Ok(listed)
}

fn print_images(listed: &Value) {
    let cache = &listed["cache"];
    let nodes: Vec<&str> = cache["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let place = if cache["diskUnavailable"].is_string() {
        "size unknown without Longhorn".to_owned()
    } else {
        format!(
            "{} on {}",
            cache["bytes"]
                .as_u64()
                .map(human_bytes)
                .unwrap_or_else(|| "size unknown".to_owned()),
            if nodes.is_empty() {
                "no node yet".to_owned()
            } else {
                nodes.join(", ")
            }
        )
    };
    println!(
        "Image cache: {place}, {} repositories (adm images prune empties it)",
        cache["repositories"].as_array().map_or(0, Vec::len),
    );
    println!(
        "Images in workspaces (adm images prune --workspaces removes those no container uses):"
    );
    let images = listed["images"].as_array().cloned().unwrap_or_default();
    if images.is_empty() {
        println!("  none");
    }
    for image in images {
        let holders: Vec<String> = image["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|w| {
                format!(
                    "{} ({})",
                    w["name"].as_str().unwrap_or("?"),
                    w["node"].as_str().unwrap_or("?")
                )
            })
            .collect();
        println!(
            "  {}  {}  {}  {}",
            image["image"].as_str().unwrap_or("?"),
            human_bytes(image["bytes"].as_u64().unwrap_or(0)),
            if image["cached"] == true {
                "cached"
            } else {
                "-"
            },
            holders.join(", ")
        );
    }
    for error in listed["errors"].as_array().into_iter().flatten() {
        println!(
            "Warning: could not read {}'s Docker: {}",
            error["workspace"].as_str().unwrap_or("?"),
            error["error"].as_str().unwrap_or("")
        );
    }
}

/// Replaces the cache's Pod: its disk is deleted with it and the new Pod
/// starts empty. While no cache Pod is ready, Docker itself pulls straight
/// from Docker Hub (its mirror handling, not ours).
fn empty_image_cache(cli: &Cli) -> Result<Value> {
    let without_longhorn = runs_without_longhorn(cli);
    let before = if without_longhorn {
        None
    } else {
        crate::storage_report::image_cache_disk(cli)?.map(|(bytes, _)| bytes)
    };
    workspaces::kubectl(
        cli,
        &[
            "-n",
            &cli.lifecycle_namespace,
            "delete",
            "pod",
            "-l",
            &format!("app.kubernetes.io/name={}", workspaces::IMAGE_CACHE_NAME),
            "--wait=true",
        ],
        None,
    )
    .context("replace the image cache's Pod")?;
    if without_longhorn {
        return Ok(
            json!({"freedBytes":null,"diskUnavailable":NEEDS_LONGHORN,"message":"Emptied the image cache. It refills as workspaces pull."}),
        );
    }
    let freed = before.unwrap_or(0);
    Ok(
        json!({"freedBytes":freed,"message":format!("Emptied the image cache: freed {}. It refills as workspaces pull.", human_bytes(freed))}),
    )
}

/// `docker image prune -a` in every coding workspace's engine. Freed bytes are
/// the sizes of the images that are gone afterwards.
fn prune_workspace_images(cli: &Cli) -> Result<Value> {
    let mut results = Vec::new();
    let mut total = 0;
    for workspace in coding_workspaces(cli)? {
        let measured = engine_images(cli, &workspace.namespace).and_then(|before| {
            engine_exec(
                cli,
                &workspace.namespace,
                &format!("export {ENGINE_HOST}; docker image prune -a -f"),
            )?;
            let after = engine_images(cli, &workspace.namespace)?;
            Ok(before
                .iter()
                .filter(|image| !after.iter().any(|kept| kept.id == image.id))
                .map(|image| image.bytes)
                .sum::<u64>())
        });
        match measured {
            Ok(freed) => {
                total += freed;
                results.push(json!({"workspace":workspace.name,"freedBytes":freed}));
            }
            Err(error) => {
                results.push(json!({"workspace":workspace.name,"error":format!("{error:#}")}))
            }
        }
    }
    let mut message = results
        .iter()
        .map(|r| match r["error"].as_str() {
            Some(error) => format!(
                "  {}: failed: {error}",
                r["workspace"].as_str().unwrap_or("?")
            ),
            None => format!(
                "  {}: freed {}",
                r["workspace"].as_str().unwrap_or("?"),
                human_bytes(r["freedBytes"].as_u64().unwrap_or(0))
            ),
        })
        .collect::<Vec<_>>();
    message.insert(
        0,
        format!(
            "Removed unused images from workspaces' Docker: freed {}",
            human_bytes(total)
        ),
    );
    Ok(json!({"freedBytes":total,"workspaces":results,"message":message.join("\n")}))
}
