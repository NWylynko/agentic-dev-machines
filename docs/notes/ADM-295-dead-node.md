# A dead node without Longhorn, after five minutes (2026-12-26, ADM-295)

Found by the review of ADM-295 on three nodes without Longhorn.

- **"multiple Pods match":** 5 minutes after a node dies Kubernetes evicts its Pods and makes new ones. A workspace tied to the node then has an old Pod, being deleted, and a new one that no node can take. The list gave up on two Pods before it looked at the node. Now these two count as one that waits, but only while the old one is on a node that is down and holds the files. Everything else with several Pods is reported as before.
- **Destroy hung:** Kubernetes deletes the Pods of a namespace first (ordered namespace deletion) and keeps the rest until they are gone. `adm-failover` read only the Deployment, still at 1 replica, and took the workspace for one that waits for its node. The old test had a namespace without a Deployment, which never happens.
- **A destroy right after the node died** timed out even so: it waited 180 s for the namespace, and failover acts only on a node that has been down for 180 s. It waits once more now, without holding a worker, and only when the files are on a node that is down.
- **RBAC is unchanged:** `adm-failover` could read namespaces already.
- **With Longhorn** nothing changes. Only a destroy that has timed out reads the scratch StorageClass before it fails.
