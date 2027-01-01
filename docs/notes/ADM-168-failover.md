# The failover sweep on kube-rs (2026-12-24, ADM-168)

The second path off kubectl, and the first that deletes things.

- **A delete names the UID that the sweep saw.** kubectl deletes by name, and a VolumeAttachment's name comes from its volume and node, so it can come back. A replica that is cut off between its list and its delete could have hit the new one. Now Kubernetes refuses that with a 409, which the sweep takes for done. Nothing is checked about the version: a Pod's status changes all the time.
- **Every request has 10 s.** Reads through kubectl had no limit, so a sweep on a connection that went dead with its node could stand still for as long as TCP allowed. Each sweep makes its own connection for the same reason.
- **The rights didn't change.** One test's sweep runs as `adm-failover`'s own account with the ClusterRole from `control-plane.yaml`, on an API server that enforces it, so a missing right fails a test.
- A cluster without Kueue and one without ADM's Cohort answer 404 both, and mean the same to the sweep: there are no slots to follow. Kueue's version is written down (`cluster::kueue`, `v1beta2`), where kubectl asked the cluster for it. A Kueue that no longer serves that version would answer 404 too and read as "no Kueue", so an upgrade to one has to change `cluster::kueue`.
- The process needs no gate for writes on a clean stop, unlike the lifecycle's: two replicas may write at any time, and every write names a version or a UID.
- `agent_slots` keeps a kubectl read and write beside the new ones. `adm setup`, `adm update` and `adm doctor` run on a person's machine, and `settings_changed` is the lifecycle's.

The ADM-250 tests need a lifecycle and a sweep on the same cluster, and that lifecycle still runs the fake kubectl. So a small server turns the sweep's requests into that kubectl's commands. It goes when the lifecycle's last kubectl does.
