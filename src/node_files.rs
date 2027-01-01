//! Which node a workspace's files are tied to (ADM-295). Without Longhorn a
//! work volume can sit on one node's own disk. While that node is down the
//! workspace can only wait for it, and `adm list` says so.
//!
//! Only a volume that plainly can't be reached from any other node counts.
//! Longhorn's volumes, and any whose node affinity isn't understood, count as
//! able to move.

use k8s_openapi::api::core::v1::{
    Node, NodeSelectorRequirement, NodeSelectorTerm, PersistentVolume,
};
use kube::ResourceExt;
use std::collections::BTreeMap;

const WORK_CLAIM: &str = "work";
const HOSTNAME: &str = "kubernetes.io/hostname";

/// The namespace and nodes of each workspace whose files no node that `is_up`
/// can reach. A node that has left the cluster is named by its hostname.
pub fn waiting_for_nodes(
    volumes: &[PersistentVolume],
    nodes: &[Node],
    is_up: impl Fn(&Node) -> bool,
) -> BTreeMap<String, Vec<String>> {
    volumes
        .iter()
        .filter_map(|volume| {
            let claim = volume.spec.as_ref()?.claim_ref.as_ref()?;
            if claim.name.as_deref() != Some(WORK_CLAIM) {
                return None;
            }
            Some((
                claim.namespace.clone()?,
                only_reachable_from(volume, nodes, &is_up)?,
            ))
        })
        .collect()
}

fn only_reachable_from(
    volume: &PersistentVolume,
    nodes: &[Node],
    is_up: impl Fn(&Node) -> bool,
) -> Option<Vec<String>> {
    let spec = volume.spec.as_ref()?;
    if spec
        .csi
        .as_ref()
        .is_some_and(|csi| csi.driver == crate::longhorn_storage::LONGHORN_PROVISIONER)
    {
        return None;
    }
    let terms = &spec
        .node_affinity
        .as_ref()?
        .required
        .as_ref()?
        .node_selector_terms;
    let mut names = Vec::new();
    for node in nodes {
        let mut reaches = false;
        for term in terms {
            reaches |= matches(term, node)?;
        }
        if reaches && is_up(node) {
            return None;
        }
        if reaches {
            names.push(node.name_any());
        }
    }
    if names.is_empty() {
        names = terms
            .iter()
            .flat_map(|term| term.match_expressions.iter().flatten())
            .filter(|rule| rule.key == HOSTNAME && rule.operator == "In")
            .flat_map(|rule| rule.values.iter().flatten().cloned())
            .collect();
    }
    names.sort();
    names.dedup();
    (!names.is_empty()).then_some(names)
}

/// `None` when the term says something this doesn't understand.
fn matches(term: &NodeSelectorTerm, node: &Node) -> Option<bool> {
    let labels = term.match_expressions.iter().flatten();
    let fields = term.match_fields.iter().flatten();
    let mut rules = 0;
    let mut all = true;
    for rule in labels {
        let value = node.labels().get(&rule.key).cloned();
        all &= allows(rule, value.as_deref())?;
        rules += 1;
    }
    for rule in fields {
        if rule.key != "metadata.name" {
            return None;
        }
        all &= allows(rule, Some(&node.name_any()))?;
        rules += 1;
    }
    // Kubernetes lets an empty term match no node.
    Some(rules > 0 && all)
}

fn allows(rule: &NodeSelectorRequirement, value: Option<&str>) -> Option<bool> {
    let listed =
        || value.is_some_and(|value| rule.values.iter().flatten().any(|allowed| allowed == value));
    match rule.operator.as_str() {
        "In" => Some(listed()),
        "NotIn" => Some(!listed()),
        "Exists" => Some(value.is_some()),
        "DoesNotExist" => Some(value.is_none()),
        _ => None,
    }
}

pub fn explain(nodes: &[String]) -> String {
    match nodes {
        [node] => format!("waiting for node {node}, which holds its files"),
        _ => format!(
            "waiting for one of the nodes {}, which can reach its files",
            nodes.join(", ")
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    /// Nodes a and b in zone 1, c in zone 2; those named are down.
    fn waits(volume: Value, down: &[&str]) -> Option<Vec<String>> {
        let nodes: Vec<Node> = [("a", "1"), ("b", "1"), ("c", "2")]
            .into_iter()
            .map(|(name, zone)| {
                serde_json::from_value(
                    json!({"metadata":{"name":name,"labels":{HOSTNAME:name,"zone":zone}}}),
                )
                .unwrap()
            })
            .collect();
        let mut volume = volume;
        volume["claimRef"] = json!({"namespace":"adm-ws","name":"work"});
        let volume =
            serde_json::from_value(json!({"metadata":{"name":"pv"},"spec":volume})).unwrap();
        waiting_for_nodes(&[volume], &nodes, |node| {
            !down.contains(&node.name_any().as_str())
        })
        .remove("adm-ws")
    }

    fn on(key: &str, operator: &str, values: &[&str]) -> Value {
        json!({"nodeAffinity":{"required":{"nodeSelectorTerms":[
            {"matchExpressions":[{"key":key,"operator":operator,"values":values}]}]}}})
    }

    #[test]
    fn only_a_volume_that_no_live_node_reaches_waits() {
        let local = on(HOSTNAME, "In", &["a"]);
        assert_eq!(waits(local.clone(), &[]), None);
        assert_eq!(waits(local.clone(), &["b", "c"]), None);
        assert_eq!(waits(local, &["a"]), Some(vec!["a".into()]));
        // A node that is no longer in the cluster.
        assert_eq!(
            waits(on(HOSTNAME, "In", &["gone"]), &[]),
            Some(vec!["gone".into()])
        );
        // A disk any node of its zone can attach.
        let zonal = on("zone", "In", &["1"]);
        assert_eq!(waits(zonal.clone(), &["a"]), None);
        assert_eq!(
            waits(zonal, &["a", "b"]),
            Some(vec!["a".into(), "b".into()])
        );
    }

    #[test]
    fn a_volume_without_a_clear_answer_counts_as_able_to_move() {
        let all = ["a", "b", "c"];
        assert_eq!(waits(json!({}), &all), None);
        assert_eq!(waits(on("cores", "Gt", &["4"]), &all), None);
        let mut longhorn = on(HOSTNAME, "In", &["a"]);
        longhorn["csi"] = json!({"driver":"driver.longhorn.io","volumeHandle":"pv"});
        assert_eq!(waits(longhorn, &["a"]), None);
    }
}
