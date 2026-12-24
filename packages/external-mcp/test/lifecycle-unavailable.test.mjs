// ADM-229: a lifecycle that can't answer right now (503, such as a database
// locked past its busy timeout) is not a refused or already used sign-in.
// ADM-233: one that answers late has still answered.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createExternalMcpServer } from "../src/server.ts";
import { connect, startCluster, token } from "./fixture.mjs";

test("a lifecycle 503 reaches every sign-in route as 503, never as a refusal", async (t) => {
  const asked = [];
  const server = createExternalMcpServer({
    publicUrl: "http://127.0.0.1:9/mcp",
    admBinary: "/bin/false",
    admEnvironment: {},
    lifecycle: async (method, path) => {
      asked.push(`${method} ${path.split("?")[0]}`);
      if (path.includes("/wait"))
        return { status: 200, body: { status: "approved" } };
      return {
        status: 503,
        body: {
          error: {
            code: "LIFECYCLE_UNAVAILABLE",
            message: "database is locked: Error code 5",
          },
        },
      };
    },
  });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const approval = "0".repeat(32);
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: "client",
    redirect_uri: "http://127.0.0.1/callback",
    code_challenge: "c",
    code_challenge_method: "S256",
  });
  const form = (fields) => ({
    method: "POST",
    body: new URLSearchParams({ client_id: "client", ...fields }),
  });
  for (const [route, path, init] of [
    [
      "POST /v1/external-mcp/clients",
      "/register",
      { method: "POST", body: "{}" },
    ],
    ["POST /v1/external-mcp/approvals", `/authorize?${authorize}`],
    [
      `POST /v1/external-mcp/approvals/${approval}/code`,
      `/authorize/wait?approval=${approval}`,
    ],
    [
      "POST /v1/external-mcp/token",
      "/token",
      form({
        grant_type: "authorization_code",
        code: "c",
        redirect_uri: "http://127.0.0.1/callback",
        code_verifier: "v",
      }),
    ],
    [
      "POST /v1/external-mcp/token",
      "/token",
      form({ grant_type: "refresh_token", refresh_token: "r" }),
    ],
    [
      "POST /v1/external-mcp/verify",
      "/mcp",
      { method: "POST", headers: { authorization: "Bearer t" } },
    ],
  ]) {
    asked.length = 0;
    const response = await fetch(`${origin}${path}`, init);
    assert.equal(response.status, 503, path);
    assert.equal((await response.json()).error, "unavailable", path);
    assert.deepEqual(
      asked.filter((call) => !call.endsWith("/wait")),
      [route],
      "asked once, never retried",
    );
  }
});

// The lifecycle waits for the database twice in a refresh, up to 10 s each:
// to open its store, then to change the grant. The test holds the database
// through most of both, letting it go only for the first of the two writes.
test("a refresh that waits 18 s for the database reaches the client, and one that fails leaves its refresh token working", async (t) => {
  const HOLD_MS = 9_000;
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const origin = new URL(replicas[0].url).origin;
  const { clientId, refresh_token } = await connect(cluster, origin);
  const refresh = (refreshToken) =>
    token(origin, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
    });
  const database = new DatabaseSync(cluster.database);
  t.after(() => database.close());
  // The one read between the two writes takes a while, so that the test can
  // lock the database again before the second.
  database.exec(`DROP TABLE registry_migrations;
    CREATE VIEW registry_migrations(name) AS
      WITH RECURSIVE slow(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM slow WHERE n<3000000)
      SELECT 'workspace-catalogs' WHERE (SELECT count(*) FROM slow)>0;`);
  const owner = () =>
    database.prepare("SELECT fencing_token FROM lifecycle_owner").get()
      .fencing_token;
  const isSpent = (refreshToken) =>
    database
      .prepare(
        "SELECT 1 FROM external_mcp_spent_refresh_tokens WHERE refresh_hash=?",
      )
      .get(createHash("sha256").update(refreshToken).digest("hex")) !==
    undefined;
  const lock = () => {
    const deadline = Date.now() + 5_000;
    for (;;)
      try {
        return database.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error.errcode !== 5 || Date.now() > deadline) throw error;
      }
  };
  /** Opening the store puts the lifecycle's own number back in lifecycle_owner. */
  const letTheStoreOpen = () => {
    database.exec("UPDATE lifecycle_owner SET fencing_token=-1; COMMIT");
    const deadline = Date.now() + 5_000;
    while (owner() === -1)
      assert.ok(Date.now() < deadline, "nothing waited for the database");
    lock();
  };

  let current = refresh_token;
  // Another of the lifecycle's requests can be the one that opened the store;
  // then the refresh is tried again.
  for (let attempt = 1; ; attempt++) {
    assert.ok(attempt <= 3, "no refresh ever waited twice");
    lock();
    const answer = refresh(current);
    await sleep(HOLD_MS);
    letTheStoreOpen();
    const waitsAgain = !isSpent(current);
    if (waitsAgain) await sleep(HOLD_MS);
    const waitedTwice = waitsAgain && !isSpent(current);
    database.exec("COMMIT");
    let refreshed = await answer;
    t.diagnostic(
      `attempt ${attempt}: ${refreshed.status}, waited twice: ${waitedTwice}`,
    );
    if (refreshed.status !== 200) {
      assert.equal(refreshed.status, 503, JSON.stringify(refreshed.body));
      refreshed = await refresh(current);
      assert.equal(
        refreshed.status,
        200,
        `the refresh token was lost: ${JSON.stringify(refreshed.body)}`,
      );
    } else if (waitedTwice) {
      const next = await refresh(refreshed.body.refresh_token);
      assert.equal(next.status, 200, JSON.stringify(next.body));
      return;
    }
    current = refreshed.body.refresh_token;
  }
});
