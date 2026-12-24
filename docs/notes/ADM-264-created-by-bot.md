# The lifecycle records which bot created an agent (2026-12-24, ADM-264)

`manager` says who an agent reports to, and it can change: `adoptAgent` moves it and `adm create --manager` sets it. Nothing said which bot really made an agent. Now `created_by_bot` on the workspace does.

**Where it comes from:** `admit_bot_operation` takes it from the caller's Pod identity, after the request is read. `CreateIntent` skips the field, so a spec that names it is refused as an unknown field (400) on both create routes, also when a bot names itself.

**Not the `createdBy` in `--json`** (ADM-256). That one is worked out from the managers when it is shown, so for an agent from `adm create --manager BOT` it names that bot. Hence the longer name.

**Agents from before** have none and can't get one. Neither can an agent whose record an older release rewrote after an update was taken back, because that release drops the field. Both must count as unknown.

It gives no rights yet. To verify live: `adm status NAME --json` of an agent that a bot creates after the update.
