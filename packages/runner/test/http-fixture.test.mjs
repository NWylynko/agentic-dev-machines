import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// ADM-290: the runner that was starting stayed alive, and the file with it.
test(
  "a test that times out while its runner starts doesn't keep the test file running",
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-timeout-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "times-out.test.mjs");
    await writeFile(
      file,
      `import { test } from "node:test";
import { startRunner } from ${JSON.stringify(new URL("./http-fixture.mjs", import.meta.url).href)};
test("times out", { timeout: 100 }, () => startRunner(${JSON.stringify(join(directory, "state"))}));
`,
    );
    // Without this the inner run reports to the outer one.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const child = spawn(process.execPath, ["--test", file], {
      env,
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    t.after(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // It ended by itself, as it should.
      }
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 1, output);
    assert.match(output, /timed out after 100ms/);
  },
);
