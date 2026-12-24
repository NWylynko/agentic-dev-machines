#!/bin/sh
# Brings up a throwaway single-node cluster on this disposable CI runner the
# way homelab runs (same k3s and Longhorn versions), then installs ADM with the
# real install.sh and answers `adm setup` like a person would. GitHub and
# Anthropic, the only outside services, are fakes on this host
# (outside-services.mjs); ADM reaches them through ConfigMap
# adm-outside-services, and the two cluster logins are written as
# `adm repos login github` and `adm login claude` would write them.
# Usage: tests/cluster/up.sh --version TAG      a published release
#        tests/cluster/up.sh --base-url URL     this build's release assets
# CLUSTER_STORAGE=light leaves Longhorn out and installs ADM on k3s's own
# local-path (ADM-295); storage.test.mjs needs Longhorn.
set -eu
case "${1:-}" in
  --version) installer="https://github.com/NWylynko/agentic-dev-machines/releases/download/${2:?release tag}/install.sh" ;;
  --base-url) installer="${2:?release asset URL}/install.sh" ;;
  *) echo "usage: tests/cluster/up.sh --version TAG | --base-url URL" >&2; exit 2 ;;
esac
storage=${CLUSTER_STORAGE:-longhorn}
case "$storage" in longhorn | light) ;; *) echo "CLUSTER_STORAGE is longhorn or light, not $storage" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
. "$here/wait.sh"
. "$here/download.sh"
# Both installers download with curl themselves, so they get its settings too.
downloads=$(mktemp -d)
curl_tries_again "$downloads"
K3S_VERSION=v1.36.5+k3s1
LONGHORN_VERSION=v1.13.0
step() { printf '\n== %s\n' "$*"; }

# Deleting the runner's unused toolchains takes 1 to 3 minutes and a run needs
# about 20 GB (ADM-243), so only a runner that is short of disk does it.
free_gb=$(df --output=avail -BG / | tail -1 | tr -dc 0-9)
echo "$free_gb GB of disk free"
if [ "$free_gb" -lt 45 ]; then
  step "free runner disk for the workspace images"
  sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
fi

# The slow downloads run beside each other: these packages, k3s, and below
# every image the cluster is about to need.
if [ "$storage" = longhorn ]; then
  step "Longhorn's node packages, in the background: iSCSI for volumes, NFSv4 client for ReadWriteMany"
  (
    sudo apt-get update -qq
    sudo apt-get install -y -qq open-iscsi nfs-common
    sudo systemctl enable --now iscsid
  ) >/tmp/node-packages.log 2>&1 &
  node_packages=$!
fi

step "match homelab's Debian nodes: unprivileged user namespaces allowed"
# Ubuntu 24.04 (the runner) restricts them through AppArmor and Debian does
# not; each coding workspace's rootless Docker needs them.
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0

# The cluster's GitHub login is this job's GITHUB_TOKEN (read:packages): ADM
# also pulls private images with that login (src/registry_pull.rs), so ghcr.io
# stays real while the fake answers GitHub's REST API for the same token.
: "${CLUSTER_GITHUB_TOKEN:?set CLUSTER_GITHUB_TOKEN to the job's GITHUB_TOKEN}"

step "k3s $K3S_VERSION"
download https://get.k3s.io "$downloads/k3s.sh"
CURL_HOME=$downloads INSTALL_K3S_VERSION=$K3S_VERSION INSTALL_K3S_EXEC="--disable traefik --write-kubeconfig-mode 644" sh "$downloads/k3s.sh"
mkdir -p "$HOME/.kube"
cp /etc/rancher/k3s/k3s.yaml "$HOME/.kube/config"
export KUBECONFIG="$HOME/.kube/config"
wait_for_node_ready 120

step "ADM from $installer"
download "$installer" "$downloads/install.sh"
CURL_HOME=$downloads sh "$downloads/install.sh" "$@" --no-setup
adm="$HOME/.local/bin/adm"

