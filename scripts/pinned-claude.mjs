#!/usr/bin/env node
// Runs a command with the Claude Code that image/Dockerfile pins first on
// PATH, and ADM_REQUIRE_CLAUDE=1 so the Claude tests fail rather than skip
// (image/claude-under-test.mjs). The version is installed once from npm into
// node_modules/.cache/adm-claude-code/<version>.
//   node scripts/pinned-claude.mjs node --test image/claude-agent.test.mjs
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pinnedClaudeVersion } from "../image/claude-under-test.mjs";

const [command, ...args] = process.argv.slice(2);
if (!command)
  throw new Error("usage: node scripts/pinned-claude.mjs COMMAND [ARGS...]");
// Déjà vu's login is for the command below, not for npm or Claude (scripts/ci.mjs).
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(DEJAVU_|ACTIONS_ID_TOKEN_)/.test(name),
  ),
);
const version = await pinnedClaudeVersion();
const prefix = new URL(
  `../node_modules/.cache/adm-claude-code/${version}/`,
  import.meta.url,
).pathname;
const bin = join(prefix, "node_modules", ".bin");
if (!existsSync(join(bin, "claude"))) {
  process.stderr.write(
    `Installing Claude Code ${version} for the tests into ${prefix}\n`,
  );
  execFileSync(
    "npm",
    [
      "install",
      "--prefix",
      prefix,
      "--no-save",
      "--no-package-lock",
      "--no-audit",
      "--no-fund",
      `@anthropic-ai/claude-code@${version}`,
    ],
    { stdio: "inherit", env },
  );
}
process.stderr.write(
  `Claude Code under test: ${execFileSync(join(bin, "claude"), ["--version"], { encoding: "utf8", env }).trim()}\n`,
);
const child = spawn(command, args, {
  stdio: "inherit",
  env: {
    ...process.env,
    // Never the caller's tmux server (see image/claude-under-test.mjs).
    TMUX: undefined,
    TMUX_PANE: undefined,
    PATH: `${bin}:${process.env.PATH}`,
    ADM_REQUIRE_CLAUDE: "1",
  },
});
child.on("exit", (code, signal) =>
  signal ? process.kill(process.pid, signal) : process.exit(code ?? 1),
);
