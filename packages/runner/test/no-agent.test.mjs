// A workspace with no agent (harness none, TASK-268): the runner still holds
// the Pod's lifecycle lease, which git, gh and Infisical credentials need, and
// runs the after-lease helpers, but never opens Pi. Every agent route answers
// 409 NO_AGENT.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRunner } from "./http-fixture.mjs";

test(
  "a harness none runner holds its lease and serves status but opens no agent, and a refused renewal still fences it",
  { timeout: 40_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-no-agent-"));
    const id = "0123456789abcdef0123456789abcdef";
    const tokenFile = join(directory, "service-account-token");
    const workspaceConfigFile = join(directory, "workspace.json");
    await writeFile(tokenFile, "pod-token\n", { mode: 0o600 });
    await writeFile(
      workspaceConfigFile,
      JSON.stringify({
        id,
        name: "shell-only",
        role: "coding",
        environment: "pod",
        localRoot: directory,
        harness: "none",
      }),
    );
    const holder = "a1b2c3d4-e5f6-47a8-9012-123456789abd";
    let refuseRenewal = false;
    const lifecycleCalls = [];
    const control = createServer(async (request, response) => {
      for await (const _chunk of request) {
      }
      lifecycleCalls.push(request.url);
      const send = (status, body) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      if (request.url?.endsWith("/runtime/lease/renew") && refuseRenewal)
        return send(403, {
          error: { code: "LEASE_HELD", message: "held by another pod" },
        });
      send(200, {
        workspaceId: id,
        holder,
        fencingToken: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        valid: true,
      });
    });
    await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
    const lifecycleUrl = `http://127.0.0.1:${control.address().port}`;
    const afterLease = join(directory, "after-lease");
    await writeFile(
      afterLease,
      `#!/bin/sh\ntouch ${join(directory, "after-lease-ran")}\n`,
    );
    await chmod(afterLease, 0o755);
    let runner;
    t.after(async () => {
      await runner?.stop();
      await new Promise((resolve) => control.close(resolve));
    });
    const state = join(directory, "state");
    runner = await startRunner(
      state,
      {},
      {
        tokenFile,
        workspaceConfigFile,
        lifecycleUrl,
        podUid: holder,
        afterLeaseCommand: afterLease,
      },
    );
    assert.ok(
      lifecycleCalls.some((call) => call.endsWith("/runtime/lease")),
      "the runner takes its lease",
    );
    assert.equal((await fetch(`${runner.url}/ready`)).status, 200);
    assert.deepEqual(
      await runner.request(`/v1/workspaces/${id}/runtime-status`),
      { status: 200, body: { activity: { status: "none" } } },
    );
    for (const [path, method, body] of [
      [`/v1/workspaces/${id}/input`, "POST", { message: "hi" }],
      [`/v1/workspaces/${id}/abort`, "POST", {}],
      [`/v1/workspaces/${id}/history`, "GET"],
      [`/v1/workspaces/${id}/events`, "GET"],
      [`/v1/workspaces/${id}`, "GET"],
    ]) {
      const answer = await runner.request(
        path,
        method,
        body,
        undefined,
        "pod-token",
      );
      assert.equal(answer.status, 409, `${method} ${path}`);
      assert.equal(answer.body.error.code, "NO_AGENT", `${method} ${path}`);
      assert.match(answer.body.error.message, /harness none/);
    }
    // Pi never opened: no Durable sessions for the workspace.
    assert.ok(
      !existsSync(join(state, "sessions", id)),
      `Pi state was created: ${await readdir(state)}`,
    );
    while (!existsSync(join(directory, "after-lease-ran")))
      await new Promise((resolve) => setTimeout(resolve, 50));

    // A refused renewal fences the runtime as it would any workspace.
    refuseRenewal = true;
    for (;;) {
      const health = await fetch(`${runner.url}/health`);
      if (health.status === 503) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.match(runner.errors, /lost its lifecycle fence/);
  },
);

test("the runner refuses a harness it does not know", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-runner-bad-harness-"));
  const workspaceConfigFile = join(directory, "workspace.json");
  await writeFile(
    workspaceConfigFile,
    JSON.stringify({
      id: "0123456789abcdef0123456789abcdee",
      name: "bad",
      role: "coding",
      environment: "pod",
      localRoot: directory,
      harness: "codex",
    }),
  );
  let runner;
  t.after(async () => runner?.stop());
  await assert.rejects(
    (async () => {
      runner = await startRunner(
        join(directory, "state"),
        {},
        {
          workspaceConfigFile,
        },
      );
    })(),
    /harness may only be claude, agy or none/,
  );
});
