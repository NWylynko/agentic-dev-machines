# The previous controller comes back when the new one doesn't start (2026-12-25, ADM-308)

`adm setup` and `adm update` waited 180 s for a new controller and then left the broken one, while agents had 300 s of lease. The second part of [ADM-308](ADM-308.md).

- **How:** `replace` in `src/controller_rollout.rs`, called by `install`. It reads each installed object's `last-applied-configuration` before the apply and applies those again. No copy is stored anywhere.
- **Why the Lease's token decides.** An older release opens a newer database and lists it fine, but writes a record back without the fields it doesn't know: after one `rename`, `hidden_tools`, `template` and `created_by_bot` were gone. Every lifecycle raises the token before it opens the database, so the same token means that the new one never did. A lifecycle that waits for the Lease (ADM-168) doesn't open it either. Tested in `tests/kubernetes.rs`.
- **Any doubt counts as opened:** another token, no Lease, a read that fails, a Pod that doesn't go within 35 s.
- **The token is read twice,** the second time once the new controller's Pod is gone, because it can take the Lease until then. If it did, the Deployment is scaled from 0 to 1 again before the error.
- **The time, at worst:** 90 s for the new one, 35 s to stop it, 5 s to apply, 15 s for a Lease that has to run out, 60 s for the old one's start: about 205 s. The 60 s is an allowance; the cluster test prints the real time and fails above it.
- **A controller that keeps crashing** ends the wait early, as for a workspace's Pod, but only while the token is unchanged.
- **Not put back:** a Deployment that is at 0 replicas already, one that `kubectl apply` didn't install, and one that the apply didn't change (then it wasn't the release).
- **After a cut-off command,** `adm update` starts the controller that is there, the new one. Bringing the old release back by itself would need its objects stored somewhere, which was left out on purpose.
- **When the cluster refuses part of the release** (an admission policy, say), what it took is put back too. The controller is stopped for that only if the apply had changed it.
- **On a Helm installation (ADM-312) none of this runs,** starting a controller at 0 replicas included: `adm update` asks who owns the installation first.
- **Still to verify live:** a volume that has to move to another node on the way back. CI's cluster has one node.
