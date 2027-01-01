# Without Longhorn each workspace keeps its own copy of a repository (2026-12-24, ADM-295)

Third of six parts of ADM without Longhorn. `adm setup` still requires it, so no installation does this yet.

- **Sharing needs three things:** ADM runs with Longhorn, the claim `adm-repository-bases` is ReadWriteMany, and its volume is Longhorn's. Otherwise a new workspace has no `repository_bases`, and its `/repos` sidecar clones without a base, as it does for workspaces from before TASK-113. The cost is a full download and its own disk space per workspace.
- **Longhorn added later:** the claim stays on the old storage as ReadWriteOnce while `adm-scratch` already says Longhorn. That is why the claim itself is asked too.
- **Setup and update** apply the access modes that the installed claim has, because they can't change. A new claim without Longhorn is ReadWriteOnce, for the lifecycle alone.
- **On a cluster with Longhorn** a create makes one more read, and setup one more. A repository bases volume on another CSI driver was shared before and no longer is. The workspace's volume copies only the driver, the handle and Longhorn's own `share` attribute, so that wasn't known to work with another driver.