step "pull images ahead, in the background"
# Only a head start: whatever this misses, the kubelet pulls as always.
release=$(dirname "$(dirname "$(readlink -f "$adm")")")
longhorn="https://raw.githubusercontent.com/longhorn/longhorn/$LONGHORN_VERSION/deploy"
{
  if [ "$storage" = longhorn ] && download "$longhorn/longhorn-images.txt" "$downloads/longhorn-images.txt"; then
    grep -vE 'longhorn-(ui|cli)|backing-image|support-bundle' "$downloads/longhorn-images.txt" | sed 's,^,docker.io/,'
  fi
  for image in CONTROL_IMAGE WORKSPACE_IMAGE CODE_IMAGE BOT_IMAGE REPOSITORIES_IMAGE; do cat "$release/$image"; echo; done
} | grep . | xargs -P 4 -I{} sudo k3s crictl pull {} >/tmp/image-pulls.log 2>&1 &

if [ "$storage" = light ]; then
  step "no Longhorn, only k3s's local-path"
  "$adm" setup --help | grep -q -- --without-longhorn || { echo "this release needs Longhorn: use CLUSTER_STORAGE=longhorn" >&2; exit 1; }
  # k3s adds it a moment after its node is ready.
  wait_until 120 "k3s never made its StorageClass local-path" kubectl get storageclass local-path
else
  step "wait for the node packages"
  wait "$node_packages" || { cat /tmp/node-packages.log >&2; exit 1; }

  step "Longhorn $LONGHORN_VERSION"
  # One copy of each CSI sidecar and no web UI: more on the same node only take
  # CPU. This is the one difference from homelab's Longhorn.
  download "$longhorn/longhorn.yaml" "$downloads/longhorn.yaml"
  sed 's/^\( *\)- name: CSI_ATTACHER_IMAGE$/\1- {name: CSI_ATTACHER_REPLICA_COUNT, value: "1"}\n\1- {name: CSI_PROVISIONER_REPLICA_COUNT, value: "1"}\n\1- {name: CSI_RESIZER_REPLICA_COUNT, value: "1"}\n\1- {name: CSI_SNAPSHOTTER_REPLICA_COUNT, value: "1"}\n&/' "$downloads/longhorn.yaml" |
    kubectl apply -f -
  kubectl -n longhorn-system scale deploy/longhorn-ui --replicas=0
  kubectl -n longhorn-system rollout status ds/longhorn-manager --timeout=900s
  kubectl -n longhorn-system rollout status deploy/longhorn-driver-deployer --timeout=900s
  # The deployer creates the CSI driver and its plugin DaemonSet after it rolls out.
  wait_until 900 "Longhorn CSI driver never registered" kubectl get csidriver driver.longhorn.io
  wait_until 300 "Longhorn never created ds/longhorn-csi-plugin" kubectl -n longhorn-system get ds/longhorn-csi-plugin
  kubectl -n longhorn-system rollout status ds/longhorn-csi-plugin --timeout=900s

  step "StorageClass adm-replicated (homelab's parameters, one replica on one node)"
  kubectl apply -f - <<'YAML'
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: adm-replicated
provisioner: driver.longhorn.io
allowVolumeExpansion: true
reclaimPolicy: Delete
volumeBindingMode: WaitForFirstConsumer
parameters:
  numberOfReplicas: "1"
  dataLocality: disabled
  dataEngine: v1
  fsType: ext4
  disableRevisionCounter: "false"
  replicaSoftAntiAffinity: disabled
YAML
fi

