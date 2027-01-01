# Node failover (TASK-82, TASK-91)

What happens when one node dies, and how to test it live.

## Design

- **Workspaces ride out a lifecycle outage.** A runtime holds a 300 s lease and only stops on a rejection (403, fence changed) or when the lease runs out. A lifecycle that is unreachable for under 5 min stops no workspace; new input waits for it.
- **`adm-failover`** (`src/failover.rs`, `adm failover-serve`, Deployment `adm-system/adm-failover`) does node failover outside the lifecycle, so recovery never depends on the thing being recovered. 2 replicas with required anti-affinity across nodes, no PVC, no lock. Every 10 s each replica:
  1. lists nodes; a node whose `Ready` condition has not been `True` for ≥180 s is down;
  2. force deletes (`--grace-period=0 --force --ignore-not-found`) every Pod on a down node that is an ADM workspace Pod (`app.kubernetes.io/managed-by=adm` with `adm.dev/workspace-id`) or the lifecycle Pod (`app.kubernetes.io/name=adm-lifecycle` in the lifecycle namespace). Deployments then schedule replacements on healthy nodes;
  3. deletes the down node's VolumeAttachments whose PV is claimed from the lifecycle namespace or an ADM workspace namespace, so the CSI driver attaches the RWO volume on the new node instead of waiting ~6 min (or forever, for the lifecycle). Non-ADM Pods and volumes are never touched.
  With Kueue's Cohort `adm-coding-agents` in the cluster, two steps come first (ADM-250, below).
  Both replicas sweeping at once converge on the same result. Every action is logged with the workspace ID or `adm-lifecycle`, node, PV and seconds since NotReady: `adm system-log --service failover`.
- **Lease revocation on move.** When a runtime claims a lease held by another Pod, the lifecycle lists the workspace's Pods; if the holder's Pod no longer exists (force deleted by adm-failover, evicted, `kubectl delete pod`) it revokes the old holder (`runtime_lease_revocations`) and grants the claim at once. The old holder, if it is still alive behind a partition, gets 403 on its next renewal and stops. While the old Pod still exists the claim stays 403.
- RBAC: `adm-failover` may get/list nodes, namespaces and PVs, get/list/delete Pods and VolumeAttachments. The lifecycle no longer reads nodes or deletes Pods.
- `adm setup` and `adm update` apply the Deployment with the controller image. A rollout replaces both replicas at once, so it needs no spare node, and nothing sweeps for the up to 30 s the old Pods take to stop; a node must be down for 180 s before anything moves, so that delays a move by about that long. Neither command waits for this rollout, and `adm update` doesn't report one that fails (a new image that can't be pulled, for example): `adm doctor` shows it.
- `adm doctor` has a Failover section: one line when every replica is ready on the lifecycle's release, otherwise a warning naming the Pod and why (not ready, not scheduled, or on another release than the lifecycle). With no replica ready, workspaces won't be moved off a dead node. On a single-node cluster the second replica always stays Pending, because replicas never share a node; doctor notes that without calling it a fault. If the cluster refuses the read it says "couldn't check".

## Agents that hold a slot (ADM-250)

With Kueue, a dead node takes its agent slots with it, so its agents can't all restart at once. Who does what:

1. **Every sweep**, `adm-failover` (`src/agent_slots.rs`) sets the slots in ADM's Cohort to `queue-slots-per-node` × nodes that are Ready and not cordoned. This follows a node at once, not after 180 s: a short blip keeps new agents waiting and touches nothing that runs. The Cohort carries the settings as annotations, so the sweep needs no lifecycle.
2. **A node down ≥180 s:** for each agent there that holds a slot, `adm-failover` (`src/lost_agents.rs`) scales Deployment `workspace` to 0 and marks it `adm.dev/node-lost=true` in one patch, and only then deletes its Pods and VolumeAttachments. Only once the slots were lowered in the same sweep.
3. **The lifecycle** watches for that mark. In one transaction the workspace becomes `queued` and gets a start operation. That start creates a new Workload with priority 2,000,000, removes the mark, waits for the Pods to go, revokes the old runtime lease and only then deletes the old Workload: with the order reversed, the freed slot would go to an agent that hasn't started yet.
4. **Kueue** admits it, the start goes on, and the agent carries on with its turn (ADM-180). Its runner is never drained, because a drain ends the turn.

| What fails | What happens |
| --- | --- |
| `adm-failover` after the patch, before the Pods are deleted | The next sweep, of either replica, deletes them. The lifecycle has already seen the mark. |
| The lifecycle, down or on the dead node | The mark stays on the Deployment; the lifecycle finds it when it is back. |
| The lifecycle, halfway through putting an agent back in line | The start operation runs again from the top; every step can be repeated. |
| A replica cut off between reading and writing | Its write names the version it read, and every node change is a write (annotation `adm.dev/counted-nodes`), so Kubernetes refuses it as a conflict. The same goes for its patch of a Deployment. |
| Kueue can't be read or written by `adm-failover` | The lifecycle and bots move as always. The dead node's coding agents stay where they are until a sweep gets through. |
| Kueue's own controller was on the dead node | With 2 replicas on 2 nodes the other takes over in about a minute (calculated, not measured; ADM-257). Meanwhile some webhook calls still go to the dead one and fail; the lifecycle tries Workload writes again for up to 5 minutes. |
| The node is back within 180 s | Nothing moved. The slots are back within a sweep. |
| All slots are taken by agents on healthy nodes | The dead node's agents wait, first in line. Nobody is stopped for them. |

