# Workspace storage

This page is about storage only. Everything ADM needs from a cluster is in [What the cluster needs](../docs/installation.md#what-the-cluster-needs), which `adm setup` and `adm doctor` check.

`adm create` looks up a Kubernetes StorageClass before it records a coding workspace. The default name is `adm-replicated`. A class whose provisioner is `rancher.io/local-path` is refused unless you pass `--allow-node-local-storage`, because a volume stuck on one node cannot come back on another.

ADM is made for Longhorn, and [does less without it](#without-longhorn). With Longhorn (`driver.longhorn.io`, v1 data engine; homelab and the CI cluster run v1.13.0), `adm setup`/`adm update` create and maintain both of its StorageClasses (`src/longhorn_storage.rs`). `adm-replicated` holds important data with a copy on up to 3 nodes (1 on a single-node cluster); it has to honor the filesystem the workspace uses: the repository catalog mounts FUSE, and the runner keeps agent history in SQLite with WAL enabled. The loss window after a node dies has not been measured; do not describe the volume as crash-proof.

Both classes mount ext4 with `noinit_itable`; `adm-scratch` also formats with a 16MiB journal (`mkfsParams: "-J size=16"`). `adm-replicated` keeps the default journal: with the small journal Longhorn's share manager never served the NFS-shared repository bases volume, so a fresh cluster's lifecycle never became ready (CI build 8a71751). Longhorn counts every block ever written, and a blank 16Gi ext4 volume stored 388Mi: the kernel zeroes the inode tables after mount and mkfs writes a 128MiB journal. With these options it stored 26Mi with the default inode count and 20,000 files (homelab probe, 2026-12-04); an 8Gi work volume went from about 198Mi to about 20Mi per copy. `noinit_itable` is safe because ext4 tracks which inode tables are uninitialised. Fewer inodes (`-i 65536`) saved little more and risks running out of inodes on a large `node_modules`, which shows as "no space left on device" with free space left.

StorageClass parameters can't change in place, so setup deletes and recreates a class that differs from ADM's. Volumes already bound keep working with the filesystem they were made with; only new volumes get the new options.

Point `adm create --storage-class` at a different class when the default name is wrong. Destroying a workspace deletes its namespace and claim; it does not delete the StorageClass.

## What `adm setup` and `adm update` configure in Longhorn (TASK-87)

Each workspace keeps only files that can't be replaced on its replicated `work` volume (default 8Gi): home, agent history, `/repos` edits and commits. Docker state, caches and `node_modules` go on a **scratch disk**: one Longhorn copy on the Pod's own node, created and deleted with the Pod. Setup and update apply, every time (`src/longhorn_storage.rs`):

- StorageClass `adm-scratch`: `numberOfReplicas: "1"`, `dataLocality: strict-local`, `WaitForFirstConsumer`, `reclaimPolicy: Delete`. Used as generic ephemeral volumes, so a full scratch disk is an ordinary `no space left on device`, never an eviction.
- RecurringJob `longhorn-system/adm-filesystem-trim`: `filesystem-trim` daily at 04:00 for group `default` (every volume without recurring jobs of its own, so non-ADM volumes too). Longhorn volumes are thin, but blocks freed by deleting files stay allocated until the filesystem is trimmed.
- Settings, written both to `settings.longhorn.io` and to the `longhorn-default-setting` ConfigMap, because Longhorn reapplies that ConfigMap over its settings when it restarts (200% set by hand on 2026-11-18 was back to 100% by 2026-12-03):
  - `storage-minimal-available-percentage` 15: new volumes are refused at 85% used, the point where the kubelet's image GC (default high threshold 85%) starts deleting images. k3s evicts Pods at 95% used (`evictionHard` 5%).
  - `storage-over-provisioning-percentage` 2500: Longhorn books a volume's full size on each replica's node whatever has been written. About 100 workspaces book ~19Gi each per node (8Gi on every node for the 3 work copies, plus two 16Gi scratch disks on one node) against ~87Gi schedulable on a 125Gi disk with the 30% reserve, so real free disk, not bookings, is the limit.
  - `remove-snapshots-during-filesystem-trim` true: system snapshots (taken when a replica rebuilds) otherwise pin deleted blocks.

These settings are cluster-wide and apply to non-ADM volumes on the cluster too. When Longhorn is missing, setup stops before it changes anything, unless you choose to [do without it](#without-longhorn).

## Without Longhorn

For a cluster that has no Longhorn and won't get it. You pick two of the cluster's own StorageClasses, one for work and one for scratch disks (ADM-295):

```sh
adm setup --without-longhorn --work-storage-class NAME --scratch-storage-class NAME
```

In a terminal, plain `adm setup` asks for them, after it has said what is lost. Without a terminal it never guesses: it stops and names these options. Add `--allow-node-local-storage` when the work class is `local-path`.

**What you do without:**

- **Nothing may limit a scratch disk.** Each workspace asks for 16Gi, but some storage ignores that, `local-path` for one. A workspace then sees and can fill its node's whole disk, which other workspaces and ADM itself may share.
- **On node-local storage a workspace can't leave its node.** While the node is down, the workspace waits, and `adm list` names the node ([details](../docs/node-failover.md#files-on-the-dead-nodes-own-disk-adm-295)). If the node's disk is lost, its files are too, uncommitted work included. The same goes for ADM's own state, such as its logins.
- **No disk reports.** `adm storage` refuses, the DISK column shows `—`, and `adm doctor`, `adm status` and `adm images list` leave the sizes out. Watch the nodes' disks yourself, with `df` for example.
- **No check for room.** `adm create` doesn't look whether the disk has space.
- **No shared repository copies.** Each workspace downloads every repository it opens, and keeps its own copy.

**What the storage has to do:** make a volume for each claim by itself, and let the container's user write to it. Work volumes hold SQLite databases and a FUSE mount, so NFS isn't suitable.

**What setup makes** are copies of your two classes, named `adm-replicated` and `adm-scratch`. The copies always delete a volume with its claim, and make it where the Pod starts, whatever the originals say. `adm doctor` warns when an original has changed since, and `adm setup` copies it again. A later `adm setup` keeps your choice, and `adm update` leaves the copies alone.

**Tried on:** k3s's `local-path`, on ext4 with one node. xfs, several nodes and other CSI drivers are untested.

**The Docker engine** needs `/dev/net/tun` on each node to be usable by everyone (mode 0666, which udev normally sets). With 0600 it keeps crashing with "Permission denied".

**Adding Longhorn later:** install it and run `adm setup` again. New workspaces use it. Existing ones stay on their old storage, and so does ADM's own state, so repository copies stay unshared. There is no way back to running without it.

## Who hears about disk

- **Image cache (TASK-171).** `adm-system/adm-image-cache` is a Docker Hub pull-through registry (`registry:3`, pinned) on a 64Gi `adm-scratch` disk: one copy on its Pod's node, deleted with the Pod, so a moved or replaced cache starts empty and refills. Every workspace's Docker lists it in `registry-mirrors`; each workspace still unpacks its own copy on its scratch disk. `adm images list` shows both, `adm images prune` empties the cache, `--workspaces` removes unused images from every workspace's Docker. While no cache Pod is ready, Docker pulls straight from Docker Hub (Docker's own mirror handling).
- **Operators.** `adm storage` lists each node's room up to the 85% line, what uses it and what can be removed. `adm doctor`'s Disk section shows each node's real use (Longhorn's view of the node filesystem) and its container images, warns at 85% (Longhorn refuses new workspaces; the kubelet is deleting unused images) and errors at 90% (k3s evicts Pods at 95%), naming the biggest workspaces, and flags drift from the settings above. `adm create` checks the same line before recording anything and fails at once with the full node, instead of a readiness timeout; if readiness still fails, the error quotes the Longhorn volume's `Scheduled` condition.
- **Agents.** Only what they can act on inside their workspace: the one rule (~ and /repos are safe, Docker and caches can reset), a "Docker was reset at TIME" note after the engine Pod is replaced, and a note while their work volume or scratch disk is at 90% or more, with its largest folders. Node disk never reaches an agent.

The cost of booking far beyond disk is that nodes can run out of real disk if workspaces fill their claims; watch `storageAvailable` in `kubectl -n longhorn-system get nodes.longhorn.io -o yaml`. Homelab before TASK-87 (2026-12-04): 3 nodes with 125Gi disks, `work` volumes held Docker data and caches, and three 8Gi volumes were fully allocated on disk while their filesystems held 1–5Gi.

Run `adm doctor` to inspect `adm-replicated`, or `adm doctor --storage-class local-path` to inspect the existing class without creating a workspace. A reported class is not proof of replication; the diagnostic names its provisioner and flags the known node-local provisioner explicitly.

## Shared repository bases (ReadWriteMany)

Each registered repository (`adm repos clone`) is stored once, as a bare clone called its *base*. Bases live on one volume, the `adm-repository-bases` PersistentVolumeClaim in `adm-system` (20Gi, ReadWriteMany). It uses the same StorageClass as the lifecycle state. The lifecycle Pod mounts it read-write at `/var/lib/adm-repository-bases`. Every coding workspace with the repositories sidecar mounts it **read-only** at the same path, through its own PersistentVolume `<namespace>-repository-bases` that points at the same CSI volume handle, because a claim cannot be mounted from another namespace. Destroying a workspace deletes its PersistentVolume without waiting for it to go: it can stay `Terminating` while other Pods on that node use the bases, because the node's one VolumeAttachment for the volume names whichever PersistentVolume attached first. Leave it: it holds no data, and Kubernetes removes it once the attachment goes. Never strip its finalizers or delete the VolumeAttachment, which the other workspaces' mounts depend on. The sidecar clones each repository against its base (`git clone --reference`), so a file read in many workspaces is stored once, while each workspace's edits, branches and commits stay on its own volume.

The StorageClass must support ReadWriteMany. If it does not, the bases claim never binds, the lifecycle Pod cannot start, and `adm setup`/`adm update` say so and quote the claim's last event.

Longhorn serves ReadWriteMany through NFSv4: a `share-manager-<pv>` Pod per volume, and the kubelet on each node mounts it with the host's NFS client. Every node needs an NFSv4 client (`nfs-common` on Debian). On the homelab cluster (Longhorn v1.13.0, Debian 13), `adm-replicated` already worked unchanged when checked on 2026-10-31: one RWX volume, written from debian-k3s-1, was mounted read-only from a second namespace on debian-k3s-2 and debian-k3s-3 (`nfs4 ro`), writes there failed with `Read-only file system`, and deleting a reader's PersistentVolume (`Retain`) left the data in place.

Removing a repository takes it out of `/repos` straight away. Its base is deleted once no live workspace that opened it remains, because those clones link to the base for good. Bases are never garbage-collected (`gc.auto=0`). Running `adm repos clone OWNER/REPO` again fetches new commits into the base. That only adds objects, so no workspace's checkout moves.
