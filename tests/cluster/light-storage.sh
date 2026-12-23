#!/bin/sh
# Puts tests/cluster/light-storage.yaml on this cluster (ADM-243).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
# Longhorn's own kinds that ADM reads, without its controllers.
for kind in "nodes Node" "volumes Volume" "replicas Replica" "settings Setting" "recurringjobs RecurringJob"; do
  plural=${kind% *}
  cat <<YAML
---
apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: $plural.longhorn.io}
spec:
  group: longhorn.io
  scope: Namespaced
  names: {plural: $plural, singular: $(echo "${kind#* }" | tr '[:upper:]' '[:lower:]'), kind: ${kind#* }}
  versions:
    - name: v1beta2
      served: true
      storage: true
      schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}
YAML
done | kubectl apply -f -
kubectl apply -f "$here/light-storage.yaml"
kubectl wait --for=condition=Established crd/nodes.longhorn.io crd/settings.longhorn.io crd/recurringjobs.longhorn.io --timeout=60s
node=$(kubectl get nodes -o jsonpath='{.items[0].metadata.name}')
{
  df --output=size,avail -B1 / | tail -1 | {
    read -r size available
    echo "{apiVersion: longhorn.io/v1beta2, kind: Node, metadata: {name: $node, namespace: longhorn-system}, status: {diskStatus: {disk: {storageMaximum: $size, storageAvailable: $available}}}}"
  }
  for setting in storage-minimal-available-percentage storage-over-provisioning-percentage remove-snapshots-during-filesystem-trim; do
    printf -- '---\n{apiVersion: longhorn.io/v1beta2, kind: Setting, metadata: {name: %s, namespace: longhorn-system}, value: ""}\n' "$setting"
  done
} | kubectl apply -f -
kubectl -n longhorn-system rollout status ds/light-storage --timeout=300s