**Rights** (ClusterRole `adm-failover`): get and patch on the one Cohort `adm-coding-agents`; list Workloads; get and patch on Deployments named `workspace`. It can't create a Cohort (RBAC can't limit a create to one name), so `adm setup` and `adm update` do. Without Kueue, or without the Cohort, failover works as described above and none of this runs.

## Files on the dead node's own disk (ADM-295)

Without Longhorn a work volume can sit on one node, as `local-path` volumes do. No other node can run that workspace, so `adm-failover` leaves its Pods and volumes alone, and it carries on when the node is back.

- **Which ones:** the node affinity of the volume behind claim `work` leaves only nodes that are down (`src/node_files.rs`). A cloud disk that another live node of its zone can attach moves as always. So does a Longhorn volume, and any volume whose affinity ADM doesn't understand or can't read.
- **Its slot:** the agent keeps it, and the Cohort gets one slot more for each such agent. Otherwise it would take one from a live node while it can't run. The annotation `adm.dev/counted-nodes` holds that number too, so a stale replica still conflicts. When such an agent ends, its extra slot goes with the next sweep; in those seconds one agent too many can start.
- **Stopping one:** `adm stop` waits for its runner to answer, so use `adm stop --force`. An update waits for the node.
- **Destroying one** finishes while the node is away.
- **How failover knows:** a workspace that is stopped (its Deployment `workspace` at 0) or destroyed (its namespace being deleted) is meant to have no Pod, so `adm-failover` force deletes what is on the dead node. The Deployment alone doesn't tell for a destroyed one: Kubernetes removes the Pods of a namespace first and leaves the Deployment at 1 until they are gone. Failover acts only once the node has been down for 180 s, as long as a destroy waits for the namespace. So when that wait runs out and the files are on a node that is down, a destroy waits up to 180 s more.
- **What you see:** `adm list` and `adm status` say `waiting for node k2, which holds its files`, as soon as the node isn't Ready, and `adm prompt` and `adm history` give it as the reason. After about 5 minutes Kubernetes evicts the Pod: it stays `Terminating` on the dead node, beside a new one that is `Pending` because no other node can take it. That still counts as waiting. Any other two Pods of one workspace are `multiple Pods match the canonical workspace ID`.
- **A node that never comes back** took the files with it. Destroy the workspace. If the node was also deleted from the cluster, its waiting agents no longer add slots, and hold theirs until they are destroyed.

## Known costs

- A runner cut off from the lifecycle but still alive (network partition, not a dead node) keeps acting for up to 5 min after its workspace has been moved: pushing commits, calling providers. Its volume is detached, so it cannot corrupt the workspace's files, and the moved Pod owns the lease.
- If both adm-failover replicas and the lifecycle are on nodes that die at once (two nodes lost on a three-node cluster), nothing moves until a node returns.
- Detaching depends on the CSI driver honouring a deleted VolumeAttachment. Longhorn does; other drivers are untested.

## Live power-off test (Nick)

Not yet run. Needs a release with this change on the cluster (`adm update`).

1. Before: `kubectl -n adm-system get pods -o wide` — both `adm-failover` Pods Running on different nodes; note which node runs `adm-lifecycle`. Make sure at least one workspace is on that same node and at least one on another node (`kubectl get pods -A -l app.kubernetes.io/managed-by=adm -o wide`). In the workspace on the other node, start a long turn (e.g. a loop that prints for 15 min) and keep `adm attach` open on it.
2. Write a marker file and a message in a workspace on the doomed node, so you can check files and history after the move.
3. Note the time (T0) and power off the node running the lifecycle.
4. Watch, from the dev host:
   - `kubectl get nodes -w` — node goes NotReady (≈T0+40 s).
   - `adm system-log --service failover --follow` — at NotReady+180 s: `force deleting Pod adm-system/adm-lifecycle-… of adm-lifecycle`, `force deleting Pod … of workspace …`, `deleting VolumeAttachment … of PV …`.
   - `kubectl -n adm-system get pods -o wide -w` and `kubectl get volumeattachments -w`.
   - `adm list` / `adm doctor` while it is down: should explain the lifecycle is on a NotReady node and adm-failover is moving it.
5. Record:
   - time to lifecycle `Ready` (target: ≈5 min after T0);
   - time to each moved workspace `Ready`, and that the marker file and history survived (`adm attach`);
   - whether the workspace on the healthy node kept its turn running the whole time (target: uninterrupted); `adm system-log` should show no `held by another pod` crash loops and the lifecycle should log `revoked runtime lease of workspace … holder …` for each moved workspace;
   - anything left `Terminating` or attached to the dead node.
6. Power the node back on. Its old Pods must not take any workspace back (they were force deleted; any old runtime gets 403).
7. Write the numbers into this file and a new note, `docs/notes/TASK-91.md`.
