// ADM-234: `adm mcp logout` revokes the login at the connector's own server,
// and says what remains when the server can't or won't. Real `adm`, real
// connector authority, OAuth MCP servers of each kind.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { signInConnector, startMcpOAuthServer } from "./mcp-oauth-fixture.ts";

const admBinary =
  process.env.ADM_BIN ??
  join(
    process.env.CARGO_TARGET_DIR ??
      new URL("../../../target", import.meta.url).pathname,
    "debug",
    "adm",
  );

/** One connector of an installation, signed in, and what a Pod holds of it. */
async function signedIn(t, { connectorLogoutWaitMs, ...options }) {
  const directory = await mkdtemp(join(tmpdir(), "adm-connector-logout-"));
  const holder = {};
  t.after(async () => {
    await holder.authority?.close();
    await holder.server?.close();
    await rm(directory, { recursive: true });
  });
  const logs = [];
  const server = (holder.server = await startMcpOAuthServer(options));
  holder.authority = await createProviderAuthAuthority({
    authPath: join(directory, "authority", "auth.json"),
    log: (line) => logs.push(line),
    connectorLogoutWaitMs,
  });
  await new Promise((resolve) =>
    holder.authority.server.listen(0, "127.0.0.1", resolve),
  );
  const url = `http://127.0.0.1:${holder.authority.server.address().port}`;
  const call = async (path, body) => {
    const response = await fetch(`${url}/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  await call("connectors", {
    name: "linear",
    url: server.url,
    ...(server.client
      ? {
          clientId: server.client.client_id,
          clientSecret: server.client.client_secret,
        }
      : {}),
  });
  await signInConnector(url, server, "linear");
  const podToken = (rejectedToken) =>
    call("runtime/connectors/token", { name: "linear", rejectedToken });
  const tokenFile = join(directory, "lifecycle-token");
  await writeFile(tokenFile, "operator-lifecycle-token\n", { mode: 0o600 });
  return {
    server,
    podToken,
    signIn: () => signInConnector(url, server, "linear"),
    /** Starts a refresh; its answer comes only once `release` is called. */
    async slowRefresh(token) {
      let release;
      server.holdRefresh = new Promise((resolve) => (release = resolve));
      t.after(() => release());
      const answer = podToken(token);
      while (!server.events.some(({ type }) => type === "refresh"))
        await new Promise((resolve) => setTimeout(resolve, 10));
      return { answer, release };
    },
    held: (await podToken()).body.accessToken,
    /** Whether the server still takes an agent's call with this token. */
    accepts: async (token) =>
      (
        await fetch(server.url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status === 200,
    async logout() {
      const child = spawn(
        admBinary,
        [
          "mcp",
          "logout",
          "linear",
          "--lifecycle-url",
          url,
          "--lifecycle-token-file",
          tokenFile,
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { PATH: process.env.PATH, HOME: directory },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const [code] = await once(child, "close");
      assert.equal(code, 0, `${stdout}${stderr}`);
      assert.equal((await podToken()).status, 401, "ADM hands out no token");
      const said = [stdout, stderr, ...logs].join("\n");
      for (const [index, token] of server.issuedTokens.entries())
        assert.ok(!said.includes(token), `token ${index} was written`);
      return stdout;
    },
  };
}

const gone =
  "Signed out of MCP connector linear; no ADM agent can use its tools.\n";

for (const [kind, options] of [
  ["a registered client", {}],
  ["a client with a secret", { dynamicRegistration: false }],
])
  test(`logout revokes both tokens at the server: ${kind}`, async (t) => {
    const connector = await signedIn(t, { ...options, revocation: "works" });
    assert.ok(await connector.accepts(connector.held));
    assert.equal(await connector.logout(), gone);
    assert.equal(await connector.accepts(connector.held), false);
    assert.equal(connector.server.refreshTokens.size, 0);
    assert.ok(
      !connector.server.events.some(({ type }) => type === "client-rejected"),
    );
    // Signed out already: there is nothing to revoke or to warn about.
    assert.equal(await connector.logout(), gone);
    assert.equal(
      connector.server.events.filter(({ type }) => type === "revoke").length,
      2,
    );
  });

for (const [kind, options, remains] of [
  [
    "offers no revocation",
    {},
    /^Signed out of MCP connector linear\. An agent that is already connected may keep access until its token expires, within 60 min: its server offers no way to revoke a login\.\n$/,
  ],
  [
    "answers 500",
    { revocation: "fails" },
    /within 60 min: its server refused to revoke the login \(500\)\.\n$/,
  ],
  [
    "never answers",
    { revocation: "hangs", connectorLogoutWaitMs: 500 },
    /within 60 min: its server didn't answer in time\.\n$/,
  ],
  [
    "gives its tokens no end",
    { accessTokenSeconds: null },
    /may keep access: its server offers no way to revoke a login, and gave its token no end\. Remove ADM's access in that server's own settings to end it\.\n$/,
  ],
])
  test(
    `logout works and says what remains when the server ${kind}`,
    { timeout: 30000 },
    async (t) => {
      const connector = await signedIn(t, options);
      assert.match(await connector.logout(), remains);
      assert.ok(await connector.accepts(connector.held));
    },
  );

test("logout during a token refresh ends the refreshed login too", async (t) => {
  const connector = await signedIn(t, { revocation: "works" });
  const refresh = await connector.slowRefresh(connector.held);
  const logout = connector.logout();
  // Long enough for adm to have asked; the refresh is answered only now.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  refresh.release();
  assert.equal(await logout, gone);
  const refreshed = (await refresh.answer).body.accessToken;
  assert.ok(refreshed && refreshed !== connector.held);
  assert.equal(await connector.accepts(refreshed), false);
  assert.equal(connector.server.refreshTokens.size, 0);
});

test("a refresh that outlasts the logout leaves the connector signed out, and its tokens are revoked", async (t) => {
  const connector = await signedIn(t, {
    revocation: "works",
    connectorLogoutWaitMs: 500,
  });
  const refresh = await connector.slowRefresh(connector.held);
  assert.match(
    await connector.logout(),
    /its server didn't answer in time\.\n$/,
  );
  refresh.release();
  const answer = await refresh.answer;
  assert.equal(answer.status, 401);
  assert.equal(answer.body.error.code, "CONNECTOR_SIGN_IN_REQUIRED");
  assert.equal((await connector.podToken()).status, 401);
  const [late] = connector.server.issuedTokens.slice(-2);
  while (await connector.accepts(late))
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(connector.server.refreshTokens.size, 0);
});

test("a refresh that outlasts a logout doesn't replace the sign-in after it", async (t) => {
  const connector = await signedIn(t, {
    revocation: "works",
    connectorLogoutWaitMs: 500,
  });
  const refresh = await connector.slowRefresh(connector.held);
  await connector.logout();
  await connector.signIn();
  const { accessToken } = (await connector.podToken()).body;
  refresh.release();
  assert.equal((await refresh.answer).body.accessToken, accessToken);
  assert.equal((await connector.podToken()).body.accessToken, accessToken);
  assert.ok(await connector.accepts(accessToken));
});