step "fake GitHub and Anthropic, outside the cluster like the real ones"
# On this host, at a private address of its own that is not the node's, like a
# server on the owner's network: workspaces reach no private address until
# egress-allowed-cidrs opens it (ADM-161), set below as an owner would. The
# second address stays closed, for the test that it is.
# Log: /tmp/outside-services.log.
outside_address=10.99.0.1
sudo ip address add "$outside_address/32" dev lo
sudo ip address add 10.99.0.2/32 dev lo
nohup node "$here/outside-services.mjs" >/tmp/outside-services.log 2>&1 &
i=0
until curl -fs "http://$outside_address:8080/requests" >/dev/null; do
  i=$((i + 1)); [ "$i" -lt 50 ] || { cat /tmp/outside-services.log >&2; exit 1; }
  sleep 0.2
done

step "point ADM at the fakes"
# Before setup, so the lifecycle's first start already has them.
fake="http://$outside_address:8080"
kubectl apply -f - <<YAML
apiVersion: v1
kind: Namespace
metadata: {name: adm-system}
---
apiVersion: v1
kind: ConfigMap
metadata: {name: adm-outside-services, namespace: adm-system}
data: {ADM_GITHUB_API_URL: "$fake/github", ANTHROPIC_BASE_URL: "$fake"}
YAML

step "adm setup: release images, adm-replicated, install"
# Enter takes each default. The fifth is for a --version from before ADM-153,
# which also asks for a timezone; setup now asks four questions.
answers='\n\n\n\n\n'
if [ "$storage" = longhorn ]; then
  printf "$answers" | "$adm" setup
else
  # Without the options setup stops and names them, and nothing is changed.
  objects() { kubectl get storageclass -o name; kubectl -n adm-system get all,pvc,secret -o name; }
  before=$(objects)
  if printf "$answers" | "$adm" setup >/tmp/setup-refused.log 2>&1; then echo "setup went on without Longhorn, unasked" >&2; exit 1; fi
  cat /tmp/setup-refused.log
  grep -q -- "--without-longhorn --work-storage-class NAME --scratch-storage-class NAME" /tmp/setup-refused.log
  [ "$before" = "$(objects)" ] || { echo "a setup that stopped changed the cluster" >&2; exit 1; }
  printf "$answers" | "$adm" setup --without-longhorn --work-storage-class local-path --scratch-storage-class local-path --allow-node-local-storage
fi

step "let workspaces reach the fakes' private address"
# A --version from before ADM-161 has no such setting and blocks no private address.
if "$adm" settings </dev/null | grep -q egress-allowed-cidrs; then
  "$adm" settings set egress-allowed-cidrs "$outside_address/32"
fi

step "write the GitHub and Claude logins"
# provider-auth makes its folder only when it arms, on its first request if it
# started before the lifecycle had an owner, so setup can finish first (ADM-223).
kubectl -n adm-system exec deploy/adm-lifecycle -c provider-auth -- env CLUSTER_GITHUB_TOKEN="$CLUSTER_GITHUB_TOKEN" node --input-type=module -e "
  import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
  const dir = '/var/lib/adm/provider-auth';
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(dir + '/github.json', JSON.stringify({ token: process.env.CLUSTER_GITHUB_TOKEN, account: 'adm-ci', loggedInAt: new Date().toISOString() }), { mode: 0o600 });
  let auth = {};
  try { auth = JSON.parse(readFileSync(dir + '/auth.json', 'utf8')); } catch {}
  auth.claude = { type: 'oauth', access: 'sk-ant-oat01-adm-ci-cluster', refresh: 'adm-ci-refresh', expires: Date.now() + 30 * 86400000 };
  writeFileSync(dir + '/auth.json', JSON.stringify(auth), { mode: 0o600 });
"
# provider-auth read its logins at its start: end it, and the kubelet starts it
# again in the same Pod. The lifecycle keeps running.
kubectl -n adm-system exec deploy/adm-lifecycle -c provider-auth -- node -e 'process.kill(1, "SIGTERM")'
claude_login_read() { "$adm" doctor | grep -q "claude: authenticated"; }
wait_until 120 "provider auth never answered with the written logins" claude_login_read
"$adm" doctor
