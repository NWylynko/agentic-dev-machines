//! What a workspace may reach over the network (ADM-161): its own cluster
//! services (`workspaces::isolation_policy`) and the public internet. Every
//! private range, and every node, Pod and Service address of this cluster, is
//! closed. The owner opens two things, both as installation settings:
//!
//! - `egress-allowed-cidrs`: ranges every workspace may reach. An address of
//!   the cluster itself inside such a range stays closed.
//! - `kubernetes-api-workspaces`: the workspaces that may reach the Kubernetes
//!   API, at its address and port only. Kept as immutable IDs, so a new
//!   workspace under an old name gets nothing. Only the operator can change a
//!   setting, so no agent or bot can give itself the access.
//!
//! The cluster's addresses come from the Kubernetes API, with no defaults:
//! Service ranges from the ServiceCIDR objects (Kubernetes 1.33 or newer), Pod
//! ranges from every node's `spec.podCIDRs`, node addresses from every node's
//! status, the API's own from Service and EndpointSlice `default/kubernetes`.
//! `adm setup` and `adm update` check them before they change anything
//! (`preflight`). A network plugin may ignore `spec.podCIDRs`, so that check
//! also looks at the addresses Pods really have.
//!
//! The lifecycle reads them again for each manifest, and watches the nodes and
//! the API's endpoints, so a new node's address is closed as soon as it joins.
//!
//! Workspaces from before ADM-161 keep their old policy until `adm update` has
//! asked which of them use the Kubernetes API and calls `APPLY_ROUTE`: nothing
//! else changes their policy, so none loses that access by surprise.

use crate::Cli;
use crate::cluster::{READ_LIMIT, ask, follow, watch_length};
use crate::lifecycle::WORKSPACE_PODS;
use crate::lifecycle_http::{Answer, Api, Call, operator};
use crate::workspaces::{
    Workspace, WorkspaceStore, browser_isolation_policy, isolation_policy, kubectl,
};
use anyhow::{Context, Result, bail, ensure};
use axum::{Router, http::Method};
use futures_util::future::try_join4;
use k8s_openapi::api::{
    core::v1::{Node, Service},
    discovery::v1::EndpointSlice,
    networking::v1::{NetworkPolicy, ServiceCIDR},
};
use kube::{Api as Cluster, Client, api::ListParams};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fmt,
    net::Ipv4Addr,
    sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard},
    thread,
    time::{Duration, Instant},
};

pub const ALLOWED_CIDRS: &str = "egress-allowed-cidrs";
pub const KUBERNETES_API_WORKSPACES: &str = "kubernetes-api-workspaces";
/// The owner's answer for the one update that moves existing workspaces. An
/// environment variable, so it also gets through an older client's `adm update`.
pub const KUBERNETES_API_ANSWER: &str = "ADM_KUBERNETES_API_WORKSPACES";
const APPLY_ROUTE: &str = "/v1/workspace-egress/apply";
const ISOLATION_POLICY: &str = "workspace-isolation";

/// RFC 1918, CGNAT and link-local.
const PRIVATE_RANGES: [Cidr; 5] = [
    Cidr::new([10, 0, 0, 0], 8),
    Cidr::new([172, 16, 0, 0], 12),
    Cidr::new([192, 168, 0, 0], 16),
    Cidr::new([100, 64, 0, 0], 10),
    Cidr::new([169, 254, 0, 0], 16),
];

/// An IPv4 range. Workspaces have no IPv6 egress at all: no rule allows it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Cidr {
    network: u32,
    prefix: u8,
}

impl Cidr {
    const fn new([a, b, c, d]: [u8; 4], prefix: u8) -> Self {
        Self {
            network: u32::from_be_bytes([a, b, c, d]),
            prefix,
        }
    }

    fn address(address: Ipv4Addr) -> Self {
        Self {
            network: address.into(),
            prefix: 32,
        }
    }

    fn mask(self) -> u32 {
        u32::MAX
            .checked_shl(32 - u32::from(self.prefix))
            .unwrap_or(0)
    }

    fn contains(self, other: Self) -> bool {
        self.prefix <= other.prefix && other.network & self.mask() == self.network
    }

