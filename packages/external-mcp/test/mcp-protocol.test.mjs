// ADM-167: /mcp on the MCP SDK answers as the hand-written server did, and
// also in the 2026-07-28 version. Only the lifecycle is a stand-in here; the
// SDK's own client against the built bundle is in bundle.test.mjs.
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createExternalMcpServer } from "../src/server.ts";

// Recorded from the hand-written server. Record a wanted change by hand.
const recorded = JSON.parse(
  await readFile(new URL("./mcp-answers.json", import.meta.url), "utf8"),
);
const both = "application/json, text/event-stream";
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function startServer(t, { admBinary = "/bin/false", onLog } = {}) {
  const log = [];
  const server = createExternalMcpServer({
    publicUrl: "http://127.0.0.1:9/mcp",
    admBinary,
    admEnvironment: { PATH: process.env.PATH },
    log: (event) => {
      log.push(event);
      onLog?.(event);
    },
    lifecycle: async (_method, path, body) => {
      assert.equal(path, "/v1/external-mcp/verify");
      assert.match(body.accessHash, /^[0-9a-f]{64}$/);
      return body.accessHash === (await goodHash)
        ? { status: 200, body: { clientId: "client-1" } }
        : {
            status: 403,
            body: { error: { message: "unknown access token" } },
          };
    },
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const post = async (body, headers = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer good-token",
        "content-type": "application/json",
        accept: both,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      type: response.headers.get("content-type"),
      headers: response.headers,
      text,
      body: text && JSON.parse(text),
    };
  };
  return { url, post, log };
}
const goodHash = crypto.subtle
  .digest("SHA-256", new TextEncoder().encode("good-token"))
  .then((digest) => Buffer.from(digest).toString("hex"));
const rpc = (method, params = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});
const modern = (method, params = {}) => ({
  message: rpc(method, { ...params, _meta: modernMeta }),
  headers: {
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
    ...(params.name ? { "mcp-name": params.name } : {}),
  },
});

test("initialize and tools/list answer exactly as the hand-written server did, with no session", async (t) => {
  const { post } = await startServer(t);
  for (const [protocolVersion, result] of Object.entries(recorded.initialize)) {
    const answer = await post(
      rpc("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      }),
    );
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.type, "application/json");
    assert.deepEqual(answer.body.result, result);
    assert.equal(answer.headers.get("mcp-session-id"), null);
  }
  // A signed-in client goes on with no new handshake.
  for (const headers of [
    {},
    { "mcp-protocol-version": "2025-06-18" },
    { "mcp-session-id": "of-another-replica" },
  ]) {
    const listed = await post(rpc("tools/list"), headers);
    assert.equal(listed.status, 200, listed.text);
    assert.deepEqual(listed.body.result, recorded.toolsList);
  }
  const accepted = await post({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(accepted.status, 202);
  assert.equal(accepted.text, "");
  assert.deepEqual((await post(rpc("ping"))).body.result, {});
});

test("execute returns text, structuredContent and its own errors as before", async (t) => {
  const { post, log } = await startServer(t);
  const call = async (args, name = "execute") =>
    (await post(rpc("tools/call", { name, arguments: args }))).body;
  assert.deepEqual((await call({ code: "return {a: 1}" })).result, {
    content: [{ type: "text", text: '{\n  "a": 1\n}' }],
    structuredContent: { value: { a: 1 } },
  });
  assert.deepEqual((await call({})).result, {
    isError: true,
    content: [
      { type: "text", text: "execute needs code: a string of JavaScript" },
    ],
  });
  const unknown = await call({}, "other");
  assert.equal(unknown.error.code, -32602);
  assert.match(unknown.error.message, /unknown tool other/);
  assert.equal((await post(rpc("resources/list"))).body.error.code, -32601);
  assert.ok(
    log.some(
      (line) =>
        line.event === "execute" &&
        line.clientId === "client-1" &&
        line.code === "return {a: 1}",
    ),
  );
});

test("a client that lists only one or no answer type in Accept is still served", async (t) => {
  const { post } = await startServer(t);
  for (const accept of ["application/json", "*/*", "text/event-stream", ""]) {
    const listed = await post(rpc("tools/list"), { accept });
    assert.equal(listed.status, 200, `${accept}: ${listed.text}`);
    assert.deepEqual(listed.body.result, recorded.toolsList);
  }
});

test("a batch of requests is answered as one", async (t) => {
  const { post } = await startServer(t);
  const { status, body } = await post([
    rpc("ping", {}, 1),
    rpc("tools/list", {}, 2),
  ]);
  assert.equal(status, 200);
  assert.deepEqual(body.map(({ id }) => id).sort(), [1, 2]);
});

test("a 2026-07-28 client gets the same tool, and nothing is held open for it", async (t) => {
  const { url, post } = await startServer(t);
  const client = new Client(
    { name: "test", version: "1" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: "Bearer good-token" } },
    }),
  );
  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
  const { tools } = await client.listTools();
  assert.deepEqual(tools, recorded.toolsList.tools);
  const result = await client.callTool({
    name: "execute",
    arguments: { code: "return 2" },
  });
  assert.deepEqual(result.structuredContent, { value: 2 });
  await client.close();

  const listen = modern("subscriptions/listen", {
    notifications: { toolsListChanged: true },
  });
  const refused = await post(listen.message, listen.headers);
  assert.equal(refused.type, "application/json");
  assert.ok(refused.body.error, refused.text);
});

