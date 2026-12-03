#!/bin/sh
# Brings up a throwaway single-node cluster on this disposable CI runner the
# way homelab runs (same k3s and Longhorn versions), then installs ADM with the
# real install.sh and answers `adm setup` like a person would. GitHub and
# Anthropic, the only outside services, are fakes in namespace adm-ci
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
kubectl wait --for=condition=Ready node --all --timeout=300s

step "Longhorn $LONGHORN_VERSION"
kubectl apply -f "https://raw.githubusercontent.com/longhorn/longhorn/$LONGHORN_VERSION/deploy/longhorn.yaml"
kubectl -n longhorn-system rollout status ds/longhorn-manager --timeout=900s
kubectl -n longhorn-system rollout status deploy/longhorn-driver-deployer --timeout=900s
# The deployer registers the CSI driver after it rolls out.
i=0
until kubectl get csidriver driver.longhorn.io >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 180 ] || { echo "Longhorn CSI driver never registered" >&2; exit 1; }
  sleep 5
done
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

step "fake GitHub and Anthropic (namespace adm-ci)"
kubectl create namespace adm-ci
kubectl -n adm-ci create secret generic outside-services --from-literal=CLUSTER_GITHUB_TOKEN="$CLUSTER_GITHUB_TOKEN"
kubectl -n adm-ci create configmap outside-services \
  --from-file="$here/outside-services.mjs" --from-file="$here/../../image/claude-tui-fake-api.mjs"
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: { name: outside-services, namespace: adm-ci }
spec:
  selector: { matchLabels: { app: outside-services } }
  template:
    metadata: { labels: { app: outside-services } }
    spec:
      containers:
        - name: fake
          image: node:24.18.0-slim
          command: ["node", "/app/outside-services.mjs"]
          envFrom: [{ secretRef: { name: outside-services } }]
          ports: [{ containerPort: 8080 }]
          readinessProbe: { tcpSocket: { port: 8080 }, periodSeconds: 1 }
          volumeMounts: [{ name: app, mountPath: /app }]
      volumes: [{ name: app, configMap: { name: outside-services } }]
---
apiVersion: v1
kind: Service
metadata: { name: outside-services, namespace: adm-ci }
spec:
  selector: { app: outside-services }
  ports: [{ port: 8080, targetPort: 8080 }]
YAML
kubectl -n adm-ci rollout status deploy/outside-services --timeout=300s

step "ADM from $installer"
curl -fsSL "$installer" | sh -s -- "$@" --no-setup
adm="$HOME/.local/bin/adm"

step "adm setup: release images, adm-replicated, no default model, this machine's timezone, install"
printf '\n\n\n\n\nyes\n' | "$adm" setup

step "point ADM at the fakes and write the GitHub and Claude logins"
fake=http://outside-services.adm-ci.svc.cluster.local:8080
kubectl -n adm-system create configmap adm-outside-services \
  --from-literal=ADM_GITHUB_API_URL="$fake/github" \
  --from-literal=ANTHROPIC_BASE_URL="$fake"
kubectl -n adm-system exec deploy/adm-lifecycle -c provider-auth -- env CLUSTER_GITHUB_TOKEN="$CLUSTER_GITHUB_TOKEN" node --input-type=module -e "
  import { readFileSync, writeFileSync } from 'node:fs';
  const dir = '/var/lib/adm/provider-auth';
  writeFileSync(dir + '/github.json', JSON.stringify({ token: process.env.CLUSTER_GITHUB_TOKEN, account: 'adm-ci', loggedInAt: new Date().toISOString() }), { mode: 0o600 });
  let auth = {};
  try { auth = JSON.parse(readFileSync(dir + '/auth.json', 'utf8')); } catch {}
  auth.claude = { type: 'oauth', access: 'sk-ant-oat01-adm-ci-cluster', refresh: 'adm-ci-refresh', expires: Date.now() + 30 * 86400000 };
  writeFileSync(dir + '/auth.json', JSON.stringify(auth), { mode: 0o600 });
"
kubectl -n adm-system rollout restart deploy/adm-lifecycle
kubectl -n adm-system rollout status deploy/adm-lifecycle --timeout=300s
"$adm" doctor
