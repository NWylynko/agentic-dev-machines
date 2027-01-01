// ADM-297: two connectors on one server address keep separate logins. Real
// `adm`, real connector authority, an OAuth MCP server on loopback.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { signInConnector, startMcpOAuthServer } from "./mcp-oauth-fixture.ts";

const admBinary =
  process.env.ADM_BIN ??
  new URL("../../../target/debug/adm", import.meta.url).pathname;

async function installation(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "adm-same-server-"));
  const server = await startMcpOAuthServer({ revocation: "works", ...options });
  const tokenFile = join(directory, "lifecycle-token");
  await writeFile(tokenFile, "operator-lifecycle-token\n", { mode: 0o600 });
  let authority;
  let url;
  const start = async () => {
    authority = await createProviderAuthAuthority({
      authPath: join(directory, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((done) => authority.server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${authority.server.address().port}`;
  };
  await start();
  t.after(async () => {
    await authority.close();
    await server.close();
    await rm(directory, { recursive: true });
  });
  const call = async (path, body) => {
    const response = await fetch(`${url}/v1/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const token = async (name, rejectedToken) =>
    call("runtime/connectors/token", { name, rejectedToken });
  const held = async (name) => (await token(name)).body.accessToken;
  const list = async () =>
    Object.fromEntries(
      (await (await fetch(`${url}/v1/connectors`)).json()).map((c) => [
        c.name,
        c,
      ]),
    );
  const client = server.client && {
    clientId: server.client.client_id,
    clientSecret: server.client.client_secret,
  };
  for (const [name, access] of [
    ["cloud-read", "default"],
    ["cloud", "opt-in"],
  ]) {
    const added = await call("connectors", {
      name,
      url: server.url,
      access,
      ...client,
    });
    assert.equal(added.status, 201);
    await signInConnector(url, server, name);
  }
  return {
    server,
    call,
    token,
    held,
    list,
    signIn: (name) => signInConnector(url, server, name),
    accepts: async (value) =>
      (
        await fetch(server.url, {
          method: "POST",
          headers: { authorization: `Bearer ${value}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        })
      ).status === 200,
    adm: (...args) =>
      promisify(execFile)(
        admBinary,
        [
          "mcp",
          ...args,
          "--lifecycle-url",
          url,
          "--lifecycle-token-file",
          tokenFile,
        ],
        { env: { PATH: process.env.PATH, HOME: directory } },
      ),
    async restart() {
      await authority.close();
      await start();
    },
  };
}

for (const [kind, options, clients] of [
  ["each registers itself", {}, 2],
  ["both use one hand-registered app", { dynamicRegistration: false }, 0],
])
  test(`two connectors on one address: ${kind}`, async (t) => {
    const adm = await installation(t, options);
    const { server, token, held, accepts, list } = adm;
    assert.equal(
      server.events.filter(({ type }) => type === "register").length,
      clients,
    );
    const read = await held("cloud-read");
    const write = await held("cloud");
    assert.notEqual(read, write);
    const before = await list();
    assert.equal(before["cloud-read"].url, before.cloud.url);

    // A refresh of one, and then of both at once.
    const read2 = (await token("cloud-read", read)).body.accessToken;
    assert.notEqual(read2, read);
    assert.equal(await held("cloud"), write);
    const [read3, write2] = (
      await Promise.all([token("cloud-read", read2), token("cloud", write)])
    ).map(({ body }) => body.accessToken);
    assert.equal(new Set([read, read2, read3, write, write2]).size, 5);

    // Signing in to one again leaves the other's token and revision.
    await adm.signIn("cloud-read");
    const read4 = await held("cloud-read");
    assert.notEqual(read4, read3);
    assert.equal(await held("cloud"), write2);
    assert.equal((await list()).cloud.revision, before.cloud.revision);

    // Logging out of one ends it at the server; the other works and refreshes.
    await adm.adm("logout", "cloud");
    assert.equal((await token("cloud")).status, 401);
    assert.equal(await accepts(write2), false);
    assert.equal(await held("cloud-read"), read4);
    assert.ok(await accepts(read4));
    const read5 = (await token("cloud-read", read4)).body.accessToken;
    assert.ok(await accepts(read5));

    // The same the other way round, across a restart of the authority.
    await adm.signIn("cloud");
    await adm.restart();
    const write3 = await held("cloud");
    assert.equal(await held("cloud-read"), read5);
    await adm.adm("logout", "cloud-read");
    assert.equal((await token("cloud-read")).status, 401);
    const write4 = (await token("cloud", write3)).body.accessToken;
    assert.ok(await accepts(write4));

    await adm.adm("remove", "cloud-read");
    assert.equal(await held("cloud"), write4);
  });

test("two sign-ins open at once finish under their own names", async (t) => {
  const adm = await installation(t);
  const redirectUrl = "http://127.0.0.1:45873/callback";
  const begin = async (name) =>
    adm.server.approve(
      (await adm.call(`connectors/${name}/sign-in`, { redirectUrl })).body
        .authorizationUrl,
    );
  const finish = (name, callback) =>
    adm.call(`connectors/${name}/sign-in/complete`, {
      state: callback.searchParams.get("state"),
      code: callback.searchParams.get("code"),
    });
  const read = await begin("cloud-read");
  const write = await begin("cloud");
  assert.equal((await finish("cloud-read", write)).status, 409);
  assert.equal((await finish("cloud", write)).status, 200);
  assert.equal((await finish("cloud-read", read)).status, 200);
});

test("a server that ends every login of the user at one logout ends both", async (t) => {
  const adm = await installation(t);
  const read = await adm.held("cloud-read");
  await adm.adm("logout", "cloud");
  adm.server.revokeGrant();
  const answer = await adm.token("cloud-read", read);
  assert.equal(answer.status, 401);
  assert.equal((await adm.list())["cloud-read"].signedIn, false);
});

test("a sign-in asks for every permission the server advertises", async (t) => {
  const adm = await installation(t);
  const { body } = await adm.call("connectors/cloud-read/sign-in", {
    redirectUrl: "http://127.0.0.1:45873/callback",
  });
  assert.equal(
    new URL(body.authorizationUrl).searchParams.get("scope"),
    "read",
  );
});
