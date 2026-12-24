# The runner's workspace routes move to `src/routes/` (2026-12-24, ADM-169)

They move in four groups. So far: settings, models and tools (`settings.ts`), and goals, loops and wakeups (`schedule.ts`). The others are still in `workspaceRoute` in `main.ts`, which answers whatever no route in `src/routes/` does, wrong methods included.

**The checks before a route** decide which error a request gets, so they are in one place and one order (`activeWorkspace` in `workspace-route.ts`): the ID, no agent, what a Claude agent can't do, whether this runner still holds the workspace, and whether it is open. The body is read after them. `change` runs a change after every one before it, and asks again then whether the workspace is still held.

**Recorded before the move:** `test/runner-routes.txt` now also has a Claude agent and a Claude bot, whose Claude Code isn't running, and every route with another method, for an open, an unknown, a deleted and an agentless workspace.

**New tests of what a recording can't show:** a runner that stops ends an open `events` or `drain` and refuses the client that comes back on the same connection (`runner-routes.test.mjs`), and a request that is refused, malformed or left by its client doesn't keep an agent from being idle (`idle.test.mjs`).
