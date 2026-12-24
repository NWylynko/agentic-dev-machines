# The runner's workspace routes move to `src/routes/` (2026-12-24, ADM-169)

They move in groups. So far: settings, models and tools (`settings.ts`), goals, loops and wakeups (`schedule.ts`), what someone who looks at a conversation reads (`view.ts`), shell commands (`bash.ts`), what the lifecycle asks around a start and a stop (`lifecycle.ts`), what an agent is told (`input.ts`), and which conversation it is in (`conversations.ts`; an imported Pi transcript is read by `pi-import.ts`). The others are still in `workspaceRoute` in `main.ts`, which answers whatever no route in `src/routes/` does, wrong methods included.

**The checks before a route** decide which error a request gets, so they are in one place and one order (`activeWorkspace` in `workspace-route.ts`): the ID, no agent, what a Claude agent can't do, whether this runner still holds the workspace, and whether it is open. The body is read after them. `change` runs a change after every one before it, and asks again then whether the workspace is still held.

**Routes that check for themselves,** because their order was always another one: `drain` and `agent-ready` read the body first and never ask whether the workspace is still held; `bash` checks the body, then looks for the workspace, and a request about one shell command looks at its ID and the workspace first with any method; `history` also answers for a deleted workspace (`presentWorkspace`); `clear` and `agent-messages` read the body first; `notes` refuses a Pi agent with any method; and a Claude agent answers `input` and `abort` itself (`claudeAnswer`), with the body read before anyone asks whether the workspace is still held.

`import` asks again whether the workspace is held, but goes on when its client has left.

**Streams** write to Node's own response (`nodeResponse`) and return `RESPONSE_ALREADY_SENT`. An error after the first byte ends the stream, because its status is gone.

**Recorded before the move:** `test/runner-routes.txt` now also has a Claude agent and a Claude bot, whose Claude Code isn't running, and every route with another method, for an open, an unknown, a deleted and an agentless workspace.

**New tests of what a recording can't show:** a runner that stops ends an open `events`, `drain` or shell command's events and refuses the client that comes back on the same connection (`runner-routes.test.mjs`), and a request that is refused, malformed or left by its client doesn't keep an agent from being idle (`idle.test.mjs`).
