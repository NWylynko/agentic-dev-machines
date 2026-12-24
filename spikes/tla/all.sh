#!/bin/sh
# Every run in the report, three at a time. Results go to the folder $1.
set -u
cd "$(dirname "$0")"
out=$1
mkdir -p "$out"
safety=neverPastDeadline,shortOutageNeverFences,oneRunner
run() { ./run.sh "$@" >"$out/$1.txt" 2>&1 || echo "$1 did not run" >&2; }
run today-safety $safety &
run today-liveness claudeComesBack &
run today-fenced-claude fencedClaudeStopped &
wait
run fault-400 $safety 'FAULT="400-fences"' &
run fault-boot-once claudeComesBack 'FAULT="boot-once"' &
run fault-no-expiry $safety 'FAULT="no-expiry"' &
wait
run fault-stale-timer $safety 'FAULT="stale-timer"' &
run cut-replies $safety CUT_REPLIES=true &
run short-outages claudeComesBack SHORT_OUTAGES=true &
wait
run moves $safety MOVES=true &
run skew $safety SKEW=1 &
run fault-no-expiry-deadline neverPastDeadline 'FAULT="no-expiry"' &
wait
