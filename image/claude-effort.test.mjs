// TASK-312: ADM offers exactly the effort levels the pinned Claude Code
// takes (`claude --effort <level>`). image/claude-effort-levels.json is the
// one list: the lifecycle validates `--effort`, createAgent's `effort` and
// `adm settings set default-claude-effort` against it, so a Claude bump that
// changes the levels fails here until the file is updated.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";
import { claudeUnderTest } from "./claude-under-test.mjs";

const run = promisify(execFile);
const { claude, skip } = await claudeUnderTest();

test("ADM's Claude effort levels are the pinned Claude Code's", { skip }, async () => {
  const { stdout } = await run(claude, ["--help"]);
  const help = stdout.replace(/\s+/g, " ");
  const offered = /--effort <level> [^(]*\(([^)]*)\)/.exec(help)?.[1];
  assert.ok(offered, `claude --help has no --effort <level> (…): ${help}`);
  const levels = JSON.parse(await readFile(new URL("./claude-effort-levels.json", import.meta.url), "utf8"));
  assert.deepEqual(levels, offered.split(",").map((level) => level.trim()));
});
