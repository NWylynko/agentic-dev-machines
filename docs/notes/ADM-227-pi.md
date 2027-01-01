# Pi 1.12.0 (2027-01-01, ADM-227)

**No way back:** Pi Durable's database schema goes from version 2 to 3 (`kind` and key columns lose their JSON quotes), and a 1.5.0 runner refuses to start on a version 3 database ("SQLite schema version 3 is newer than supported version 2"). So a workspace whose Pod ran this release can't go back to an older one. That includes Claude Code agents and bots: their conversation is in Claude's own files, but the runner opens the same database for schedules and notes. A workspace with `harness: none` has no such database. Checked forwards with databases a 1.5.0 runner wrote (a coding agent, a bot, and one killed in the middle of a tool call): every event is the same, the killed run goes on, and new prompts work.

**A Pod killed during the conversion** leaves the old or the new version, never a mix: Pi converts in one SQLite transaction. Tested with SIGKILL before and after each of its statements on 12 databases that 1.5.0 wrote (360 times), at 40 random moments on a 68 MB one, and with the write-ahead log cut short at 61 places. Every copy passed the integrity check, and the next start gave the same content as a conversion that wasn't cut. With the real runner too, for Pi and Claude Code.

**Terminal:** Pi 1.11.0 calls `runtimeHost.takeUnreportedDiagnostics()` after a session change, and without it a reconnect left "Working" on the screen for good; `/tree` calls `sessionManager.getEntry()`. `native-runtime.test.ts` now reads Pi's source and fails on any runtime, session or session manager member that ADM lacks. It also found that `/reload` had never worked in `adm attach`: `reload` was on the resource loader, and Pi calls it on the session.

**Token counts (ADM-373):** requests that 1.5.0 wrote, of an agent and a bot, read the same from the database that 1.12.0 converted. Old counts reach the lifecycle with the next lease renewal, up to 10 s after a start. `token-use.test.mjs` now also reads them from the conversation alone, without the ledger.

**1.12.0 instead of 1.11.0:** everything above was found and tested with 1.11.0. 1.12.0's published `pi-durable` has the same storage code and schema version, and what it changes in the parts ADM uses only adds fields. It also mends compactions that stopped at a token limit at high thinking levels, after which every later message of the conversation failed. What it removes (Chord's app kit and workers) ADM never used.

**Overrides:** none are left. Pi 1.12.0 pins the patched semver, and cross-spawn, minimatch and ws are newer than the overrides were or the same.
