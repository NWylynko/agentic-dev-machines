// The Claude Code a test drives: `claude` on PATH. `npm test` puts the
// version image/Dockerfile pins first on PATH (scripts/pinned-claude.mjs) and
// sets ADM_REQUIRE_CLAUDE=1: then a missing claude or tmux, or any other
// Claude version, fails the run instead of skipping, so a Claude update is
// tested before it ships. Run a file directly with node --test and it uses
// whatever claude is on PATH, or skips without one.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// A test run inside tmux (an ADM Pod's Claude Code runs in tmux session
// `claude`) inherits $TMUX, and tmux without -L/-S talks to the server named
// there rather than $TMUX_TMPDIR's: the tests' `tmux kill-server` and their
// session `claude` would then be the caller's own (TASK-161, which killed the
// agent running the tests). Every Claude test imports this first, so they all
// get a private tmux server.
delete process.env.TMUX;
delete process.env.TMUX_PANE;
const onPath = (name) =>
  run("sh", ["-c", `command -v ${name}`])
    .then(({ stdout }) => stdout.trim())
    .catch(() => "");

export async function pinnedClaudeVersion() {
  const dockerfile = await readFile(
    new URL("./Dockerfile", import.meta.url),
    "utf8",
  );
  const version = /^ARG CLAUDE_CODE_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
  if (!version)
    throw new Error("image/Dockerfile has no ARG CLAUDE_CODE_VERSION");
  return version;
}

/**
 * `{ claude, skip }`: claude's path, and false or why the test skips. With
 * ADM_REQUIRE_CLAUDE=1 it throws instead of skipping.
 */
export async function claudeUnderTest({ tmux = false } = {}) {
  const claude = await onPath("claude");
  const skip = !claude
    ? "claude is not on PATH"
    : tmux && !(await onPath("tmux"))
      ? "tmux is not on PATH"
      : false;
  if (process.env.ADM_REQUIRE_CLAUDE !== "1") return { claude, skip };
  if (skip)
    throw new Error(
      `${skip}, and ADM_REQUIRE_CLAUDE=1 (npm test) refuses to skip the Claude Code tests`,
    );
  const pinned = await pinnedClaudeVersion();
  const { stdout } = await run(claude, ["--version"]);
  if (!stdout.startsWith(`${pinned} `))
    throw new Error(
      `${claude} is Claude Code ${stdout.trim()}, but image/Dockerfile pins ${pinned}: run the tests through npm test (scripts/pinned-claude.mjs)`,
    );
  return { claude, skip };
}

/**
 * The parsed session records in Claude's `$CLAUDE_CONFIG_DIR/sessions`
 * folder. Claude rewrites a record in place, so a poll can read it half
 * written: such a record (and an empty one, or a missing folder) is skipped
 * and the next poll sees it whole, as the runner's own `record()` does
 * (packages/runner/src/claude-agent.ts). Never JSON.parse one directly.
 */
export async function claudeSessionRecords(sessions) {
  const records = [];
  for (const name of await readdir(sessions).catch(() => [])) {
    if (!name.endsWith(".json")) continue;
    const text = await readFile(join(sessions, name), "utf8").catch(() => "");
    try {
      records.push(JSON.parse(text));
    } catch {
      // mid-write or empty
    }
  }
  return records;
}

/** Claude's record in `file`, or undefined while missing or half written. */
export async function claudeSessionRecord(file) {
  const text = await readFile(file, "utf8").catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
