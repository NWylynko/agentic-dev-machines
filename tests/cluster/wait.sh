# Bounded waits for tests/cluster/up.sh, sourced. `kubectl wait` and
# `kubectl rollout status` fail at once on something that doesn't exist yet
# (`--all` with no match: "no matching resources found"), so anything created
# by someone else (k3s, Longhorn's driver deployer) is waited for to exist
# first. Test: tests/cluster/wait.test.mjs.

# wait_until SECONDS MESSAGE COMMAND...: run COMMAND every second until it
# succeeds; after SECONDS tries print MESSAGE and fail.
wait_until() {
  wait_seconds=$1 wait_message=$2
  shift 2
  wait_tries=0
  until "$@" >/dev/null 2>&1; do
    wait_tries=$((wait_tries + 1))
    [ "$wait_tries" -lt "$wait_seconds" ] || { echo "$wait_message" >&2; return 1; }
    sleep 1
  done
}

node_registered() { [ -n "$(kubectl get nodes -o name)" ]; }

# wait_for_node_ready SECONDS: k3s registers its node a moment after its
# installer returns (ADM-190, main run 49718421506).
wait_for_node_ready() {
  wait_until "$1" "no k3s node registered within $1 s" node_registered
  kubectl wait --for=condition=Ready node --all --timeout=300s
}
