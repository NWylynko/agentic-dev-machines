# Pi 1.11.0 (2026-12-24, ADM-227)

**No way back:** Pi Durable's database schema goes from version 2 to 3 (`kind` and key columns lose their JSON quotes), and a 1.5.0 runner refuses to start on a version 3 database ("SQLite schema version 3 is newer than supported version 2"). So a workspace whose Pod ran this release can't go back to an older one. Checked forwards with databases a 1.5.0 runner wrote (a coding agent, a bot, and one killed in the middle of a tool call): every event is the same, the killed run goes on, and new prompts work.

**Terminal:** Pi 1.11.0 calls `runtimeHost.takeUnreportedDiagnostics()` after a session change, and without it a reconnect left "Working" on the screen for good; `/tree` calls `sessionManager.getEntry()`. `native-runtime.test.ts` now reads Pi's source and fails on any runtime, session or session manager member that ADM lacks. It also found that `/reload` had never worked in `adm attach`: `reload` was on the resource loader, and Pi calls it on the session.

**Overrides:** Pi 1.11.0 has the patched cross-spawn, minimatch and ws itself; only semver stays.
