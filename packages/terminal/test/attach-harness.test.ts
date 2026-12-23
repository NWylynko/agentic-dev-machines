import "../../runner/test/host-environment.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkspace } from "./attach-harness.ts";
import { TERMINAL_TEST_TIMEOUT_MS } from "./wait-budget.ts";

// ADM-230: the harness removed the workspace's folder while a terminal that
// had outlived `script` was still running, and writing there.
test(
  "a workspace's folder stays until its terminal has gone, also when script is gone already",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    // The harness's own clean-up, run by this test instead of after it.
    const hooks: (() => Promise<void>)[] = [];
    const cleanUp = async () => {
      for (const hook of hooks.splice(0)) await hook();
    };
    const outside = await mkdtemp(join(tmpdir(), "adm-held-exit-"));
    const release = join(outside, "release");
    const log = join(outside, "log");
    assert.equal((await once(spawn("mkfifo", [release]), "exit"))[0], 0);
    // Open for both ends, so writing never waits for the terminal to read.
    const releaseEnd = await open(release, "r+");
    t.after(async () => {
      await cleanUp();
      await releaseEnd.close();
      await rm(outside, { recursive: true });
    });
    // The terminal's exit waits for `release`, then logs whether its home is there.
    const hold = join(outside, "hold.mjs");
    await writeFile(
      hold,
      `import { existsSync, openSync, readSync, writeFileSync } from "node:fs";
process.on("exit", () => {
  readSync(openSync(${JSON.stringify(release)}, "r"), Buffer.alloc(1));
  writeFileSync(${JSON.stringify(log)}, existsSync(process.env.ADM_TEST_FOLDER) ? "kept" : "removed");
});
`,
    );
    const workspace = await startWorkspace(
      {
        after: (hook: () => Promise<void>) => void hooks.push(hook),
      } as unknown as TestContext,
      "held-exit",
    );
    const terminal = await workspace.attach({
      env: {
        NODE_OPTIONS: `--import=${hold}`,
        ADM_TEST_FOLDER: workspace.directory,
      },
    });
    await terminal.waitScreen("Pi's editor", (text) =>
      text.includes("/new new chat"),
    );
    // Losing its PTY tells the terminal to exit.
    terminal.child.kill("SIGKILL");
    await terminal.exit;

    const cleaned = cleanUp();
    // How long the exit is held: a harness that doesn't wait is done well before.
    let held: NodeJS.Timeout;
    await Promise.race([
      cleaned,
      new Promise((resolve) => (held = setTimeout(resolve, 2_000))),
    ]);
    clearTimeout(held!);
    const keptWhileHeld = existsSync(workspace.directory);
    await releaseEnd.write("x");
    await cleaned;
    assert.ok(keptWhileHeld, "the folder was removed while the terminal ran");
    assert.equal(await readFile(log, "utf8"), "kept");
    assert.ok(!existsSync(workspace.directory));
  },
);
