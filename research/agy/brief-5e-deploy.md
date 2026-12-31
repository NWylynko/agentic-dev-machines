# Ticket ADM-393, piece 5e: the gateway runs in the cluster, and agy workspaces can use Google

The last part of the sign-in. After this, `adm login agy` and `adm create NAME --harness agy --prompt TASK` work for the owner. The program (packages/runner/src/agy-gateway-main.ts), the runner's local end (agy-google-proxy.ts) and the lifecycle's admission are written. This piece deploys the gateway and connects them.

The rights and network rules below are decided. Add no others. If something can't work without another right, stop there, leave it out, and say so in the summary.

## Read first
- deploy/lifecycle/control-plane.yaml: how adm-failover and adm-external-mcp are deployed. src/setup_control_plane.rs, src/update.rs, src/controller_rollout.rs, src/helm_install.rs: how each Deployment gets the release's image and how an update rolls it out.
- src/workspaces.rs near `runtime-token` and `isolation_policy`; src/workspace_egress.rs; docs/areas/access.md, agy.md, lifecycle.md, releases.md

## What to build
1. **ServiceAccount `adm-agy-gateway`** in adm-system, `automountServiceAccountToken: false`, with **no Role and no ClusterRole**. Its Pod gets one projected token, audience `adm-lifecycle`, 3600 s.
2. **Deployment `adm-agy-gateway`:** 2 replicas, preferably on different nodes, `maxSurge: 0`, `maxUnavailable: 1`; image adm-control, `node /opt/adm/agy-gateway.mjs`; the same securityContext as adm-external-mcp plus `readOnlyRootFilesystem: true`; no volumes but the token, no Secret; `enableServiceLinks: false`; readiness `/ready` and liveness `/health` on the probe port; requests 10m CPU and 64Mi, memory limit 768Mi; `terminationGracePeriodSeconds: 1560`, because open calls get 25 minutes.
3. **Service `adm-agy-gateway`** with the main port only. The control port isn't in it.
4. **NetworkPolicy for the gateway.** In: the main port only from Pods with the label `adm.dev/harness: agy` in namespaces with ADM's workspace label; the control port only from the lifecycle's Pod; the probe port as other ADM Pods have it for the kubelet. Out: DNS; the lifecycle's port 7433; TCP 443 to the internet without private, CGNAT and link-local ranges.
5. **An agy workspace's Pod,** and no other: the label `adm.dev/harness: agy`; a second projected token with audience `adm-agy-gateway`, 3600 s, at a path of its own; `ADM_AGY_GATEWAY_URL` and `ADM_AGY_GATEWAY_TOKEN_FILE`. Its isolation policy allows the gateway's main port as well. The policy of every other workspace stays byte for byte the same: test that.
6. **setup and update** install it and set its image. An update doesn't wait for old gateway Pods that finish their calls. An installation from before this gets it with its next `adm update`. A Pi, Claude or bot Pod isn't restarted because of this: test that its Deployment is unchanged.
7. **`adm status` or the check that reports on adm-failover** says when agy is signed in and no gateway replica is ready. Nothing when agy isn't signed in.
8. **Change note** for the owner, kind feature, changes/ADM-393-5e.md, about `adm login agy` and `adm create --harness agy`, in the style of the others: what they can do now, in two sentences. `adm NAME` can't open an agy conversation yet.

## Tests
- Rust and manifest tests for each point above. The cluster test (tests/cluster) runs in CI only: add one check there, with the fake outside services that it already has: an agy workspace's call reaches the gateway and a Pi workspace's doesn't, and neither can reach the control port. Look at how tests/cluster/outside-services.mjs stands in for others, but add no flag to the gateway that could send real calls elsewhere. If the check needs one, test only the network part and say so.

