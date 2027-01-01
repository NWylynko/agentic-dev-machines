# Installation and updates

ADM installs on macOS x86_64/arm64 and Linux amd64/arm64 clients. Linux needs glibc 2.34 or newer, for example Debian 12 or Ubuntu 22.04. Each client uses its existing Kubernetes access, including access over Tailscale, to connect to the same cluster workspaces.

The client needs Node.js 24+, `curl`, `tar`, a SHA-256 utility, and `kubectl` configured for the cluster. Installing or updating the cluster controller also needs permission to manage its namespace and RBAC, and a cluster with [everything below](#what-the-cluster-needs). No systemd or launchd service is required. The installer does not install system packages or a storage backend. Repository discovery needs Git and authenticated `gh`.

## What the cluster needs

`adm setup` checks this list before it changes anything, and names everything that is missing at once. `adm doctor` shows the same list for an installation.

| Needed | Why | What to do |
| --- | --- | --- |
| **Kubernetes 1.33 or later** | ADM reads the cluster's Service range from ServiceCIDR objects, resizes running Pods in place, and uses user namespaces. All three are on by default from 1.33. | Upgrade every node |
| **Linux amd64 nodes** | ADM's images are built for `linux/amd64` only. | Taint other nodes `NoSchedule` |
| **User namespaces for Pods** | Each coding workspace's Docker engine runs in a Pod with a user namespace of its own. | Linux 6.3 or later, and containerd 2.0 or CRI-O 1.25 with runc 1.2 or crun 1.9 |
| **Privileged Pods that can run rootless Docker** | The Docker engine and the `/repos` filesystem need them. | Don't enforce a stricter Pod Security level than `privileged` on ADM's namespaces (`adm-*`). On Ubuntu 24.04 nodes, set `kernel.apparmor_restrict_unprivileged_userns=0` |
| **Pod and Service addresses that ADM can read** | Workspaces are [kept from the cluster's own addresses](operations.md#what-a-workspace-can-reach). | A network plugin that uses each node's `spec.podCIDRs` |
| **Network policy that is enforced** | Without it, workspaces can reach each other and your private network. Kubernetes accepts the policies and says nothing. | k3s enforces it. Calico and Cilium do too, but aren't tested with ADM. Plain flannel doesn't |
| **Longhorn** | Workspace files, scratch disks and disk reports use it. | Install it first, with its node packages: `open-iscsi`, and an NFSv4 client such as `nfs-common`. See [storage](../deploy/storage.md). Or choose to [do without it](../deploy/storage.md#without-longhorn) |
| **Storage that isn't tied to one node** | A workspace moves to another node when its own is lost. | Keep `adm-replicated`, which setup creates. `local-path` is refused, unless you accept it without Longhorn |
| **A volume that several nodes can mount** | All workspaces share one copy of each repository. | A StorageClass with ReadWriteMany. `adm-replicated` has it with Longhorn. Without, each workspace keeps its own copy |

**Some of these can't be read from the cluster.** They show as "not checked" until something proves them. "Left out" is what you chose to do without:

- **Rootless Docker:** met once a workspace's Docker engine runs on every node.
- **Network policy:** `adm doctor` has a Pod of ADM's own try to reach a running workspace that must turn it away. Before the first workspace runs, `adm setup` can't tell. If the check can't run, setup warns and goes on, so that it can repair those Pods.
- **The shared volume:** setup makes it, and stops with the reason if it can't.
- **Whether other storage than Longhorn survives losing a node:** ADM never knows.

The check looks at the nodes that take workspaces, so not at one with a `NoSchedule` taint of its own, such as a control plane.

## Install and configure

```sh
curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh | sh
```

The script selects a native release archive (`adm-linux-amd64.tar.gz`, `adm-linux-arm64.tar.gz`, `adm-darwin-amd64.tar.gz`, or `adm-darwin-arm64.tar.gz`) and verifies it against the release's `SHA256SUMS`. Successful `main` builds publish all supported client archives together. Each contains the native CLI and Node production dependencies for that platform. No checkout or build toolchain is needed.

The commands are installed in `$HOME/.local/bin`. Add that directory to your PATH if needed. The installation lives under `$XDG_DATA_HOME/adm/install`, or `$HOME/.local/share/adm/install` when XDG_DATA_HOME is unset. Versioned runtime files are separate from workspace and lifecycle-service state.

First interactive installation opens `adm setup`. With no terminal, or with `--no-setup`, installation prints the command to run later. Setup asks for the workspace images and storage class, then offers to install or update the cluster controller; the default answer is yes.

Settings are nonsecret JSON at `$XDG_CONFIG_HOME/adm/config.json`, normally `$HOME/.config/adm/config.json`. They include image/storage/model defaults and, after setup, whether the client should use its command-scoped Kubernetes forward, plus namespace, kubectl command, and selected kubeconfig paths. Explicit lifecycle URLs remain available for advanced connections and override saved settings. Setup saves settings only after rollout and an authenticated API check succeed. It keeps your selected Kubernetes context and saves an explicit image reference. `adm update` advances a saved image from the ADM release repository to the new release, so workspaces created afterwards run the updated runner; an image from any other repository is your own choice and is kept.

```sh
adm setup
adm list
```

Run `adm connect` on another client that should use an existing installation. It checks authenticated access and saves this client's kubeconfig, namespace, and kubectl selection. It does not install or modify cluster resources.

Provider login is performed inside a selected workspace and is kept on its private volume. Workspaces always create their durable agent; a model can be selected later in `adm attach` with `/model`.

Authenticate once for the ADM installation with `adm login [PROVIDER]`; omitting the provider opens Pi's provider and authentication-method selectors. Use `adm logout PROVIDER` to revoke that shared login. The lifecycle deployment stores provider credentials on its persistent state volume and resolves request auth only after validating the workspace's projected lifecycle identity. Workspace-scoped `--credential-env` Secret references remain available for explicit workspace environment configuration, but are separate from shared provider authentication. Do not put values in ADM config, service files, or project `.env` files.

## In-cluster lifecycle owner

The CLI uses the in-cluster lifecycle API for workspace creation, deletion, and directory reads. `adm setup` applies its namespace, service account and RBAC, persistent state claim, single-owner Deployment, and private ClusterIP Service. It uses the selected image for both controller containers and the selected StorageClass for its state claim, then waits for rollout. The cluster must be able to obtain that image. Setup rejects the node-local `local-path` provisioner for controller state, unless you accept it when you [install without Longhorn](../deploy/storage.md#without-longhorn). It first checks [what the cluster needs](#what-the-cluster-needs) and changes nothing when something is missing.

Setup generates the internal lifecycle credential only when the `adm-system/adm-lifecycle-token` Secret is missing, and reuses an existing Secret. The CLI reads that credential into memory through the selected host kubeconfig. The default flow creates no local token file and stores no token value in ADM config or a service unit. This credential is separate from provider credentials; workspace Pods receive their own projected identities.

Ordinary commands open an ephemeral loopback forward to the private lifecycle Service, fetch its bearer credential from the Kubernetes Secret into memory, and close only their own `kubectl` process on exit. The lifecycle operation, agent turn, workspace files, and history remain in Kubernetes when the client disconnects.

Automatic setup uses namespace `adm-system`; the local port is selected by kubectl for each command. An explicit `--lifecycle-url` or `ADM_LIFECYCLE_URL` selects a separately managed connection with no automatic fallback. A custom namespace uses `--lifecycle-namespace`. Declining controller installation changes workspace defaults without installing cluster resources. The [lifecycle API guide](lifecycle-api.md) describes the API and authentication boundary.

Process tests cover automatic installation, credential reuse, command-scoped forwarding, connection verification, and visible rollout failures against Kubernetes/HTTP fixtures. [Portable Linux client checks](client-validation-2026-10-18.md) verify independent connections and continued Pod work against the existing controller. Native macOS/arm64 execution remains unverified. See [setup validation](setup-validation-2026-10-17.md) for the older exact image/manifest combination and remaining limits.

### Advanced manual installation

The release includes Kubernetes manifests at `$XDG_DATA_HOME/adm/install/current/deploy/lifecycle`, normally `$HOME/.local/share/adm/install/current/deploy/lifecycle`. Both controller images are pinned to the release image, and packaging preserves Kubernetes token-file permissions. From a checkout, use `deploy/lifecycle`; its source image reference is `latest`. Adapt the manifests consistently when choosing a custom namespace.

For a manually managed credential, have your secret manager provide a protected client-token file and the matching Kubernetes Secret `adm-lifecycle-token`, key `token`, in `adm-system`. Keep values out of shell history, manifests, and repository files. For a fresh manually managed installation:

```sh
kubectl create namespace adm-system --dry-run=client -o yaml | kubectl apply -f -
kubectl -n adm-system create secret generic adm-lifecycle-token --from-file=token=/secure/path/lifecycle-token
kubectl apply -k "${XDG_DATA_HOME:-$HOME/.local/share}/adm/install/current/deploy/lifecycle"
kubectl -n adm-system rollout status deployment/adm-lifecycle
kubectl -n adm-system port-forward service/adm-lifecycle 7433:7433
```

Supervise this manual port-forward separately and select the endpoint and protected token file:

```sh
export ADM_LIFECYCLE_URL=http://127.0.0.1:7433
export ADM_LIFECYCLE_TOKEN_FILE=/secure/path/lifecycle-token
adm doctor
adm list
```

An explicit `--lifecycle-token-file` or `ADM_LIFECYCLE_TOKEN_FILE` overrides the Kubernetes credential source. Passing it to `adm setup` also uses that credential when creating a missing Secret; setup rejects a mismatch with an existing Secret rather than rotating it. The service token grants full lifecycle API access; keep it on trusted management clients and out of workspace Pods. `/health` is public, so use `adm list` to verify authentication too.

If `adm list` reports `Connection refused`, run `adm setup` or inspect `kubectl -n adm-system get deployment,pods,service,pvc`. For Pods that are not ready, inspect `kubectl -n adm-system describe pod` and `kubectl -n adm-system logs deployment/adm-lifecycle`. A 401 response means the selected client credential does not match the running controller.

## When Helm installed ADM

An installation belongs to `adm` or to Helm, never to both: what `adm` applies over Helm's objects makes the next `helm upgrade` fail. ([ADM's Helm chart](../deploy/helm/README.md) isn't published yet.) `adm` knows Helm's by the annotation `adm.dev/installed-by: helm` on the Deployment `adm-lifecycle`, which the chart sets, also when Argo CD applies it. There:

| Command | What it does |
| --- | --- |
| `adm connect` | Connects this computer, as on any installation |
| `adm setup` | Changes nothing and points to `adm connect` |
| `adm update` | Installs the client of the release that the cluster runs, not the newest one. The cluster is upgraded with Helm; run `adm update` on each client after that |
| `adm external-mcp url URL` | Changes nothing and names the chart's value, `externalMcp.url`. Without a URL it shows the current one |
| `adm doctor` | Says that Helm installed ADM, and which release |

If `adm` can't read the annotation, these commands stop and change nothing. All others work as usual: they ask the lifecycle service, or change only workspaces.

**A client from before this check (ADM-312) doesn't know about Helm,** and its `adm setup` and `adm external-mcp url` overwrite what Helm installed. Use the client of the release that the chart installs. An older client's `adm update` is safe: it first installs the newest client, which then does what the table says.

## Update or pin a version

Rerun the install command to get the latest release. ADM is released from `main` up to four times a day, after a full test run ([Release runs](operations.md#release-runs)). Each release is named `sha-<commit>` and has matching `adm-control`, `adm-repositories`, `adm-workspace`, `adm-code`, and `adm-bot` images. An image with a `sha-` tag that isn't on the Releases page was built but not fully tested. Optional `v*` tags publish pinned versions without changing the installer's default release.

`adm update` installs the selected CLI release, extends active runtime leases for a bounded controller maintenance window, waits for each active runtime to confirm that extension, then updates the owned controller and shared services to the release's pinned image. If a runtime cannot confirm the extension, the controller rollout does not start. The rollout replaces the lifecycle Pod, which breaks every existing port-forward (including a separate `adm lifecycle-forward`), so ADM retries its authenticated API check on connection failures for up to 60 seconds, logging each attempt, then completes the maintenance window so another update can begin immediately. If anything fails after the window opened (runtime acknowledgement, controller rollout, verification), ADM cancels the window before reporting the error, so workspaces that acknowledged it are not restarted when it expires. A new controller that doesn't start is replaced by the previous one first ([how](operations.md#release-runs)). If even the cancellation cannot reach the controller, ADM prints the window ID and expiry. The open window ID is kept in `update-maintenance.json` in the client state directory until the window ends, so retrying `adm update` resumes that window instead of being refused. A runtime whose acknowledgement arrives after its window ended, while its lease is still valid, is answered `{"acknowledged":false,"reason":"window-ended"}` and keeps running. Active workspace Pods and agent turns continue through this default update. The installer validates the download before activation, retains previous runtime directories, and preserves configuration. A controller update retains its credential and persistent state claim; a claim's StorageClass cannot be changed in place.

**Updating from a release before ADM-161** gives the workspaces that already run a tighter network policy ([What a workspace can reach](operations.md#what-a-workspace-can-reach)). `adm update` stops first and names them, and nothing changes until you say which ones use the cluster's Kubernetes API (`kubectl`):

```sh
ADM_KUBERNETES_API_WORKSPACES=lab,homelab adm update   # or =none
```

It works with the client you have now. The update stores the answer in `kubernetes-api-workspaces` before it changes any workspace's policy, so those workspaces never lose the API. Private addresses that workspaces use are opened after the update with `egress-allowed-cidrs`; until then they are closed.

`adm update` never changes a workspace's images. Existing workspace images change only when requested explicitly with `adm update-workspace NAME|ID [NAME|ID...]`, which uses the images of the installed release (a workspace on a [custom image](custom-images.md) gets the `latest` build of that image) and installs nothing itself (run `adm update` first to move to a newer one). `adm list` shows each workspace's release. That operation updates the selected role image, workspace base, and repository sidecar image together, waits for its rollout, and verifies a ready Pod on the requested image has acquired its current lifecycle runtime lease before reporting success. It interrupts the selected agent, unless the workspace is already current: then nothing is changed and it keeps running. Workspace ID, repository files, and history remain on the existing workspace volume. Repeat the same `--operation-id` to resume a selected workspace update whose durable operation failed; the operation ID can only be used with exactly one selected workspace (`adm update-workspace ID --operation-id OP`; a failure prints it). Other workspaces keep their current images and running agents.

Closing terminal attachments detaches; it does not delete workspaces. Use `adm destroy NAME` to delete a workspace and stop its owned work.

To select a release or skip guided setup:

```sh
curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh -o /tmp/adm-install.sh
sh /tmp/adm-install.sh --version v0.1.0 --no-setup
```

`v0.1.0` is an example: choose a version or `sha-<commit>` from [Releases](https://github.com/NWylynko/agentic-dev-machines/releases). `--base-url URL` selects an explicit alternative release asset directory. There is no source-build or provider fallback when a download or prerequisite fails.

The installer refuses to overwrite an existing unmanaged `adm` or `adm-repositories` command. This early-alpha design does not migrate host-runner state or configuration. Retire an older installation separately before using the in-cluster lifecycle design.

## zsh completions

Generate the completion file with the installed `adm` and add its directory to zsh's function path:

```sh
mkdir -p ~/.zfunc
adm completions zsh > ~/.zfunc/_adm
```

Add these lines to `~/.zshrc` (or merge them with an existing completion setup), then open a new shell or run `source ~/.zshrc`:

```zsh
fpath=(~/.zfunc $fpath)
autoload -Uz compinit
compinit
```

After upgrading `adm`, regenerate `~/.zfunc/_adm` with `adm completions zsh > ~/.zfunc/_adm` to pick up new commands and options. The command prints the script to standard output and does not edit shell configuration.

## Developing from source

Contributors still use the checkout with Node.js 24+, Rust, and Go as pinned in `packages/repositories/go.mod`:

```sh
npm ci
cargo run -- setup
cargo run -- doctor
cargo run -- create my-project
```

`--project-dir` / `ADM_PROJECT_DIR` explicitly select a development checkout. Installed binaries normally discover the matching runtime beside their executable. The release bundle carries the five matching role image references; source development defaults to their published `latest` tags. Pass `--role coding --image IMAGE` or `--role bot --image IMAGE` to select a custom agent image.
