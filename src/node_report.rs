//! `adm nodes` (ADM-173): each node's CPU and memory, what is used now, and
//! what ADM's workspaces reserve and may use at most. It only reads, through
//! kubectl `get`.
//!
//! Nodes, sums and "overcommitted" come from [`workspace_size`], which also
//! makes the warnings of `adm create` and `adm resize`, so they never
//! disagree.
use crate::Cli;
use crate::workspace_size::{self, Node, Resource, quantity};
use crate::workspaces::kubectl;
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::collections::HashMap;

const NO_METRICS: &str = "metrics unavailable";

/// What a node uses now: all of it, not only ADM.
struct Usage {
    cpu: f64,
    memory: f64,
}

impl Usage {
    fn of(&self, resource: Resource) -> f64 {
        match resource {
            Resource::Cpu => self.cpu,
            Resource::Memory => self.memory,
        }
    }
}

/// Current use by node, from metrics-server.
fn read_usage(cli: &Cli) -> Result<HashMap<String, Usage>> {
    let metrics: Value = serde_json::from_slice(&kubectl(
        cli,
        &["get", "nodes.metrics.k8s.io", "-o", "json"],
        None,
    )?)
    .context("decode node metrics")?;
    Ok(metrics["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|node| {
            Some((
                node["metadata"]["name"].as_str()?.to_owned(),
                Usage {
                    cpu: quantity(&node["usage"]["cpu"]),
                    memory: quantity(&node["usage"]["memory"]),
                },
            ))
        })
        .collect())
}

pub fn run(cli: &Cli, as_json: bool) -> Result<()> {
    let nodes = workspace_size::read_all_nodes(cli)?;
    let (usage, metrics_error) = match read_usage(cli) {
        Ok(usage) => (usage, None),
        Err(error) => (HashMap::new(), Some(format!("{error:#}"))),
    };
    let warnings = overcommitted(&nodes);
    if as_json {
        return crate::print_json(&json!({
            "nodes": nodes
                .iter()
                .map(|node| node_json(node, usage.get(&node.name)))
                .collect::<Vec<_>>(),
            "metricsError": metrics_error,
            "warnings": warnings,
        }));
    }
    print_table(&nodes, &usage);
    if let Some(error) = metrics_error {
        println!("Current use is unavailable: {error}");
    }
    for warning in warnings {
        println!("Warning: {warning}");
    }
    Ok(())
}

/// Cores and bytes. `used` is null without metrics.
fn node_json(node: &Node, usage: Option<&Usage>) -> Value {
    let amounts = |resource: Resource| {
        json!({
            "capacity": resource.capacity(node),
            "allocatable": resource.allocatable(node),
            "used": usage.map(|usage| usage.of(resource)),
            "requested": resource.requested(node),
            "limits": resource.committed(node),
            "overcommitted": resource.overcommits(node, resource.committed(node)),
        })
    };
    json!({
        "node": node.name,
        "problem": node.unusable,
        "workspaces": node.workspaces,
        "memory": amounts(Resource::Memory),
        "cpu": amounts(Resource::Cpu),
    })
}

fn overcommitted(nodes: &[Node]) -> Vec<String> {
    let mut warnings = Vec::new();
    for node in nodes {
        for resource in [Resource::Memory, Resource::Cpu] {
            let committed = resource.committed(node);
            if !resource.overcommits(node, committed) {
                continue;
            }
            warnings.push(format!(
                "{} is overcommitted: its {} limits add up to {}, and it has {} allocatable. {}",
                node.name,
                resource.key(),
                resource.show(committed),
                resource.show(resource.allocatable(node)),
                match resource {
                    Resource::Memory =>
                        "If its workspaces use that much at once, some are killed; adm resize or adm destroy makes room",
                    Resource::Cpu => "If its workspaces use that much at once, they slow down",
                }
            ));
        }
    }
    warnings
}

fn print_table(nodes: &[Node], usage: &HashMap<String, Usage>) {
    if nodes.is_empty() {
        println!("The cluster reports no nodes");
        return;
    }
    let mut rows = vec![
        [
            "NODE",
            "WORKSPACES",
            "",
            "CAPACITY",
            "ALLOCATABLE",
            "USED",
            "REQUESTED",
            "LIMITS",
        ]
        .map(str::to_owned),
    ];
    for node in nodes {
        for resource in [Resource::Memory, Resource::Cpu] {
            let first = resource == Resource::Memory;
            rows.push([
                match node.unusable {
                    _ if !first => String::new(),
                    Some(problem) => format!("{} ({problem})", node.name),
                    None => node.name.clone(),
                },
                if first {
                    node.workspaces.to_string()
                } else {
                    String::new()
                },
                resource.key().to_owned(),
                resource.show(resource.capacity(node)),
                resource.show(resource.allocatable(node)),
                usage
                    .get(&node.name)
                    .map_or(NO_METRICS.to_owned(), |usage| {
                        resource.show(usage.of(resource))
                    }),
                resource.show(resource.requested(node)),
                resource.show(resource.committed(node)),
            ]);
        }
    }
    let widths: Vec<usize> = (0..rows[0].len())
        .map(|column| rows.iter().map(|row| row[column].len()).max().unwrap_or(0))
        .collect();
    for row in &rows {
        let line: Vec<String> = row
            .iter()
            .zip(&widths)
            .map(|(cell, width)| format!("{cell:<width$}"))
            .collect();
        println!("{}", line.join("  ").trim_end());
    }
    println!(
        "USED is everything on the node. REQUESTED and LIMITS are what ADM's workspaces reserve and may use at most, Docker engines and /repos included."
    );
}
