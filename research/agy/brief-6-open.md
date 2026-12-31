# Ticket ADM-393, piece 6 of 6: `adm NAME` opens an agy agent's conversation

`adm NAME` and `adm attach NAME` refuse an agy agent today ("has no screen in ADM yet"). After this piece they open ADM's own terminal, the one that Pi agents have, on the agy conversation: you see what was said, follow the work live, type a message, and interrupt.

**Decided:** agy itself gets no terminal. Its own program must not open the conversation while the runner drives it over ACP. The runner translates AgySession into the view that `packages/terminal` already understands, the same way a bot without diagnostics gets a public view that is sent again when it changes. No second terminal program, and no new event format.

## Read first
- docs/areas/cli.md (adm NAME, attach stream, chats in attach), docs/areas/agy.md
- packages/runner/src/attach-view.ts, routes/view.ts and where `/events` and `/entries` are served; packages/terminal/src/workspace-connection.ts, pi-view-events.ts and native-runtime.ts: what a client needs of a view
- packages/runner/src/agy-agent.ts: its events, history and state events; routes/workspace-route.ts, where agy is refused an action
- src/main.rs: `open_agent`, `is_agy`; src/runtime_access.rs: `attach`

## What to build
1. **`GET /events` and `/entries` for an agy workspace.** The user's messages, the agent's answers and its tool calls (name, a short argument, whether it failed), in order, with stable entry IDs. Text that is still being written appears while it is written, at most a few updates a second. The "Working" indicator follows the turn. Reconnecting with `from=ENTRY` works. A turn that failed shows its error.
2. **Typing.** A message goes to `/input`, also while the agent works, where it steers it, as `adm prompt` does. Escape interrupts, as for Pi.
3. **What agy can't do** (`/new`, `/resume`, changing the model or the thinking level, compaction, images) says so in one plain line and does nothing. The footer doesn't offer those commands for agy, and it shows the harness and the model.
4. **`adm NAME` and `adm attach NAME`** open it. `--new` and `--diagnostics` are refused with a plain message, as for Claude. After `adm create NAME --harness agy` at a terminal, ADM opens it like it does for the other harnesses. The bot route and `adm prompt`, `adm history` and `adm status` don't change.
5. **An older CLI** that refuses agy keeps refusing. A newer CLI with an older runner says that the workspace needs `adm update-workspace NAME`.
6. The texts that say "agy has no screen in ADM yet" go, also in the docs and in the messages after a create.

Pi, Claude and bot attach stay exactly as they are: their existing tests pass unchanged.

## Tests
- Runner, with fake-agy.mjs: the view after two turns with a tool call; live text during a held turn; reconnect with `from`; steering; interrupt; a failed turn; a restarted runner shows the same history with the same entry IDs.
- Terminal package, against a real runner with fake-agy: it renders the conversation, sends a typed message, interrupts, and refuses `/new` with the plain line.
- CLI: `adm NAME` on an agy workspace starts the terminal; the refused flags.

A failing test first for each group. Change note changes/ADM-393-6.md, kind feature, one sentence.
