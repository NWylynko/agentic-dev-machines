// ADM-331: adm's stderr is unbuffered, so its ready line arrives in pieces
// ("127", ".", "0", …), and a reader can see any part of the address.
import assert from "node:assert/strict";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { admBinary, startCluster } from "./fixture.mjs";

test("a lifecycle whose address arrives in pieces is reached at the whole address", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-half-a-line-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The real lifecycle, with its stderr held for 300 ms, six of the fixture's
  // looks at it, in the middle of the address.
  const lifecycleProgram = join(directory, "adm");
  await writeFile(
    lifecycleProgram,
    `#!/bin/bash
exec '${admBinary}' "$@" 2> >(exec python3 -c '
import os, time
said = b""
while piece := os.read(0, 65536):
    said += piece
    before, found, rest = said.partition(b"ready on 127")
    if found:
        os.write(2, before + found)
        time.sleep(0.3)
        os.write(2, rest)
        break
while piece := os.read(0, 65536):
    os.write(2, piece)
')
`,
    { mode: 0o755 },
  );
  const cluster = await startCluster(t, { lifecycleProgram });
  assert.match(cluster.lifecycleUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal((await fetch(`${cluster.lifecycleUrl}/health`)).status, 200);
});
