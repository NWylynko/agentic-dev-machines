# The cluster's own addresses on kube-rs (2026-12-25, ADM-168)

The fourth path off kubectl: what the workspaces' network policy is made from (`src/workspace_egress.rs`), and the first watches.

- **The first event is the list.** `cluster::follow` lists, calls back, and watches from the list's version, so a machine that joins in between isn't missed. kubectl's `--watch` did the same.
- **A watch ends by itself, on both sides.** It asks the API server for 240 s, and the lifecycle lists again when that is over. A connection can also die without a word (a node that loses power, a dropped route), and then the end of the watch never arrives either. kube-rs has no limit of its own there; kubectl noticed through its HTTP/2 pings. So the lifecycle gives up 10 s after the watch should have ended, logs it and lists again. A machine that joins meanwhile is closed about 4 minutes late at most. Only names are sent, not whole nodes.
- **The CLI keeps kubectl for the same reads**: `adm setup`, `adm update` and `adm manifest` run on a person's machine. What decides is whether the caller holds the lifecycle's Lease. Both give the same JSON to one `ClusterNetwork::parse`.
- The `kubectl apply` of the changed policies moves with the other manifests.
- A failed read is 503 `KUBERNETES_API_UNAVAILABLE` for the request that needed it, no longer 400.

In the tests the addresses come from a file that the stub reads itself. Every test lifecycle ran two fake kubectls all the time for the watches; now it runs none.
