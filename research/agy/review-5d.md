# Review of your pull request #251 (ADM-393, piece 5d): two fixes

Same clone, same branch agent/adm-393-5d-admission. It has moved since: first run "git fetch origin && git reset --hard origin/agent/adm-393-5d-admission" (your working tree is clean). Make one new commit on top (message starts with "ADM-393-5d: "), don't amend or rebase, and push. The reviewer read all of it and found the token kinds, the gateway's identity, the Pod check, destroy and the recheck right.

1. A normal "adm stop" cuts off the turn it should wait for. A stop sets the phase to "stopping" at once, then waits until the agent's work is done (src/workspace_power.rs). But is_running (src/agy_gateway.rs, about line 103) refuses "stopping", and the recheck goes out as soon as the stop is accepted (src/lifecycle_routes.rs, about line 208, and about line 923 for an idle stop). So the running Google call ends in the middle of a turn. With an idle stop, the agent may turn out to be busy and the stop is called off, but its call is already gone.
   Fix: keep admitting "stopping" until stop_scaling is set, and send the recheck right after that (src/workspace_power.rs, about line 1112). Destroy stays immediate.
   Test: stop during a turn. The call finishes, and new calls are refused once scaling down starts. The same for an idle stop that is called off: the call stays. The existing test (3h) that expects "stopping" to be refused has to change too.
2. If the lifecycle refuses the gateway itself, every workspace gets the blame. The gateway takes any 401 or 403 as "this workspace is refused" (packages/runner/src/agy-gateway.ts, about line 809). That includes AGY_GATEWAY_FORBIDDEN and a plain 401, which are about the gateway's own identity. Treat those as "unavailable" (503 for a new call), so that open calls get the grace of two minutes.
   Test both.

The paragraph in docs/areas/agy.md and docs/areas/access.md lists stop among the things that cause a recheck: say when exactly.

A failing test first for each. Then the tests of these areas, clippy, rustfmt and npm run check. If the disk is full, use CARGO_TARGET_DIR=/var/lib/adm-scratch/jobs/ADM-393-5d/target. Short summary at the end.
