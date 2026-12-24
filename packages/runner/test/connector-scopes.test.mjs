// ADM-302: `adm mcp add --scope` signs a connector in with only the access
// named. Real `adm`, real connector authority, an OAuth MCP server that offers
// more than was asked for, as Google's Search Console server does.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { startMcpOAuthServer } from "./mcp-oauth-fixture.ts";

const admBinary =
  process.env.ADM_BIN ??
  join(
    process.env.CARGO_TARGET_DIR ??
      new URL("../../../target", import.meta.url).pathname,
    "debug",
    "adm",
  );

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The real CLI; its "browser" approves whatever sign-in it is sent to. */
async function admFor(t, url, mcpServer) {
  const directory = await mkdtemp(join(tmpdir(), "adm-connector-scopes-cli-"));
  t.after(() => rm(directory, { recursive: true }));
  const tokenFile = join(directory, "lifecycle-token");
  await writeFile(tokenFile, "operator-lifecycle-token\n", { mode: 0o600 });
  return async (...args) => {
    const child = spawn(
      admBinary,
      [
        "mcp",
        ...args,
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
    let browser;
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const link = /^(http\S+authorize\S+)$/m.exec(stdout);
      if (link && !browser)
        browser = mcpServer
          .approve(link[1])
          .then((callback) => fetch(callback));
    });
    const [code] = await once(child, "close");
    await browser;
    return { code, stdout, stderr };
  };
}

async function installation(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-connector-scopes-"));
  const server = await startMcpOAuthServer({ scopes: ["write", "read"] });
  const start = async () => {
    const authority = await createProviderAuthAuthority({
      authPath: join(directory, "auth.json"),
    });
    return { authority, url: await listen(authority.server) };
  };
  let running = await start();
  t.after(async () => {
    await running.authority.close();
    await server.close();
    await rm(directory, { recursive: true });
  });
  const run = async (...args) =>
    (await admFor(t, running.url, server))(...args);
  return {
    server,
    run,
    async adm(...args) {
      const result = await run(...args);
      assert.equal(result.code, 0, `${result.stdout}${result.stderr}`);
      return result.stdout;
    },
    async post(path, body) {
      const response = await fetch(`${running.url}/v1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    async restart() {
      await running.authority.close();
      running = await start();
    },
    asked: () =>
      server.events
        .filter(({ type }) => type === "authorize")
        .map(({ scope }) => scope),
    async listed() {
      return JSON.parse(await this.adm("list", "--json"))[0];
    },
  };
}

test("a connector's sign-in asks only for the scopes named, and so does every later one", async (t) => {
  const adm = await installation(t);
  await adm.adm("add", "search", adm.server.url, "--scope", "read");
  assert.deepEqual(adm.asked(), ["read"]);
  assert.equal((await adm.listed()).scope, "read");
  assert.equal((await adm.listed()).signedIn, true);

  await adm.restart();
  await adm.adm("login", "search");
  // Added again without --scope, it keeps the ones it has.
  await adm.adm("add", "search", adm.server.url);
  assert.deepEqual(adm.asked(), ["read", "read", "read"]);
});

test("without --scope a sign-in asks for everything the server lists", async (t) => {
  const adm = await installation(t);
  await adm.adm("add", "search", adm.server.url);
  assert.deepEqual(adm.asked(), ["write read"]);
  assert.ok(!("scope" in (await adm.listed())));
});

test("scopes may be repeated or in one argument", async (t) => {
  const adm = await installation(t);
  const { url } = adm.server;
  await adm.adm("add", "a", url, "--scope", "read", "--scope", "write");
  await adm.adm("add", "b", url, "--scope", " read  write read ");
  assert.deepEqual(adm.asked(), ["read write", "read write"]);
});

test("other scopes end the login they replace, the same ones don't", async (t) => {
  const adm = await installation(t);
  const { url } = adm.server;
  await adm.adm("add", "search", url);
  const add = (scope) => adm.post("connectors", { name: "search", url, scope });
  const signIn = await adm.post("connectors/search/sign-in", {
    redirectUrl: "http://127.0.0.1:45871/callback",
  });

  const narrowed = await add("read");
  assert.equal(narrowed.status, 200);
  assert.equal(narrowed.body.signedIn, false);
  const token = await adm.post("runtime/connectors/token", { name: "search" });
  assert.equal(token.status, 401, "agents don't keep the wider access");
  // A sign-in begun for the wider access can't finish after it.
  const callback = await adm.server.approve(signIn.body.authorizationUrl);
  const late = await adm.post("connectors/search/sign-in/complete", {
    state: callback.searchParams.get("state"),
    code: callback.searchParams.get("code"),
  });
  assert.equal(late.status, 409);

  await adm.adm("login", "search");
  assert.equal((await add("read")).body.signedIn, true);
});

test("a sign-in under way when the scopes change doesn't store the wider access", async (t) => {
  const adm = await installation(t);
  const { server } = adm;
  const add = (scope) =>
    adm.post("connectors", { name: "search", url: server.url, scope });
  await add("read write");
  const started = await adm.post("connectors/search/sign-in", {
    redirectUrl: "http://127.0.0.1:45871/callback",
  });
  const callback = await server.approve(started.body.authorizationUrl);
  let release;
  server.holdSignIn = new Promise((resolve) => (release = resolve));
  t.after(() => release());
  const completed = adm.post("connectors/search/sign-in/complete", {
    state: callback.searchParams.get("state"),
    code: callback.searchParams.get("code"),
  });
  while (!server.events.some(({ type }) => type === "code"))
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await add("read")).status, 200);
  release();

  const { status, body } = await completed;
  assert.equal(status, 409, JSON.stringify(body));
  assert.equal(body.error.code, "CONNECTOR_CHANGED");
  assert.equal((await adm.listed()).signedIn, false);
  const token = await adm.post("runtime/connectors/token", { name: "search" });
  assert.equal(token.status, 401);
});

test("scopes that no server could have are refused", async (t) => {
  const adm = await installation(t);
  const { url } = adm.server;
  for (const scope of ["", "  ", 're"ad', "re\\ad", "réad", 7, ["read"]]) {
    const answer = await adm.post("connectors", { name: "search", url, scope });
    assert.equal(answer.status, 400, JSON.stringify(scope));
    assert.equal(answer.body.error.code, "INVALID_CONNECTOR");
  }
  const refused = await adm.run("add", "search", url, "--scope", "");
  assert.notEqual(refused.code, 0);
  assert.deepEqual(adm.asked(), []);
});

test("adm doesn't sign in when the installation is too old to limit the access", async (t) => {
  const paths = [];
  const older = createServer((request, response) => {
    paths.push(`${request.method} ${request.url}`);
    response
      .writeHead(201, { "content-type": "application/json" })
      .end(JSON.stringify({ name: "search", access: "default" }));
  });
  const adm = await admFor(t, await listen(older));
  t.after(() => older.close());
  const refused = await adm(
    "add",
    "search",
    "https://search.example/mcp",
    "--scope",
    "read",
  );
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /adm update/);
  assert.deepEqual(paths, ["POST /v1/connectors"]);
});
