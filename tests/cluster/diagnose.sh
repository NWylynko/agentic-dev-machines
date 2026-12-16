#!/bin/sh
# Everything needed to debug a failed cluster run, printed to the CI log.
export KUBECONFIG="$HOME/.kube/config"
adm="$HOME/.local/bin/adm"
section() { printf '\n==== %s\n' "$*"; }
section "disk"; df -h /
section "nodes"; kubectl get nodes -o wide
section "pods"; kubectl get pods -A -o wide
for ns in $(kubectl get ns -o name | cut -d/ -f2 | grep '^adm-'); do
  section "namespace $ns"
  kubectl -n "$ns" get pods,pvc -o wide
  kubectl -n "$ns" describe pods | tail -60
  for pod in $(kubectl -n "$ns" get pods -o name); do
    section "logs $ns $pod"
    kubectl -n "$ns" logs "$pod" --all-containers --timestamps --tail=200
  done
done
section "events"; kubectl get events -A --sort-by=.lastTimestamp | tail -80
section "adm system-log"; "$adm" system-log 2>&1 | tail -200
section "adm list"; "$adm" list 2>&1
section "outside services (fake GitHub and Anthropic)"; tail -100 /tmp/outside-services.log
if kubectl get crd workloads.kueue.x-k8s.io >/dev/null 2>&1; then
  section "Kueue (agent queue, ADM-184)"
  kubectl get clusterqueues,localqueues,workloads -A -o wide
  kubectl get workloads.kueue.x-k8s.io -A -o yaml | grep -E '^  name|namespace:|priority:|type:|status:|message:' | head -120
  kubectl -n kueue-system logs deploy/kueue-controller-manager --tail=100
fi
