# The cluster's own addresses on kube-rs (2026-12-25, ADM-168)

The fourth path off kubectl: what the workspaces' network policy is made from (`src/workspace_egress.rs`), and the first watches.

- **The first event is the list.** `cluster::follow` lists, calls back, and watches from the list's version, so a machine that joins in between isn't missed. kubectl's `--watch` did the same.
- **A watch ends by itself.** The API server ends it after some minutes and the lifecycle lists again, which also bounds how long a connection that went dead can hide a new machine. Only names are sent, not whole nodes.
- **The CLI keeps kubectl for the same reads**: `adm setup`, `adm update` and `adm manifest` run on a person's machine. What decides is whether the caller holds the lifecycle's Lease. Both give the same JSON to one `ClusterNetwork::parse`.
- The `kubectl apply` of the changed policies moves with the other manifests.
- A failed read is 503 `KUBERNETES_API_UNAVAILABLE` for the request that needed it, no longer 400.

In the tests the addresses come from a file that the stub reads itself. Every test lifecycle ran two fake kubectls all the time for the watches; now it runs none.
