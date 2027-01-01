import "./host-environment.ts";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

// TASK-123: inside a workspace Pod, a runner or terminal test file (both
// start real runners) that forgets the shared host-environment module inherits
// the Pod's ADM_LIFECYCLE_URL and friends: its runners refuse to start and
// in-process code waits on the real lifecycle (credentials.test.mjs hung npm
// test). Its import must come first, so it runs before any runner module reads
// process.env.
test("every runner and terminal test file imports host-environment.ts first", async () => {
  const suites = [
    {
      directory: new URL(".", import.meta.url),
      suffix: ".test.mjs",
      line: 'import "./host-environment.ts";',
    },
    {
      directory: new URL("../../terminal/test/", import.meta.url),
      suffix: ".test.ts",
      line: 'import "../../runner/test/host-environment.ts";',
    },
  ];
  const missing = [];
  for (const { directory, suffix, line } of suites) {
    const files = (await readdir(directory)).filter((name) =>
      name.endsWith(suffix),
    );
    assert.ok(files.length > 1, directory.pathname);
    for (const name of files) {
      const source = await readFile(new URL(name, directory), "utf8");
      if (source.match(/^import\b.*$/m)?.[0] !== line)
        missing.push(`${name}: start it with ${line}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("importing host-environment.ts removes the Pod's connection variables", () => {
  for (const name of [
    "ADM_LIFECYCLE_URL",
    "ADM_LIFECYCLE_NAMESPACE",
    "ADM_POD_UID",
    "ADM_GITHUB_API_URL",
    "ADM_INFISICAL_TOKEN_FROM_ADM",
    "ADM_AGY_GATEWAY_URL",
    "ADM_AGY_GATEWAY_TOKEN_FILE",
  ]) {
    assert.equal(process.env[name], undefined, name);
  }
});
