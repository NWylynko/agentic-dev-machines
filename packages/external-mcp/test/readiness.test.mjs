// ADM-182: a replica on another adm release than the lifecycle has every
// token check turned away (426 → 503), so it must leave the Service's
// endpoints (readiness) without being restarted for it (liveness).
import assert from "node:assert/strict";
import test from "node:test";
import { startCluster } from "./fixture.mjs";

test("a replica on another release than the lifecycle is not ready but stays live, and a matching one is ready", async (t) => {
  const cluster = await startCluster(t, {
    lifecycleEnv: { ADM_RELEASE: "sha-new" },
  });
  const port = 0;
  const publicUrl = "http://127.0.0.1:9/mcp";
  const matching = await cluster.startServer({
    publicUrl,
    port,
    release: "sha-new",
  });
  const mismatched = await cluster.startServer({
    publicUrl,
    port,
    release: "sha-old",
  });
  const origin = (replica) => new URL(replica.url).origin;

  const ready = await fetch(`${origin(matching)}/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), {
    status: "ready",
    release: "sha-new",
    lifecycleRelease: "sha-new",
  });

  const notReady = await fetch(`${origin(mismatched)}/ready`);
  assert.equal(notReady.status, 503);
  const body = await notReady.json();
  assert.equal(body.status, "release_mismatch");
  assert.equal(body.release, "sha-old");
  assert.equal(body.lifecycleRelease, "sha-new");
  assert.match(
    body.message,
    /this external MCP runs adm sha-old, but the lifecycle runs sha-new/,
  );
  // Liveness is separate: the Pod is not restarted for a release mismatch.
  assert.equal((await fetch(`${origin(mismatched)}/health`)).status, 200);
  // Logged once, with both releases, for adm system-log.
  assert.ok(
    mismatched.log.lines.some(
      (line) =>
        line.event === "not_ready" &&
        line.release === "sha-old" &&
        line.lifecycleRelease === "sha-new",
    ),
    mismatched.log.stderr,
  );
});

test("a replica is not ready while the lifecycle cannot be reached", async (t) => {
  const cluster = await startCluster(t);
  const replica = await cluster.startServer({
    publicUrl: "http://127.0.0.1:9/mcp",
  });
  const origin = new URL(replica.url).origin;
  assert.equal((await fetch(`${origin}/ready`)).status, 200);
  await cluster.stopLifecycle();
  const down = await fetch(`${origin}/ready`);
  assert.equal(down.status, 503);
  assert.equal((await down.json()).status, "lifecycle_unreachable");
  assert.equal((await fetch(`${origin}/health`)).status, 200);
});
