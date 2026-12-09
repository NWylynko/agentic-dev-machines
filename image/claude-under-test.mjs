// The Claude Code a test drives: `claude` on PATH. `npm test` puts the
// version image/Dockerfile pins first on PATH (scripts/pinned-claude.mjs) and
// sets ADM_REQUIRE_CLAUDE=1: then a missing claude or tmux, or any other
// Claude version, fails the run instead of skipping, so a Claude update is
// tested before it ships. Run a file directly with node --test and it uses
// whatever claude is on PATH, or skips without one.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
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
