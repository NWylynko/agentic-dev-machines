#!/bin/sh
# run.sh NAME PROPERTIES [CONSTANT=VALUE...]: checks runner-lease.tla.ts with
# only PROPERTIES (comma separated) and the constants given. TLA is the path to
# tla@0.0.24's dist/cli.js. No network, one worker.
set -eu
name=$1 properties=$2
shift 2
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
node "$here/variant.mjs" "$here/runner-lease.tla.ts" "$properties" "$@" >"$work/$name.tla.ts"
cd "$work"
started=$(date +%s)
code=0
unshare -rn node "${TLA:?path to dist/cli.js of tla@0.0.24}" "$name.tla.ts" -workers 1 >out.txt 2>&1 || code=$?
echo "== $name [$properties] $*: exit $code, $(($(date +%s) - started)) s"
grep -E "^Error: |distinct states found, 0|^TlaTypeScriptError|^State [0-9]+" out.txt || true
[ -z "${VERBOSE:-}" ] || cat out.txt
