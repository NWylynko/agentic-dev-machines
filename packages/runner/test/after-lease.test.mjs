// A Pod's helpers that call the lifecycle with the Pod's identity (git
// identity, Claude's boot) are refused until the runner holds its lease
// (`check_runtime_owner`), so the runner runs them once it does. Live
// 2026-12-03: run from the entrypoint before the runner, both were refused
// after every Pod restart and Claude never came back.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRunner, writeLifecycleWorkspace } from "./http-fixture.mjs";

test(
  "the runner runs its after-lease command once the lifecycle accepts the Pod, and runs it again after a failure",
  { timeout: 20_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-after-lease-"));
    const id = "workspace-after-lease";
    const { tokenFile, workspaceConfigFile } = await writeLifecycleWorkspace(
      directory,
      id,
    );
    const holder = "a1b2c3d4-e5f6-47a8-9012-123456789abc";
    let leaseGranted = false;
    const control = createServer(async (request, response) => {
      for await (const _chunk of request) {
      }
      const send = (status, body) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      // What a Pod helper calls: only the lease holder is accepted.
      if (request.url === "/helper") return send(leaseGranted ? 200 : 403, {});
      if (request.url?.endsWith("/runtime/lease")) {
        leaseGranted = true;
        return send(200, {
          workspaceId: id,
          holder,
          fencingToken: 1,
          expiresAt: Math.floor(Date.now() / 1000) + 60,
        });
      }
      send(200, { workspaceId: id, holder, fencingToken: 1, valid: true });
    });
    await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
    const lifecycleUrl = `http://127.0.0.1:${control.address().port}`;
    const result = join(directory, "helper-status");
    const command = join(directory, "after-lease");
    await writeFile(
      command,
      `#!/bin/sh\necho "$ADM_AFTER_LEASE_ATTEMPT" > ${result}.attempt\ncurl -s -o /dev/null -w '%{http_code}' ${lifecycleUrl}/helper > ${result}.part && mv ${result}.part ${result}\nexit 3\n`,
    );
    await chmod(command, 0o755);
    let runner;
    t.after(async () => {
      await runner?.stop();
      await new Promise((resolve) => control.close(resolve));
    });
    const changes = watch(directory);
    runner = await startRunner(
      join(directory, "state"),
      {},
      {
        tokenFile,
        workspaceConfigFile,
        lifecycleUrl,
        podUid: holder,
        afterLeaseCommand: command,
      },
    );
    for await (const change of changes)
      if (change.filename === "helper-status") break;
    assert.equal(await readFile(result, "utf8"), "200");
    // Its exit is logged loudly, and it runs again with backoff (ADM-195),
    // told its attempt number; the runner keeps serving.
    for (;;) {
      if (
        /after_lease_command_failed[^\n]*"attempt":2,[^\n]*"code":3,"signal":null,"retryInMs":4000/.test(
          runner.errors,
        )
      )
        break;
      await new Promise((resolve) => runner.child.stderr.once("data", resolve));
    }
    assert.match(
      runner.errors,
      /after_lease_command_failed[^\n]*"attempt":1,[^\n]*"retryInMs":2000/,
    );
    assert.equal(await readFile(`${result}.attempt`, "utf8"), "2\n");
    assert.equal((await fetch(`${runner.url}/health`)).status, 200);
  },
);