    fn parse(text: &str) -> Result<Self> {
        let range = text
            .split_once('/')
            .and_then(|(address, prefix)| {
                Some(Self {
                    network: address.parse::<Ipv4Addr>().ok()?.into(),
                    prefix: prefix.parse().ok().filter(|prefix| *prefix <= 32)?,
                })
            })
            .with_context(|| {
                format!("{text:?} is not an IPv4 range such as 192.168.1.0/24 or 192.168.1.20/32")
            })?;
        let network = Self {
            network: range.network & range.mask(),
            ..range
        };
        ensure!(
            network == range,
            "{text} has address bits set after its /{}; write {network}",
            range.prefix
        );
        Ok(range)
    }
}

impl fmt::Display for Cidr {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        write!(
            formatter,
            "{}/{}",
            Ipv4Addr::from(self.network),
            self.prefix
        )
    }
}

/// Sorted, without a range that another one already covers.
fn collapsed(ranges: impl IntoIterator<Item = Cidr>) -> Vec<Cidr> {
    let ranges = ranges.into_iter().collect::<BTreeSet<_>>();
    ranges
        .iter()
        .filter(|range| {
            !ranges
                .iter()
                .any(|other| other != *range && other.contains(**range))
        })
        .copied()
        .collect()
}

fn listed(ranges: &[Cidr]) -> String {
    ranges
        .iter()
        .map(Cidr::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

fn parse_ranges(value: &str) -> Result<Vec<Cidr>> {
    value
        .split(',')
        .map(|range| Cidr::parse(range.trim()))
        .collect()
}

fn list(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

/// The IPv4 ones of a list of ranges; an IPv6 one needs no rule.
fn ipv4_ranges(value: &Value) -> Result<Vec<Cidr>> {
    list(value)
        .filter_map(Value::as_str)
        .filter(|range| !range.contains(':'))
        .map(Cidr::parse)
        .collect()
}

/// The cluster's own addresses.
pub(crate) struct ClusterNetwork {
    nodes: Vec<Cidr>,
    pods: Vec<Cidr>,
    services: Vec<Cidr>,
    /// Address and port of the Kubernetes API: its Service, and the endpoints
    /// behind it. Which of the two a network plugin compares with a policy
    /// depends on whether it looks before or after the Service's translation.
    api: BTreeSet<(Ipv4Addr, u16)>,
    nodes_without_pod_range: Vec<String>,
}

fn api_endpoints(client: Client) -> Cluster<EndpointSlice> {
    Cluster::namespaced(client, "default")
}

const CLUSTER_NETWORK: &str =
    "nodes,servicecidrs.networking.k8s.io,endpointslices.discovery.k8s.io,services";

impl ClusterNetwork {
    pub(crate) fn read(cli: &Cli) -> Result<Self> {
        let objects = if cli.lifecycle_fence.is_some() {
            Self::objects(cli)
        } else {
            kubectl(
                cli,
                &["get", CLUSTER_NETWORK, "-n", "default", "-o", "json"],
                None,
            )
            .and_then(|objects| {
                serde_json::from_slice(&objects).context("decode the cluster's addresses")
            })
        }
        .context("read the cluster's node, Pod and Service addresses, which workspaces must not reach (ServiceCIDR objects need Kubernetes 1.33 or newer)")?;
        Self::parse(&objects)
    }

    /// The same objects as `CLUSTER_NETWORK`.
    fn objects(cli: &Cli) -> Result<Value> {
        let all = ListParams::default();
        let (nodes, ranges, endpoints, services) = ask(
            cli,
            READ_LIMIT,
            "list the cluster's addresses",
            async |client| {
                try_join4(
                    Cluster::<Node>::all(client.clone()).list(&all),
                    Cluster::<ServiceCIDR>::all(client.clone()).list(&all),
                    api_endpoints(client.clone()).list(&all),
                    Cluster::<Service>::namespaced(client, "default").list(&all),
                )
                .await
            },
        )?;
        let mut items = Vec::new();
        items.extend(nodes.items.iter().map(|node| json!(node)));
        items.extend(ranges.items.iter().map(|range| json!(range)));
        items.extend(endpoints.items.iter().map(|slice| json!(slice)));
        items.extend(services.items.iter().map(|service| json!(service)));
        Ok(json!({ "items": items }))
    }

    fn parse(objects: &Value) -> Result<Self> {
        let mut network = Self {
            nodes: Vec::new(),
            pods: Vec::new(),
            services: Vec::new(),
            api: BTreeSet::new(),
            nodes_without_pod_range: Vec::new(),
        };
        let (mut nodes, mut service_ranges) = (0, 0);
        for object in list(&objects["items"]) {
            let name = object["metadata"]["name"].as_str().unwrap_or_default();
            match object["kind"].as_str().unwrap_or_default() {
                "Node" => {
                    nodes += 1;
                    network.nodes.extend(
                        list(&object["status"]["addresses"])
                            .filter(|address| {
                                address["type"] == "InternalIP" || address["type"] == "ExternalIP"
                            })
                            .filter_map(|address| address["address"].as_str()?.parse().ok())
                            .map(Cidr::address),
                    );
                    if list(&object["spec"]["podCIDRs"]).next().is_none() {
                        network.nodes_without_pod_range.push(name.to_owned());
                    }
                    network
                        .pods
                        .extend(ipv4_ranges(&object["spec"]["podCIDRs"])?);
                }
                "ServiceCIDR" => {
                    service_ranges += 1;
                    network
                        .services
                        .extend(ipv4_ranges(&object["spec"]["cidrs"])?);
                }
                "EndpointSlice"
                    if object["metadata"]["labels"]["kubernetes.io/service-name"]
                        == "kubernetes" =>
                {
                    for endpoint in list(&object["endpoints"]) {
                        network.add_api(&endpoint["addresses"], &object["ports"]);
                    }
                }
                "Service" if name == "kubernetes" => {
                    network.add_api(&object["spec"]["clusterIPs"], &object["spec"]["ports"]);
                }
                _ => {}
            }
        }
        ensure!(
            service_ranges > 0,
            "can't read the cluster's Service range: it has no ServiceCIDR object"
        );
        // One node may have just joined; all of them means nothing says it.
        ensure!(
            network.nodes_without_pod_range.len() < nodes,
            "can't read the cluster's Pod range: no node has spec.podCIDRs"
        );
        ensure!(
            !network.api.is_empty(),
            "can't read the Kubernetes API's address: Service and EndpointSlice default/kubernetes have none"
        );
        Ok(network)
    }

    /// The cluster's own ranges, once every Pod is known to be inside what
    /// workspaces are kept from.
    pub(crate) fn check(&self, pods: &Value) -> Result<String> {
        ensure!(
            self.nodes_without_pod_range.is_empty(),
            "can't read the cluster's Pod range: {} has no spec.podCIDRs. ADM reads Pod ranges there; a network plugin that hands out Pod addresses by itself, without them, is not supported",
            self.nodes_without_pod_range.join(", ")
        );
        let closed = collapsed(self.all().into_iter().chain(PRIVATE_RANGES));
        for pod in list(&pods["items"]) {
            if matches!(
                pod["status"]["phase"].as_str(),
                Some("Succeeded" | "Failed")
            ) {
                continue;
            }
            for address in list(&pod["status"]["podIPs"])
                .filter_map(|address| address["ip"].as_str()?.parse::<Ipv4Addr>().ok())
            {
                ensure!(
                    closed
                        .iter()
                        .any(|range| range.contains(Cidr::address(address))),
                    "Pod {}/{} has the address {address}, outside the Pod ranges in the nodes' spec.podCIDRs ({}), so ADM can't tell which addresses workspaces must be kept from. A network plugin that hands out Pod addresses by itself is not supported",
                    pod["metadata"]["namespace"].as_str().unwrap_or("?"),
                    pod["metadata"]["name"].as_str().unwrap_or("?"),
                    listed(&self.pods)
                );
            }
        }
        Ok(format!(
            "Pods ({}), Services ({}) and nodes ({})",
            listed(&self.pods),
            listed(&self.services),
            listed(&self.nodes)
        ))
    }

    fn add_api(&mut self, addresses: &Value, ports: &Value) {
        for address in list(addresses).filter_map(|a| a.as_str()?.parse::<Ipv4Addr>().ok()) {
            for port in list(ports).filter_map(|p| u16::try_from(p["port"].as_u64()?).ok()) {
                self.api.insert((address, port));
            }
        }
    }

    fn all(&self) -> Vec<Cidr> {
        collapsed(
            [&self.nodes, &self.pods, &self.services]
                .into_iter()
                .flatten()
                .copied(),
        )
    }
}

/// Before update changes anything: the cluster says which addresses are its
/// own, and every Pod has one that workspaces are kept from. Setup checks the
/// same with ADM's other requirements (`src/cluster_requirements.rs`).
fn preflight(cli: &Cli) -> Result<()> {
    let network = ClusterNetwork::read(cli)?;
    let pods: Value = serde_json::from_slice(
        &kubectl(cli, &["get", "pods", "-A", "-o", "json"], None)
            .context("read the cluster's Pod addresses")?,
    )?;
    let ranges = network.check(&pods)?;
    eprintln!("adm: workspaces are kept from private ranges and from this cluster's {ranges}");
    Ok(())
}

/// Everything the workspaces' egress rules are made from.
#[derive(Clone, PartialEq)]
pub(crate) struct EgressPolicy {
    /// Node, Pod and Service addresses.
    cluster: Vec<Cidr>,
    api: BTreeSet<(Ipv4Addr, u16)>,
    allowed: Vec<Cidr>,
    /// Workspace IDs.
    api_workspaces: Vec<String>,
}

impl EgressPolicy {
    /// The policy with the installation's settings, in the lifecycle.
    pub(crate) fn read(cli: &Cli) -> Result<Self> {
        let settings = cli.store()?.installation_settings()?;
        let mut policy = Self::without_settings(cli)?;
        if let Some(allowed) = settings.value(ALLOWED_CIDRS)? {
            policy.allowed = parse_ranges(&allowed)?;
        }
        if let Some(workspaces) = settings.value(KUBERNETES_API_WORKSPACES)? {
            policy.api_workspaces = workspaces.split(',').map(str::to_owned).collect();
        }
        Ok(policy)
    }

    /// The policy of an installation that opened nothing (`adm manifest`).
    pub(crate) fn without_settings(cli: &Cli) -> Result<Self> {
        Ok(Self::of(&ClusterNetwork::read(cli)?))
    }

    fn of(network: &ClusterNetwork) -> Self {
        Self {
            cluster: network.all(),
            api: network.api.clone(),
            allowed: Vec::new(),
            api_workspaces: Vec::new(),
        }
    }

    /// Of a cluster with no addresses of its own.
    #[cfg(test)]
    pub(crate) fn closed() -> Self {
        Self {
            cluster: Vec::new(),
            api: BTreeSet::new(),
            allowed: Vec::new(),
            api_workspaces: Vec::new(),
        }
    }

    /// Whether an allowed range is nothing but the cluster's own addresses.
    fn is_the_clusters(&self, range: Cidr) -> bool {
        self.cluster.iter().any(|own| own.contains(range))
    }

    fn ip_block_rule(range: Cidr, except: Vec<Cidr>) -> Value {
        let mut block = json!({"cidr": range.to_string()});
        if !except.is_empty() {
            block["except"] = except.iter().map(Cidr::to_string).collect();
        }
        json!({"to":[{"ipBlock":block}]})
    }

    /// Public IPv4 addresses only: `0.0.0.0/0` except private ranges and every
    /// address of this cluster (nodes, Pods and Services), with neither
    /// `egress-allowed-cidrs` nor the Kubernetes API.
    pub(crate) fn public_internet_rule(&self) -> Value {
        Self::ip_block_rule(
            Cidr::new([0, 0, 0, 0], 0),
            collapsed(self.cluster.iter().copied().chain(PRIVATE_RANGES)),
        )
    }

    /// The workspace's rules for addresses outside its own cluster services.
    pub(crate) fn rules(&self, workspace_id: &str) -> Vec<Value> {
        let own = || self.cluster.iter().copied();
        let mut rules = vec![self.public_internet_rule()];
        rules.extend(
            self.allowed
                .iter()
                .filter(|range| !self.is_the_clusters(**range))
                .map(|range| {
                    let inside = own().filter(|own| range.contains(*own)).collect();
                    Self::ip_block_rule(*range, inside)
                }),
        );
        if self.api_workspaces.iter().any(|id| id == workspace_id) {
            rules.extend(self.api.iter().map(|(address, port)| {
                let mut rule = Self::ip_block_rule(Cidr::address(*address), Vec::new());
                rule["ports"] = json!([{"protocol":"TCP","port":port}]);
                rule
            }));
        }
        rules
    }
}

/// The policy the existing workspaces were last given. Reading it and applying
/// a manifest happens under the read lock (`hold`), changing it under the write
/// lock, so a workspace created meanwhile can't end up with the older one.
static APPLIED: RwLock<Option<EgressPolicy>> = RwLock::new(None);

/// Held while a workspace's manifest is made and applied.
pub(crate) fn hold() -> RwLockReadGuard<'static, Option<EgressPolicy>> {
    APPLIED
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Held while the policy changes.
pub(crate) fn change() -> RwLockWriteGuard<'static, Option<EgressPolicy>> {
    APPLIED
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Existing {
    /// Those that already have ADM-161's policy.
    Moved,
    /// Those from before it too: only `adm update`, once it has asked.
    All,
}

/// Gives the existing workspaces the current policy, without touching their
/// Pods, and returns how many. Nothing to do when they already have it.
pub(crate) fn apply(
    cli: &Cli,
    applied: &mut Option<EgressPolicy>,
    existing: Existing,
) -> Result<usize> {
    let policy = EgressPolicy::read(cli)?;
    if existing == Existing::Moved && applied.as_ref() == Some(&policy) {
        return Ok(0);
    }
    for range in policy
        .allowed
        .iter()
        .filter(|r| policy.is_the_clusters(**r))
    {
        eprintln!(
            "adm lifecycle: {ALLOWED_CIDRS} has {range}, which is an address of this cluster itself, so it stays closed"
        );
    }
    let mut targets = policy_owners(cli, existing)?;
    let updated = loop {
        let mut policies = Vec::with_capacity(targets.len());
        for workspace in &targets {
            policies.push(isolation_policy(workspace, &policy)?);
            if workspace.browser_image.is_some() {
                policies.push(browser_isolation_policy(workspace, &policy));
            }
        }
        if policies.is_empty() {
            break 0;
        }
        let list = json!({"apiVersion":"v1","kind":"List","items":policies});
        let Err(error) = kubectl(
            cli,
            &["apply", "-f", "-"],
            Some(&serde_json::to_vec(&list)?),
        ) else {
            break targets.len();
        };
        // A workspace destroyed meanwhile took its policy with it.
        let left = policy_owners(cli, existing)?;
        if left.len() == targets.len() {
            return Err(error.context("give every workspace the new network policy"));
        }
        targets = left;
    };
    eprintln!("adm lifecycle: gave {updated} workspaces the current network policy");
    *applied = Some(policy);
    Ok(updated)
}

/// The workspaces whose network policy exists in the cluster.
fn policy_owners(cli: &Cli, existing: Existing) -> Result<Vec<Workspace>> {
    let ids = policies_in_cluster(cli)?
        .into_iter()
        .filter(|(_, moved)| *moved || existing == Existing::All)
        .map(|(id, _)| id)
        .collect::<BTreeSet<_>>();
    Ok(cli
        .store()?
        .list(false)?
        .into_iter()
        .filter(|workspace| workspace.phase != "deleting" && ids.contains(&workspace.id))
        .collect())
}

/// Every workspace ID with a network policy, and whether that is ADM-161's.
fn policies_in_cluster(cli: &Cli) -> Result<Vec<(String, bool)>> {
    let policies: Value = if cli.lifecycle_fence.is_some() {
        let ours = ListParams::default().labels(WORKSPACE_PODS);
        ask(cli, READ_LIMIT, "list them", async |client| {
            Cluster::<NetworkPolicy>::all(client).list(&ours).await
        })
        .map(|policies| json!({"items": policies.items}))
    } else {
        kubectl(
            cli,
            &[
                "get",
                "networkpolicies",
                "-A",
                "-l",
                WORKSPACE_PODS,
                "-o",
                "json",
            ],
            None,
        )
        .and_then(|policies| Ok(serde_json::from_slice(&policies)?))
    }
    .context("read the workspaces' network policies")?;
    Ok(list(&policies["items"])
        .filter(|policy| policy["metadata"]["name"] == ISOLATION_POLICY)
        .filter_map(|policy| {
            let id = policy["metadata"]["labels"]["adm.dev/workspace-id"].as_str()?;
            Some((id.to_owned(), closes_private_ranges(policy)))
        })
        .collect())
}

fn closes_private_ranges(policy: &Value) -> bool {
    list(&policy["spec"]["egress"])
        .flat_map(|rule| list(&rule["to"]))
        .map(|to| &to["ipBlock"])
        .filter(|block| block["cidr"] == "0.0.0.0/0")
        // Any: egress-allowed-cidrs may add a rule for 0.0.0.0/0 of its own.
        .any(|block| {
            PRIVATE_RANGES.iter().all(|range| {
                list(&block["except"]).any(|except| *except == json!(range.to_string()))
            })
        })
}

/// Follows the cluster's nodes and the API's endpoints. Each looks at what
/// exists first, so a change made while the lifecycle was down is seen too.
pub(crate) fn spawn_cluster_watchers(cli: &Cli) {
    let changed = |cli: &Cli| apply(cli, &mut change(), Existing::Moved).map(|_| ());
    keep_following(cli, "nodes", move |cli| {
        follow(cli, Cluster::<Node>::all, "", || changed(cli))
    });
    keep_following(cli, "API endpoints", move |cli| {
        let api = "kubernetes.io/service-name=kubernetes";
        follow(cli, api_endpoints, api, || changed(cli))
    });
}

fn keep_following(
    cli: &Cli,
    what: &'static str,
    follow: impl Fn(&Cli) -> Result<()> + Send + 'static,
) {
    let cli = cli.clone_for_lifecycle();
    thread::spawn(move || {
        let mut backoff = Duration::from_secs(1);
        loop {
            let started = Instant::now();
            if let Err(error) = follow(&cli) {
                eprintln!(
                    "adm lifecycle: following the cluster's {what} for the network policy failed: {error:#}"
                );
            }
            // The API server ends a watch after a while; one that keeps
            // ending at once is not restarted in a hot loop.
            backoff = if started.elapsed() >= watch_length().min(Duration::from_secs(60)) {
                Duration::from_secs(1)
            } else {
                (backoff * 2).min(Duration::from_secs(60))
            };
            thread::sleep(backoff);
        }
    });
}

/// Checks a value of `egress-allowed-cidrs` and returns the form it is stored in.
pub(crate) fn allowed_cidrs_setting(value: &str) -> Result<String> {
    Ok(listed(&collapsed(parse_ranges(value)?)))
}

/// Checks the form of `kubernetes-api-workspaces`; the lifecycle, which knows
/// the workspaces, turns the names into IDs (`admit_setting`).
pub(crate) fn api_workspaces_setting(value: &str) -> Result<String> {
    let names = value.split(',').map(str::trim).collect::<Vec<_>>();
    ensure!(
        names.iter().all(|name| !name.is_empty()),
        "{KUBERNETES_API_WORKSPACES} takes workspace names or IDs, separated by commas; adm settings unset {KUBERNETES_API_WORKSPACES} takes the access away from all"
    );
    Ok(names.join(","))
}

/// The lifecycle's own check of a new value, against its cluster and its
/// workspaces; returns what is stored.
pub(crate) fn admit_setting(cli: &Cli, key: &str, value: String) -> Result<String> {
    if key == KUBERNETES_API_WORKSPACES {
        return workspace_ids(&cli.store()?, &value);
    }
    let policy = EgressPolicy::without_settings(cli)?;
    for range in parse_ranges(&value)? {
        ensure!(
            !policy.is_the_clusters(range),
            "{range} is an address of this cluster itself (a node, Pod or Service), which {ALLOWED_CIDRS} never opens. To let a workspace use the Kubernetes API: adm settings set {KUBERNETES_API_WORKSPACES} NAME"
        );
    }
    Ok(value)
}

fn workspace_ids(store: &WorkspaceStore, names: &str) -> Result<String> {
    let workspaces = store.list(false)?;
    let ids = names
        .split(',')
        .map(|name| {
            workspaces
                .iter()
                .find(|w| w.phase != "deleting" && (w.name == name || w.id == name))
                .map(|workspace| workspace.id.as_str())
                .with_context(|| format!("no workspace {name}"))
        })
        .collect::<Result<BTreeSet<_>>>()?;
    Ok(ids.into_iter().collect::<Vec<_>>().join(","))
}

/// The stored IDs as the names those workspaces have now; one that was
/// destroyed is left out.
pub(crate) fn workspace_names(store: &WorkspaceStore, ids: &str) -> Result<Option<String>> {
    let names = store
        .list(false)?
        .into_iter()
        .filter(|workspace| {
            workspace.phase != "deleting" && ids.split(',').any(|id| id == workspace.id)
        })
        .map(|workspace| workspace.name)
        .collect::<Vec<_>>();
    Ok((!names.is_empty()).then(|| names.join(",")))
}

#[derive(Serialize)]
struct Applied {
    workspaces: usize,
}

pub(crate) fn routes() -> Router<Arc<Api>> {
    Router::new().route(
        APPLY_ROUTE,
        operator(&Method::POST, |call: &Call| -> Answer<Applied> {
            let workspaces = apply(call.cli(), &mut change(), Existing::All)?;
            Ok((200, Applied { workspaces }))
        }),
    )
}

/// `adm setup` installs; moving the workspaces that already run is `adm
/// update`'s, which asks about them.
pub(crate) fn before_setup(cli: &Cli) -> Result<()> {
    ensure!(
        policies_in_cluster(cli)?.iter().all(|(_, moved)| *moved),
        "this cluster has workspaces from an earlier ADM release, whose network policy this release tightens; run adm update instead, which asks about them first. Nothing was changed"
    );
    Ok(())
}

/// Before `adm update` changes the cluster. When workspaces still have the
/// policy from before ADM-161, the owner has to say which of them use the
/// Kubernetes API; returns those, to store once the new lifecycle answers.
pub(crate) fn before_update(cli: &Cli, connected: &Cli) -> Result<Option<String>> {
    preflight(cli)?;
    let old = policies_in_cluster(cli)?
        .into_iter()
        .filter(|(_, moved)| !moved)
        .map(|(id, _)| id)
        .collect::<BTreeSet<_>>();
    let workspaces = connected
        .workspaces(false)?
        .into_iter()
        .filter(|workspace| workspace.phase != "deleting" && old.contains(&workspace.id))
        .map(|workspace| workspace.name)
        .collect::<Vec<_>>();
    if workspaces.is_empty() {
        return Ok(None);
    }
    // An update that stopped after storing the answer has it in the setting.
    let settings = connected.request_lifecycle("GET", "/v1/settings", None)?;
    if list(&settings["settings"])
        .any(|setting| setting["key"] == KUBERNETES_API_WORKSPACES && setting["value"].is_string())
    {
        return Ok(None);
    }
    let Some(answer) = std::env::var(KUBERNETES_API_ANSWER)
        .ok()
        .filter(|answer| !answer.trim().is_empty())
    else {
        bail!(
            "this release keeps every workspace from private networks, the cluster's nodes and its Kubernetes API. These run now: {}. Say which of them use the Kubernetes API (kubectl), so they keep it:\n  {KUBERNETES_API_ANSWER}=NAME,NAME adm update\nor {KUBERNETES_API_ANSWER}=none adm update when none does. Any that need another private address lose it with the update, until you open it: adm settings set {ALLOWED_CIDRS} RANGE",
            workspaces.join(", ")
        );
    };
    if answer.trim() == "none" {
        return Ok(None);
    }
    let answer = api_workspaces_setting(&answer)?;
    for name in answer.split(',') {
        ensure!(
            workspaces.iter().any(|workspace| workspace == name),
            "{KUBERNETES_API_ANSWER} names {name}, which is not one of the workspaces that run now: {}",
            workspaces.join(", ")
        );
    }
    Ok(Some(answer))
}

/// Once the updated lifecycle answers: first the access to keep, then the
/// policy for every workspace.
pub(crate) fn finish_update(connected: &Cli, api_workspaces: Option<String>) -> Result<()> {
    if let Some(names) = api_workspaces {
        crate::settings::set(connected, KUBERNETES_API_WORKSPACES, Some(&names))?;
    }
    let applied = connected
        .request_lifecycle_wait("POST", APPLY_ROUTE, None)
        .context("give the workspaces this release's network policy; run adm update again")?;
    eprintln!(
        "adm: update: {} workspaces have this release's network policy",
        applied["workspaces"]
    );
    Ok(())
}
