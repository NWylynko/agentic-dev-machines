#!/bin/sh
# Brings up a throwaway single-node cluster on this disposable CI runner the
# way homelab runs (same k3s and Longhorn versions), then installs ADM release
# TAG with the real install.sh and answers `adm setup` like a person would.
# Usage: tests/cluster/up.sh TAG
set -eu
tag=${1:?usage: tests/cluster/up.sh RELEASE_TAG}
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

step "ADM $tag from install.sh"
curl -fsSL "https://github.com/NWylynko/agentic-dev-machines/releases/download/$tag/install.sh" |
  sh -s -- --version "$tag" --no-setup
adm="$HOME/.local/bin/adm"

step "adm setup: release images, adm-replicated, no default model, this machine's timezone, install"
printf '\n\n\n\n\nyes\n' | "$adm" setup
"$adm" doctor
