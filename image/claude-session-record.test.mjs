// Claude Code rewrites $CLAUDE_CONFIG_DIR/sessions/<pid>.json in place, so a
// test polling it can read half a record. main went red on 2026-12-12 (run
// 49021998525) when claude-agent.test.mjs JSON.parsed one mid-write.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeSessionRecords } from "./claude-under-test.mjs";

test("Claude session records skip a missing folder, an empty file and a record cut off mid-write", async (t) => {
  const sessions = await mkdtemp(join(tmpdir(), "adm-claude-sessions-"));
  t.after(() => rm(sessions, { recursive: true, force: true }));
  assert.deepEqual(await claudeSessionRecords(join(sessions, "missing")), []);
  const whole = { pid: 11, sessionId: "s1", status: "shell" };
  await writeFile(join(sessions, "11.json"), JSON.stringify(whole));
  await writeFile(join(sessions, "12.json"), "");
  await writeFile(
    join(sessions, "13.json"),
    JSON.stringify({ pid: 13, status: "idle" }).slice(0, 12),
  );
  await writeFile(join(sessions, "notes.txt"), "not a record");
  assert.deepEqual(await claudeSessionRecords(sessions), [whole]);
});
