// ADM-229: a lifecycle that can't answer right now (503, such as a database
// locked past its busy timeout) is not a refused or already used sign-in.
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createExternalMcpServer } from "../src/server.ts";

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
