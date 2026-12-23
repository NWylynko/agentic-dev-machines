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
set -eu
case "${1:-}" in
  --version) installer="https://github.com/NWylynko/agentic-dev-machines/releases/download/${2:?release tag}/install.sh" ;;
  --base-url) installer="${2:?release asset URL}/install.sh" ;;
  *) echo "usage: tests/cluster/up.sh --version TAG | --base-url URL" >&2; exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
. "$here/wait.sh"
K3S_VERSION=v1.36.5+k3s1
LONGHORN_VERSION=v1.13.0
step() { printf '\n== %s\n' "$*"; }

step "free runner disk for the workspace images"
sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
df -h /

step "Longhorn node prerequisites: iSCSI for volumes, NFSv4 client for ReadWriteMany"
sudo apt-get update -qq
sudo apt-get install -y -qq open-iscsi nfs-common
sudo systemctl enable --now iscsid

step "match homelab's Debian nodes: unprivileged user namespaces allowed"
# Ubuntu 24.04 (the runner) restricts them through AppArmor and Debian does
# not; each coding workspace's rootless Docker needs them.
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0

# The cluster's GitHub login is this job's GITHUB_TOKEN (read:packages): ADM
# also pulls private images with that login (src/registry_pull.rs), so ghcr.io
# stays real while the fake answers GitHub's REST API for the same token.
: "${CLUSTER_GITHUB_TOKEN:?set CLUSTER_GITHUB_TOKEN to the job's GITHUB_TOKEN}"

step "k3s $K3S_VERSION"
curl -sfL https://get.k3s.io |
  INSTALL_K3S_VERSION=$K3S_VERSION INSTALL_K3S_EXEC="--disable traefik --write-kubeconfig-mode 644" sh -
mkdir -p "$HOME/.kube"
cp /etc/rancher/k3s/k3s.yaml "$HOME/.kube/config"
export KUBECONFIG="$HOME/.kube/config"
wait_for_node_ready 120

step "Longhorn $LONGHORN_VERSION"
kubectl apply -f "https://raw.githubusercontent.com/longhorn/longhorn/$LONGHORN_VERSION/deploy/longhorn.yaml"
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

step "fake GitHub and Anthropic, outside the cluster like the real ones"
# On this host, reached by the node's IP: workspace NetworkPolicy lets Pods
# reach the internet but no Pod or Service address, so an in-cluster fake is
# unreachable from workspaces. Log: /tmp/outside-services.log.
node_ip=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
nohup node "$here/outside-services.mjs" >/tmp/outside-services.log 2>&1 &
i=0
until curl -fs "http://$node_ip:8080/requests" >/dev/null; do
  i=$((i + 1)); [ "$i" -lt 50 ] || { cat /tmp/outside-services.log >&2; exit 1; }
  sleep 0.2
done

step "ADM from $installer"
curl -fsSL "$installer" | sh -s -- "$@" --no-setup
adm="$HOME/.local/bin/adm"

step "adm setup: release images, adm-replicated, install"
# Enter takes each default. The fifth is for a --version from before ADM-153,
# which also asks for a timezone; setup now asks four questions.
printf '\n\n\n\n\n' | "$adm" setup

step "point ADM at the fakes and write the GitHub and Claude logins"
fake="http://$node_ip:8080"
kubectl -n adm-system create configmap adm-outside-services \
  --from-literal=ADM_GITHUB_API_URL="$fake/github" \
  --from-literal=ANTHROPIC_BASE_URL="$fake"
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
kubectl -n adm-system rollout restart deploy/adm-lifecycle
kubectl -n adm-system rollout status deploy/adm-lifecycle --timeout=300s
"$adm" doctor
