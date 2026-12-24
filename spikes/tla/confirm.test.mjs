// ADM-205 spike: does the real runner do what the model found? Prints, and
// asserts nothing. Run from the repo root: node --test spikes/tla/confirm.test.mjs
import "../../packages/runner/test/host-environment.ts";
import { createServer } from "node:http";
import { mkdtemp, readFile, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  startRunner,
  writeLifecycleWorkspace,
} from "../../packages/runner/test/http-fixture.mjs";

const podUid = "a1b2c3d4-e5f6-47a8-9012-123456789abc";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A runner whose first renewal gets `first`, and good answers after that. */
async function runnerWith(t, first, afterLease) {
  const directory = await mkdtemp(join(tmpdir(), "adm-205-"));
  const id = "workspace-adm-205";
  const files = await writeLifecycleWorkspace(directory, id);
  const state = { renewals: 0, bootRefused: false };
  const control = createServer(async (request, response) => {
    for await (const _ of request);
    const body = JSON.stringify({
      workspaceId: id,
      holder: podUid,
      fencingToken: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      valid: true,
      allowed: true,
    });
    if (request.url === "/boot") {
      // The lifecycle is away for the boot's one call only.
      const status = state.bootRefused ? 200 : 503;
      state.bootRefused = true;
      return response.writeHead(status).end();
    }
    if (request.url.endsWith("/lease/renew") && ++state.renewals === 1)
      if (first) return first(response, body);
    response.writeHead(200, { "content-type": "application/json" }).end(body);
  });
  await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
  const lifecycleUrl = `http://127.0.0.1:${control.address().port}`;
  const runs = join(directory, "runs");
  let afterLeaseCommand;
  if (afterLease) {
    afterLeaseCommand = join(directory, "after-lease");
    await writeFile(
      afterLeaseCommand,
      `#!/bin/sh\necho run >>${runs}\nexec curl -sf ${lifecycleUrl}/boot\n`,
    );
    await chmod(afterLeaseCommand, 0o755);
  }
  const runner = await startRunner(
    join(directory, "state"),
    {},
    { ...files, lifecycleUrl, podUid, afterLeaseCommand },
  );
  t.after(async () => {
    await runner.stop();
    control.closeAllConnections();
    await new Promise((resolve) => control.close(resolve));
  });
  return { runner, state, runs };
}
async function report(t, name, first) {
  const { runner, state } = await runnerWith(t, first);
  while (state.renewals < 1) await sleep(50);
  await sleep(15_000); // past the 5 s timeout, and the next renewal
  const health = await fetch(`${runner.url}/health`);
  console.log(
    `${name}: renewals ${state.renewals}, health ${health.status} ${await health.text()}\n  ${runner.errors.match(/.*(fence|renewal failed).*/)?.[0] ?? "no fence, no failed renewal"}`,
  );
}

test("renewal replies", { concurrency: true, timeout: 60_000 }, async (t) => {
  const head = (response, body) =>
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": body.length,
    });
  await Promise.all([
    t.test("whole", (t) => report(t, "whole reply (control)")),
    t.test("503", (t) =>
      report(t, "503 (control)", (r) => r.writeHead(503).end("{}")),
    ),
    t.test("cut", (t) =>
      report(t, "connection closed after half of a 200's body", (r, body) => {
        head(r, body).write(body.slice(0, body.length / 2));
        setTimeout(() => r.destroy(), 100);
      }),
    ),
    t.test("stalled", (t) =>
      report(t, "200 whose body never comes (5 s timeout)", (r, body) =>
        head(r, body).flushHeaders(),
      ),
    ),
    t.test("gap", async (t) => {
      const { state, runs } = await runnerWith(t, undefined, true);
      while (state.renewals < 3) await sleep(100);
      console.log(
        `boot refused once between renewals: ${state.renewals} renewals fine since, boot ran ${(await readFile(runs, "utf8")).trim().split("\n").length} time(s)`,
      );
    }),
  ]);
});