test("GET and DELETE are refused: no stream and no session to end", async (t) => {
  const { url } = await startServer(t);
  for (const method of ["GET", "DELETE", "PUT"]) {
    const response = await fetch(url, {
      method,
      headers: { authorization: "Bearer good-token", accept: both },
    });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal(await response.text(), "");
  }
});

test("without a valid token no request reaches the SDK or has its body read, in any version", async (t) => {
  const { url, post, log } = await startServer(t);
  // Each of these gets another answer from the SDK, or from the JSON parser.
  const list = modern("tools/list");
  const requests = [
    [rpc("tools/list"), {}],
    [list.message, list.headers],
    [modern("server/discover").message, modern("server/discover").headers],
    [rpc("tools/list"), { "mcp-protocol-version": "1999-01-01" }],
    [rpc("tools/list"), { "content-type": "text/plain" }],
    ["{not json", {}],
    [[], {}],
  ];
  for (const [body, headers] of requests) {
    assert.notEqual((await post(body, headers)).status, 401);
    for (const [authorization, challenge] of [
      ["", /^Bearer resource_metadata="[^"]+"$/],
      ["Basic Z29vZC10b2tlbg==", /^Bearer resource_metadata="[^"]+"$/],
      ["Bearer bad-token", /^Bearer error="invalid_token", resource_metadata=/],
    ]) {
      const refused = await post(body, { ...headers, authorization });
      assert.equal(refused.status, 401, JSON.stringify([body, headers]));
      assert.equal(refused.body.error, "invalid_token");
      assert.match(refused.headers.get("www-authenticate"), challenge);
    }
  }
  // Refused while the body is still on its way.
  const unfinished = httpRequest(url, {
    method: "POST",
    headers: {
      authorization: "Bearer bad-token",
      "content-type": "application/json",
      "content-length": "1000",
    },
  });
  unfinished.on("error", () => {});
  unfinished.write("{");
  const [response] = await once(unfinished, "response");
  assert.equal(response.statusCode, 401);
  unfinished.destroy();
  assert.doesNotMatch(JSON.stringify(log), /good-token|bad-token/);
});

test("a body over 1 MiB is refused", async (t) => {
  const { post } = await startServer(t);
  const { status } = await post(
    rpc("tools/list", { padding: "x".repeat(1024 * 1024) }),
  );
  assert.equal(status, 413);
});

test("a failure inside the server is logged and answered without its text", async (t) => {
  const canary = "canary-4f1c";
  const { post, log } = await startServer(t, {
    onLog: (event) => {
      if (event.event === "execute") throw new Error("/opt/adm/secret-detail");
    },
  });
  const call = { name: "execute", arguments: { code: "return 1" } };
  for (const { message, headers } of [
    { message: rpc("tools/call", call), headers: {} },
    modern("tools/call", call),
  ]) {
    log.length = 0;
    const failed = await post(message, headers);
    assert.equal(failed.body.error.code, -32603, failed.text);
    assert.doesNotMatch(failed.text, /secret-detail/);
    assert.ok(
      log.some(
        (line) =>
          line.event === "error" &&
          line.path === "/mcp" &&
          line.message === "/opt/adm/secret-detail",
      ),
      JSON.stringify(log),
    );
  }
  for (const attempt of [
    rpc("tools/call", { name: "execute", arguments: canary }),
    rpc("initialize", { protocolVersion: { canary } }),
    { jsonrpc: "1.0", id: canary, method: canary },
    `{"${canary}`,
  ]) {
    const { text } = await post(attempt);
    assert.doesNotMatch(text, /node_modules|\bat .*:\d+:\d+|\.ts:|\.mjs:/);
  }
  assert.doesNotMatch(
    JSON.stringify(log.filter((line) => line.event !== "execute")),
    new RegExp(canary),
    "request bodies stay out of the log",
  );
});

test("a client that disconnects stops the adm it started", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "adm-mcp-disconnect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const adm = join(root, "adm");
  const pidFile = join(root, "pid");
  await writeFile(adm, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`);
  await chmod(adm, 0o755);
  const { url } = await startServer(t, { admBinary: adm });
  const call = { name: "execute", arguments: { code: 'return adm(["list"])' } };
  for (const { message, headers } of [
    { message: rpc("tools/call", call), headers: {} },
    modern("tools/call", call),
  ]) {
    await rm(pidFile, { force: true });
    const disconnect = new AbortController();
    const answered = fetch(url, {
      method: "POST",
      signal: disconnect.signal,
      headers: {
        authorization: "Bearer good-token",
        "content-type": "application/json",
        accept: both,
        ...headers,
      },
      body: JSON.stringify(message),
    }).then(
      async (response) => assert.fail(await response.text()),
      () => {},
    );
    const until = async (what, check) => {
      const deadline = Date.now() + 10_000;
      while (!(await check())) {
        assert.ok(Date.now() < deadline, what);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await until("adm started", () =>
      stat(pidFile).then(
        ({ size }) => size > 1,
        () => false,
      ),
    );
    const pid = Number(await readFile(pidFile, "utf8"));
    disconnect.abort();
    await answered;
    await until("adm was stopped", () => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  }
});
