#!/usr/bin/env bash
# The /repos file system tests: `npm run test:repositories`. They need artifact-fs
# on PATH and /dev/fuse, and skip where there is no /dev/fuse.
#
# CI's job `repositories` runs `test.sh --every-test RUNS` instead (ADM-288): the
# whole suite RUNS times, up to the first failure, where a skipped test, no test at
# all, root or a FUSE device that can't be opened is a failure too.
set -euo pipefail

folder=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
suite=(go test -C "$folder" -count=1 -timeout 180s)

if [ "${1:-}" != --every-test ]; then
  PATH="$(go env GOPATH)/bin:$PATH"
  exec "${suite[@]}" "$@"
fi

runs=${2:-}
if ! [[ $runs =~ ^([1-9]|[12][0-9]|30)$ ]]; then
  echo "test.sh --every-test takes a whole number from 1 to 30" >&2
  exit 2
fi
if [ "$(id -u)" = 0 ]; then
  echo "The tests must not run as root: the sidecar doesn't either (ADM-282)." >&2
  exit 1
fi
device=${FUSE_DEVICE:-/dev/fuse}
if ! { : <>"$device"; } 2>/dev/null; then
  echo "This user can't open $device, so no test could mount /repos." >&2
  exit 1
fi

log=$(mktemp)
trap 'rm -f "$log"' EXIT
for ((run = 1; run <= runs; run++)); do
  start=$SECONDS
  # Without -v Go says nothing of a skipped test when the others pass.
  "${suite[@]}" -v 2>&1 | tee "$log"
  if grep -q -e '--- SKIP: ' "$log"; then
    echo "run $run of $runs skipped a test:" >&2
    grep -e '--- SKIP: ' "$log" >&2
    exit 1
  fi
  tests=$(grep -c '^--- PASS: ' "$log" || true)
  if [ "$tests" = 0 ]; then
    echo "run $run of $runs: no test ran" >&2
    exit 1
  fi
  echo "==> run $run of $runs passed in $((SECONDS - start)) s: $tests tests"
done
