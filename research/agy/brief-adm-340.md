# Ticket ADM-340: a workspace without an agent shows as unavailable when its runtime doesn't answer

A workspace made with `--harness none` whose runtime answers too late shows as `ready` in `adm list`, and `adm status` says activity `none`. Only `adm list --json` has the truth: `"status":"unavailable"`, "operation timed out".

**Cause:** `workspace_activity` in src/main.rs answers `none` for every workspace without an agent and never looks at what the lifecycle found in `runtime_status.activity`. `activity` in src/workspace_tables.rs turns that `none` into `ready`.

## What to build
- A workspace without an agent, in phase `ready`, whose `runtime_status.activity.status` is `unavailable`, shows `unavailable` with its reason in `adm list` and `adm status`, the way a workspace with an agent does.
- Everything else stays: one that answers shows `ready` (activity `none`), a stopped one `stopped`, and creating, starting, queued or deleted ones what they show now. A missing `runtime_status`, as from an older lifecycle, stays `none`.
- `workspace_activity` has four callers in src/main.rs: look at each one, `adm list --json` too, and say in your summary what changes there.

## Tests
Red before the fix: `adm list`, `adm status` and `adm list --json` for a workspace without an agent that doesn't answer. Also one that answers and a stopped one, which must not change. Follow the existing tests for an unavailable agent in tests/cli.rs or tests/lifecycle.rs, and use the runtime status in the form the lifecycle really sends (look it up in the code).

Update docs/areas/cli.md if it describes this. Change note changes/ADM-340.md, kind fix, one sentence.
