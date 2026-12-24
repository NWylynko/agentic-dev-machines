# ADM asks one question to know whether it runs with Longhorn (2026-12-24, ADM-295)

First of six parts of ADM without Longhorn. No cluster can be in the new state yet: `adm setup` still requires Longhorn.

- **The question** is `longhorn_storage::runs_without_longhorn`: does StorageClass `adm-scratch` have a provisioner other than Longhorn's? Only `adm setup` makes that class, so this is what the installation decided, not what happens to run in the cluster.
- **Any doubt counts as Longhorn:** a class that is missing, refused, or not answered in time (10 s for a create, 1 s for `adm list`) keeps today's path and today's errors. The other way round, a slow API would turn off the disk check of a cluster that relies on it.
- **Without Longhorn,** a create leaves out the check for room, and `adm list` and `adm status` show `—` as DISK, with `diskUnavailable` in `--json` instead of an error.
- **On a cluster with Longhorn** nothing changes but one more read of the class per create and per list, which runs beside the others in `adm list`.
- `pod_wait.rs` needed no change: Longhorn's reason for an unplaced volume is only added when there is one.
