# ADM's Helm chart

**Not published yet.** Each release builds and tests this chart, but there is nowhere to install it from. Install ADM with `adm setup`.

The chart installs ADM's control plane, for people who keep their cluster in Git. It needs Helm 4. Without Helm, `adm setup` does the same and the steps below too.

**Use either Helm or `adm setup` for an installation, never both.** On one that Helm made, `adm setup` and `adm external-mcp url URL` change nothing, and `adm update` installs only the client of the release that the cluster runs ([When Helm installed ADM](https://github.com/NWylynko/agentic-dev-machines/blob/main/docs/installation.md#when-helm-installed-adm)). **An `adm` from before that check overwrites what Helm installed,** and the next `helm upgrade` then fails, so use the client of the chart's own release. Don't move an installation from one to the other.

## Before you install

The chart doesn't make the things in this section, and doesn't notice yet when one is missing. The cluster also needs [everything ADM needs](https://github.com/NWylynko/agentic-dev-machines/blob/main/docs/installation.md#what-the-cluster-needs).

| Missing | What you see |
| --- | --- |
| Secret `adm-lifecycle-token` | The Pod of `adm-lifecycle` never starts, and its events say `secret "adm-lifecycle-token" not found` |
| StorageClass `adm-replicated` | The claims `adm-lifecycle-state` and `adm-repository-bases` stay `Pending`, and so does the Pod of `adm-lifecycle` |
| StorageClass `adm-scratch` | The Pod of `adm-image-cache` stays `Pending`, and so does every workspace |

### The namespace

It has to be `adm-system`.

```sh
kubectl create namespace adm-system
kubectl label namespace adm-system app.kubernetes.io/part-of=adm
```

### The token

`adm` signs in to the control plane with it. Make it once and keep it. The chart doesn't make one, because Argo CD would then get a new one at every sync.

```sh
openssl rand -hex 32 | tr -d '\n' |
  kubectl --namespace adm-system create secret generic adm-lifecycle-token --from-file=token=/dev/stdin
```

### Storage with Longhorn

ADM uses two StorageClasses by these names. Set `numberOfReplicas` of `adm-replicated` to the number of Longhorn nodes, 3 at most. The RecurringJob gives the space of deleted files back every night, on every Longhorn volume without jobs of its own.

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: adm-replicated
  labels:
    app.kubernetes.io/managed-by: adm
provisioner: driver.longhorn.io
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
mountOptions:
  - noinit_itable
parameters:
  numberOfReplicas: "3"
  dataLocality: disabled
  disableRevisionCounter: "false"
  replicaSoftAntiAffinity: disabled
  fsType: ext4
  dataEngine: v1
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: adm-scratch
  labels:
    app.kubernetes.io/managed-by: adm
provisioner: driver.longhorn.io
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
allowVolumeExpansion: true
mountOptions:
  - noinit_itable
parameters:
  numberOfReplicas: "1"
  dataLocality: strict-local
  mkfsParams: -J size=16
  fsType: ext4
  dataEngine: v1
---
apiVersion: longhorn.io/v1beta2
kind: RecurringJob
metadata:
  name: adm-filesystem-trim
  namespace: longhorn-system
  labels:
    app.kubernetes.io/managed-by: adm
spec:
  name: adm-filesystem-trim
  task: filesystem-trim
  cron: 0 4 * * *
  groups:
    - default
  retain: 0
  concurrency: 2
  labels: {}
```

Longhorn also needs three settings, which belong to its own installation. These are the values for Longhorn's chart:

```yaml
defaultSettings:
  storageMinimalAvailablePercentage: 15
  storageOverProvisioningPercentage: 2500
  removeSnapshotsDuringFilesystemTrim: true
```

They count for the whole cluster. [Workspace storage](https://github.com/NWylynko/agentic-dev-machines/blob/main/deploy/storage.md) says why ADM needs them. If Longhorn is installed already, check in its UI that they changed.

### Storage without Longhorn

ADM does [less without it](https://github.com/NWylynko/agentic-dev-machines/blob/main/deploy/storage.md#without-longhorn). Make the same two classes as copies of classes that your cluster has. This is k3s's `local-path`:

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: adm-replicated
  labels:
    app.kubernetes.io/managed-by: adm
  annotations:
    adm.dev/copied-from: local-path
    adm.dev/node-local: accepted
provisioner: rancher.io/local-path
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: adm-scratch
  labels:
    app.kubernetes.io/managed-by: adm
  annotations:
    adm.dev/copied-from: local-path
provisioner: rancher.io/local-path
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
```

- **Another class:** put its name in `adm.dev/copied-from`, and copy its `provisioner`, and `parameters`, `mountOptions`, `allowVolumeExpansion` and `allowedTopologies` if it has them. Keep `reclaimPolicy` and `volumeBindingMode` as they are here.
- **`adm.dev/node-local: accepted`** is only for `local-path` as `adm-replicated`. With it you accept that a workspace, and ADM's own state, can't leave their node and are lost with its disk.
- **Set the value** `storage.repositoryBasesAccessMode` to `ReadWriteOnce`.

A class can't be changed later, only deleted and made again. Volumes that exist keep working.

## Install

`DIRECTORY` is the chart.

```sh
helm install adm DIRECTORY --namespace adm-system
```

Then, on your own machine, with [`adm` of the same release](https://github.com/NWylynko/agentic-dev-machines/blob/main/docs/installation.md):

```sh
adm connect
```

## Values

| Value | Default | What it is |
| --- | --- | --- |
| `externalMcp.url` | empty | The public URL of the external MCP for Claude, `https://HOST/mcp`. Empty: it isn't served |
| `storage.className` | `adm-replicated` | The StorageClass of ADM's own state. Can't change after the install |
| `storage.repositoryBasesAccessMode` | `ReadWriteMany` | `ReadWriteOnce` without Longhorn. Can't change after the install |

**When you set or clear the URL,** Helm starts or removes the external MCP. When you change it to another one, restart it, because it reads the URL at its start: `kubectl --namespace adm-system rollout restart deployment/adm-external-mcp`.

## What the chart doesn't do

- **Agent slots with Kueue:** `adm setup` makes the Cohort `adm-coding-agents`, which counts slots per live node. The chart doesn't.

## Uninstall

`helm uninstall adm --namespace adm-system` keeps the claims `adm-lifecycle-state` and `adm-repository-bases`, the token and all workspaces. Installing again under the same release name takes the claims back. To lose ADM's state for good, delete the claims yourself.
