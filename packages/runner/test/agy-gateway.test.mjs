import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import {
  createAgyGateway,
  GOOGLE_CONNECT_TIMEOUT_MS,
  GOOGLE_IDLE_TIMEOUT_MS,
  MAX_BUFFERED_BODY_BYTES_PER_WORKSPACE,
  MAX_BUFFERED_BODY_BYTES_TOTAL,
  MAX_OPEN_CALLS_PER_WORKSPACE,
  MAX_POD_TOKEN_BYTES,
  MAX_REQUEST_BODY_BYTES,
  MAX_WAITING_ADMISSIONS_PER_IP,
  OPEN_CALL_RECHECK_GRACE_MS,
  OPEN_CALL_RECHECK_INTERVAL_MS,
  UPLOAD_STALL_TIMEOUT_MS,
} from "../src/agy-gateway.ts";
import { unusedFixedPort } from "./fixed-port.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const makeJwt = (payload) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.c2lnbmF0dXJl`;
const POD_TOKEN_1 = makeJwt({ sub: "pod-1" });
const POD_TOKEN_2 = makeJwt({ sub: "pod-2" });
const POD_DENIED = makeJwt({ sub: "pod-denied" });

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function readBody(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function startServer(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", (error) => {
      if (chunks.length > 0) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(error);
    });
    socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sendRequest(port, { method = "POST", path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers,
        agent: false,
      },
      async (res) => {
        try {
          const data = await readBody(res);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: data,
            text: data.toString("utf8"),
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function setupFixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-gateway-test-"));
  const identityTokenFile = join(dir, "identity-token");
  const initialGatewayToken = options.gatewayToken ?? "gateway-sa-token-1";
  await writeFile(identityTokenFile, `${initialGatewayToken}\n`, {
    mode: 0o600,
  });

  const lifecycleCalls = [];
  let lifecycleHandler =
    options.lifecycleHandler ??
    (async (_req, res, body) => {
      if (body.token === POD_TOKEN_1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace: "ws-1",
            accessToken: "test-google-token-1",
            expires: (options.now?.() ?? Date.now()) + 10 * 60 * 1000,
          }),
        );
        return;
      }
      if (body.token === POD_TOKEN_2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace: "ws-2",
            accessToken: "test-google-token-2",
            expires: (options.now?.() ?? Date.now()) + 10 * 60 * 1000,
          }),
        );
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "FORBIDDEN", message: "workspace is not active" },
        }),
      );
    });

  const lifecycleServer = createHttpServer(async (req, res) => {
    const raw = await readBody(req);
    const body = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    lifecycleCalls.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      body,
    });
    await lifecycleHandler(req, res, body);
  });

  const googleCalls = [];
  let googleHandler =
    options.googleHandler ??
    (async (req, res) => {
      const body = await readBody(req);
      googleCalls.push({
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        body,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });

  const googleServer = createHttpServer(async (req, res) => {
    await googleHandler(req, res);
  });

  const lifecycle = await startServer(lifecycleServer);
  const google = await startServer(googleServer);

  const logs = [];
  const gateway = createAgyGateway({
    lifecycleUrl: options.lifecycleUrl ?? lifecycle.url,
    identityTokenFile: options.identityTokenFile ?? identityTokenFile,
    googleUpstream: options.googleUpstream ?? {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: google.port,
    },
    log: (line) => logs.push(line),
    ...options.gatewayOptions,
  });

  gateway.server.listen(0, "127.0.0.1");
  gateway.controlServer.listen(0, "127.0.0.1");
  gateway.probeServer.listen(0, "127.0.0.1");
  await Promise.all([
    once(gateway.server, "listening"),
    once(gateway.controlServer, "listening"),
    once(gateway.probeServer, "listening"),
  ]);
  const port = gateway.server.address().port;
  const controlPort = gateway.controlServer.address().port;
  const probePort = gateway.probeServer.address().port;

  t.after(async () => {
    await gateway.forceClose();
    await google.close();
    await lifecycle.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    identityTokenFile,
    port,
    controlPort,
    probePort,
    gateway,
    logs,
    lifecycle,
    google,
    lifecycleCalls,
    googleCalls,
    setLifecycleHandler: (fn) => {
      lifecycleHandler = fn;
    },
    setGoogleHandler: (fn) => {
      googleHandler = fn;
    },
  };
}

test("limit constants match specification", () => {
  assert.equal(MAX_REQUEST_BODY_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_OPEN_CALLS_PER_WORKSPACE, 16);
  assert.equal(GOOGLE_CONNECT_TIMEOUT_MS, 10_000);
  assert.equal(GOOGLE_IDLE_TIMEOUT_MS, 10 * 60 * 1000);
  assert.equal(UPLOAD_STALL_TIMEOUT_MS, 60_000);
  assert.equal(MAX_BUFFERED_BODY_BYTES_PER_WORKSPACE, 32 * 1024 * 1024);
  assert.equal(MAX_BUFFERED_BODY_BYTES_TOTAL, 256 * 1024 * 1024);
  assert.equal(MAX_WAITING_ADMISSIONS_PER_IP, 4);
  assert.equal(MAX_POD_TOKEN_BYTES, 8 * 1024);
  assert.equal(OPEN_CALL_RECHECK_GRACE_MS, 2 * 60 * 1000);
  assert.equal(OPEN_CALL_RECHECK_INTERVAL_MS, 2 * 60 * 1000);
});

test("allowlist permits every specified Google RPC and userinfo endpoint with allowed queries", async (t) => {
  const fx = await setupFixture(t);
  const auth = { authorization: `Bearer ${POD_TOKEN_1}` };

  const rpcs = [
    "loadCodeAssist",
    "fetchAdminControls",
    "fetchUserInfo",
    "retrieveUserQuotaSummary",
    "fetchAvailableModels",
    "listExperiments",
    "streamGenerateContent",
    "generateContent",
  ];

  for (const rpc of rpcs) {
    const plain = await sendRequest(fx.port, {
      method: "POST",
      path: `/google/daily-cloudcode-pa.googleapis.com/v1internal:${rpc}`,
      headers: auth,
      body: "{}",
    });
    assert.equal(plain.status, 200, rpc);
    assert.equal(JSON.parse(plain.text).path, `/v1internal:${rpc}`);

    const withJson = await sendRequest(fx.port, {
      method: "POST",
      path: `/google/daily-cloudcode-pa.googleapis.com/v1internal:${rpc}?alt=json`,
      headers: auth,
      body: "{}",
    });
    assert.equal(withJson.status, 200, `${rpc}?alt=json`);
    assert.equal(JSON.parse(withJson.text).path, `/v1internal:${rpc}?alt=json`);
  }

  const sse = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: auth,
    body: "{}",
  });
  assert.equal(sse.status, 200);
  assert.equal(
    JSON.parse(sse.text).path,
    "/v1internal:streamGenerateContent?alt=sse",
  );

  for (const query of ["", "?alt=json"]) {
    const info = await sendRequest(fx.port, {
      method: "GET",
      path: `/google/www.googleapis.com/oauth2/v2/userinfo${query}`,
      headers: auth,
    });
    assert.equal(info.status, 200, `userinfo${query}`);
    assert.equal(JSON.parse(info.text).path, `/oauth2/v2/userinfo${query}`);
  }
});

test("allowlist refuses disallowed hosts, paths, methods, encodings, smuggling, queries, and CONNECT without reaching Google or lifecycle", async (t) => {
  const fx = await setupFixture(t);
  const auth = { authorization: `Bearer ${POD_TOKEN_1}` };

  const httpCases = [
    {
      name: "another host",
      method: "POST",
      path: "/google/evil.example/v1internal:generateContent",
      expectHost: "evil.example",
      expectPath: "/v1internal:generateContent",
    },
    {
      name: "another path on allowed host",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:secretAdmin",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal:secretAdmin",
    },
    {
      name: "wrong method on cloudcode",
      method: "GET",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal:generateContent",
    },
    {
      name: "wrong method on userinfo",
      method: "POST",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      expectHost: "www.googleapis.com",
      expectPath: "/oauth2/v2/userinfo",
    },
    {
      name: "%3A encoded colon",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal%3AgenerateContent",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal%3AgenerateContent",
    },
    {
      name: "dot-dot traversal /../",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/a/../v1internal:generateContent",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/a/../v1internal:generateContent",
    },
    {
      name: "double slash before path",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com//v1internal:generateContent",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "//v1internal:generateContent",
    },
    {
      name: "double slash before google",
      method: "POST",
      path: "//google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    },
    {
      name: "query with key=",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent?key=query-key-one",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal:generateContent",
      mustNotContain: "query-key-one",
    },
    {
      name: "query with alt=sse&key=",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse&key=query-key-two",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal:streamGenerateContent",
      mustNotContain: "query-key-two",
    },
    {
      name: "query with access_token=",
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo?access_token=injected-query-tok",
      expectHost: "www.googleapis.com",
      expectPath: "/oauth2/v2/userinfo",
      mustNotContain: "injected-query-tok",
    },
    {
      name: "alt=sse on non-streaming RPC",
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent?alt=sse",
      expectHost: "daily-cloudcode-pa.googleapis.com",
      expectPath: "/v1internal:generateContent",
      mustNotContain: "alt=sse",
    },
    {
      name: "userinfo host",
      method: "GET",
      path: "/google/www.googleapis.com@evil.example/oauth2/v2/userinfo",
      expectHost: "www.googleapis.com@evil.example",
      expectPath: "/oauth2/v2/userinfo",
    },
  ];

  for (const c of httpCases) {
    const res = await sendRequest(fx.port, {
      method: c.method,
      path: c.path,
      headers: auth,
    });
    assert.equal(res.status, 403, c.name);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.error.code, "AGY_CALL_REFUSED", c.name);
    if (c.expectHost)
      assert.ok(
        parsed.error.message.includes(c.expectHost),
        `${c.name}: ${parsed.error.message}`,
      );
    if (c.expectPath)
      assert.ok(
        parsed.error.message.includes(c.expectPath),
        `${c.name}: ${parsed.error.message}`,
      );
    if (c.mustNotContain)
      assert.ok(
        !res.text.includes(c.mustNotContain),
        `${c.name}: query leaked in ${res.text}`,
      );
  }

  // Absolute-form request line over raw TCP
  const absRaw = await sendRawHttp(
    fx.port,
    "POST http://daily-cloudcode-pa.googleapis.com/v1internal:generateContent?key=AbsSecret HTTP/1.1\r\n" +
      "Host: daily-cloudcode-pa.googleapis.com\r\n" +
      "Authorization: Bearer pod-token-1\r\n" +
      "Connection: close\r\n\r\n",
  );
  assert.match(absRaw, /^HTTP\/1\.1 403 /);
  assert.match(absRaw, /AGY_CALL_REFUSED/);
  assert.doesNotMatch(absRaw, /AbsSecret/);

  // CONNECT request over raw TCP
  const connectRaw = await sendRawHttp(
    fx.port,
    "CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\n" +
      "Host: daily-cloudcode-pa.googleapis.com:443\r\n\r\n",
  );
  assert.match(connectRaw, /^HTTP\/1\.1 403 /);
  assert.match(connectRaw, /AGY_CALL_REFUSED/);

  assert.equal(fx.googleCalls.length, 0, "nothing must reach Google");
  assert.equal(fx.lifecycleCalls.length, 0, "checked before admission");

  // None of the queries leaked into logs either
  const allLogs = fx.logs.join("\n");
  for (const secret of [
    "query-key-one",
    "query-key-two",
    "injected-query-tok",
    "AbsSecret",
  ]) {
    assert.ok(!allLogs.includes(secret), `log leaked query ${secret}`);
  }
});

test("admission: reads identity token file each time, caches yes up to 2 min or expires-1 min, never caches no, coalesces concurrent calls, 503 when lifecycle unreachable", async (t) => {
  let now = 1_700_000_000_000;
  const fx = await setupFixture(t, {
    now: () => now,
    gatewayOptions: { now: () => now },
  });

  // 1. Concurrent calls with the same token share one lifecycle question
  const gate = deferred();
  let admitCount = 0;
  fx.setLifecycleHandler(async (_req, res, body) => {
    admitCount += 1;
    await gate.promise;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        workspace: "ws-1",
        accessToken: "test-google-tok-1",
        expires: now + 10 * 60 * 1000,
      }),
    );
  });

  const p1 = sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  const p2 = sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  // Wait for lifecycle to receive the single question
  while (fx.lifecycleCalls.length === 0)
    await new Promise((r) => setImmediate(r));
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(admitCount, 1);
  assert.equal(
    fx.lifecycleCalls[0].authorization,
    "Bearer gateway-sa-token-1",
  );
  assert.equal(fx.lifecycleCalls[0].url, "/v1/agy-gateway/admit");
  assert.deepEqual(fx.lifecycleCalls[0].body, { token: POD_TOKEN_1 });

  // 2. Cached for 2 minutes
  now += 119_000;
  const cached = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(cached.status, 200);
  assert.equal(admitCount, 1);

  // Rotate identity token file before cache expires
  await writeFile(fx.identityTokenFile, "gateway-sa-token-rotated\n", {
    mode: 0o600,
  });

  // Advance past 2 minutes: re-asks lifecycle with new identity token and shorter access token expiry (90s left -> cached only 30s)
  now += 2_000;
  fx.setLifecycleHandler(async (_req, res) => {
    admitCount += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        workspace: "ws-1",
        accessToken: "test-google-tok-short",
        expires: now + 90_000,
      }),
    );
  });
  const afterTtl = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(afterTtl.status, 200);
  assert.equal(admitCount, 2);
  assert.equal(
    fx.lifecycleCalls.at(-1).authorization,
    "Bearer gateway-sa-token-rotated",
  );

  // Within expires - 1 min (29s later): still cached
  now += 29_000;
  assert.equal(
    (
      await sendRequest(fx.port, {
        method: "GET",
        path: "/google/www.googleapis.com/oauth2/v2/userinfo",
        headers: { authorization: `Bearer ${POD_TOKEN_1}` },
      })
    ).status,
    200,
  );
  assert.equal(admitCount, 2);

  // Past expires - 1 min (2s later): asks again!
  now += 2_000;
  assert.equal(
    (
      await sendRequest(fx.port, {
        method: "GET",
        path: "/google/www.googleapis.com/oauth2/v2/userinfo",
        headers: { authorization: `Bearer ${POD_TOKEN_1}` },
      })
    ).status,
    200,
  );
  assert.equal(admitCount, 3);

  // 3. 403 from lifecycle -> 403 AGY_NOT_ADMITTED with lifecycle message, never cached
  {
    let calls = 0;
    fx.setLifecycleHandler(async (_req, res) => {
      calls += 1;
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "DENIED", message: "lifecycle said no (403)" },
        }),
      );
    });
    const denied1 = await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${POD_DENIED}` },
    });
    assert.equal(denied1.status, 403);
    assert.deepEqual(JSON.parse(denied1.text), {
      error: {
        code: "AGY_NOT_ADMITTED",
        message: "lifecycle said no (403)",
      },
    });
    // Second call asks lifecycle again (no is not remembered)
    await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${POD_DENIED}` },
    });
    assert.equal(calls, 2);
  }

  // 4. Missing or non-Bearer Authorization -> 403 AGY_NOT_ADMITTED without calling lifecycle
  const lifecycleBefore = fx.lifecycleCalls.length;
  const noAuth = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
  });
  assert.equal(noAuth.status, 403);
  assert.equal(JSON.parse(noAuth.text).error.code, "AGY_NOT_ADMITTED");
  assert.equal(fx.lifecycleCalls.length, lifecycleBefore);

  // 5. Lifecycle unreachable -> 503, never yes
  const deadPort = await unusedFixedPort();
  const deadFx = await setupFixture(t, {
    lifecycleUrl: `http://127.0.0.1:${deadPort}`,
  });
  const unreach = await sendRequest(deadFx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(unreach.status, 503);
  assert.equal(deadFx.googleCalls.length, 0);
});

test("headers filtering, no redirects (3xx -> 502), response header stripping, and token secrecy including echoed error bodies", async (t) => {
  const podToken = makeJwt({ sub: "pod-identity-value-one" });
  const accessToken = "google-upstream-token-value-one";
  const gatewayToken = "gateway-identity-value-one";

  const fx = await setupFixture(t, {
    gatewayToken,
    lifecycleHandler: async (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-sec",
          accessToken,
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  // 1. Header allowlist to Google & response header filtering from Google
  fx.setGoogleHandler(async (req, res) => {
    const body = await readBody(req);
    fx.googleCalls.push({
      headers: { ...req.headers },
      body: body.toString("utf8"),
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "x-google-trace": "trace-123",
      "set-cookie": "SID=secret-cookie",
      "keep-alive": "timeout=5",
      connection: "keep-alive, x-hop-custom",
      "x-hop-custom": "must-be-dropped",
      "proxy-authenticate": "Basic",
      "x-echoed-auth": `Bearer ${accessToken}`,
    });
    res.end(JSON.stringify({ ok: true }));
  });

  const payload = JSON.stringify({ prompt: "hello" });
  const ok = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${podToken}`,
      "content-type": "application/json",
      "content-encoding": "identity",
      accept: "application/json",
      "accept-encoding": "gzip",
      "user-agent": "agy/1.6.6",
      "x-goog-api-client": "gl-node/24",
      "x-goog-request-params": "project=p1",
      "x-aicode-account-track": "consumer",
      "content-length": String(Buffer.byteLength(payload)),
      // Must be dropped:
      "x-goog-api-key": "attacker-api-key",
      "x-goog-user-project": "attacker-project",
      cookie: "session=attacker",
      "x-custom-extra": "drop-me",
    },
    body: payload,
  });

  assert.equal(ok.status, 200);
  const sentHeaders = fx.googleCalls[0].headers;
  assert.equal(sentHeaders.host, "daily-cloudcode-pa.googleapis.com");
  assert.equal(sentHeaders.authorization, `Bearer ${accessToken}`);
  assert.equal(sentHeaders["content-type"], "application/json");
  assert.equal(sentHeaders["content-encoding"], "identity");
  assert.equal(sentHeaders.accept, "application/json");
  assert.equal(sentHeaders["accept-encoding"], "gzip");
  assert.equal(sentHeaders["user-agent"], "agy/1.6.6");
  assert.equal(sentHeaders["x-goog-api-client"], "gl-node/24");
  assert.equal(sentHeaders["x-goog-request-params"], "project=p1");
  assert.equal(sentHeaders["x-aicode-account-track"], "consumer");
  assert.equal(sentHeaders["content-length"], String(Buffer.byteLength(payload)));
  // Dropped headers & pod token never reach Google
  assert.equal(sentHeaders["x-goog-api-key"], undefined);
  assert.equal(sentHeaders["x-goog-user-project"], undefined);
  assert.equal(sentHeaders.cookie, undefined);
  assert.equal(sentHeaders["x-custom-extra"], undefined);
  assert.ok(!JSON.stringify(sentHeaders).includes(podToken));

  // Response headers: kept normal header, dropped set-cookie & hop-by-hop, scrubbed echoed access token
  assert.equal(ok.headers["x-google-trace"], "trace-123");
  assert.equal(ok.headers["set-cookie"], undefined);
  assert.equal(ok.headers["keep-alive"], undefined);
  assert.equal(ok.headers["x-hop-custom"], undefined);
  assert.equal(ok.headers["proxy-authenticate"], undefined);
  assert.ok(!JSON.stringify(ok.headers).includes(accessToken));

  // 2. Redirect (3xx) is never followed and becomes 502
  let redirectCalls = 0;
  fx.setGoogleHandler(async (_req, res) => {
    redirectCalls += 1;
    res.writeHead(302, { location: "https://evil.example/steal" });
    res.end("redirecting");
  });
  const redir = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${podToken}` },
    body: "{}",
  });
  assert.equal(redir.status, 502);
  assert.equal(redirectCalls, 1);
  assert.equal(redir.headers.location, undefined);

  // 3. Google echoes the request's Authorization header in a plain error body (split across chunks)
  fx.setGoogleHandler(async (req, res) => {
    const echoed = `bad request; headers were Authorization: ${req.headers.authorization} end`;
    const split = echoed.indexOf(accessToken) + 10;
    res.writeHead(400, { "content-type": "text/plain" });
    res.write(echoed.slice(0, split));
    await new Promise((r) => setImmediate(r));
    res.end(echoed.slice(split));
  });
  const plainErr = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${podToken}` },
    body: "{}",
  });
  assert.equal(plainErr.status, 400);
  assert.ok(!plainErr.text.includes(accessToken));
  assert.match(plainErr.text, /\[redacted\]/);

  // 4. Google echoes the request's Authorization header in a gzipped error body
  fx.setGoogleHandler(async (req, res) => {
    const gz = gzipSync(
      JSON.stringify({
        error: "invalid",
        echo: req.headers.authorization,
      }),
    );
    res.writeHead(400, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": String(gz.length),
    });
    res.end(gz);
  });
  const gzErr = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${podToken}`,
      "accept-encoding": "gzip",
    },
    body: "{}",
  });
  assert.equal(gzErr.status, 400);
  assert.ok(!gzErr.text.includes(accessToken));
  assert.ok(!gzErr.body.includes(Buffer.from(accessToken)));
  assert.match(gzErr.text, /\[redacted\]/);

  // 5. Check every log line: valid JSON with exact fields, zero secrets/hashes/headers/bodies
  assert.ok(fx.logs.length >= 4);
  const forbidden = [
    podToken,
    sha256(podToken),
    accessToken,
    sha256(accessToken),
    gatewayToken,
    sha256(gatewayToken),
    "attacker-api-key",
    "hello",
  ];
  for (const line of fx.logs) {
    const entry = JSON.parse(line);
    assert.deepEqual(Object.keys(entry).sort(), [
      "bytesIn",
      "bytesOut",
      "host",
      "method",
      "ms",
      "path",
      "status",
      "workspace",
    ]);
    for (const secret of forbidden) {
      assert.ok(!line.includes(secret), `log leaked ${secret}: ${line}`);
    }
  }
});

test("streaming: caller receives first SSE event before Google sends second, and caller leaving ends Google's side", async (t) => {
  const fx = await setupFixture(t);
  const allowSecond = deferred();
  const googleClosed = deferred();
  let streamCount = 0;

  fx.setGoogleHandler(async (req, res) => {
    streamCount += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: event-1\n\n");
    if (streamCount === 1) {
      await allowSecond.promise;
      res.write("data: event-2\n\n");
      res.end();
    } else {
      req.on("close", () => googleClosed.resolve("req-close"));
      res.on("close", () => googleClosed.resolve("res-close"));
    }
  });

  // 1. First event arrives before second is sent
  const req1 = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  req1.end("{}");
  const [res1] = await once(req1, "response");
  assert.equal(res1.statusCode, 200);
  const [firstChunk] = await once(res1, "data");
  assert.equal(firstChunk.toString("utf8"), "data: event-1\n\n");

  allowSecond.resolve();
  const rest = await readBody(res1);
  assert.equal(rest.toString("utf8"), "data: event-2\n\n");

  // 2. Request body streams as chunks arrive: Google sees chunk 1 before caller sends chunk 2
  const googleGotChunk1 = deferred();
  fx.setGoogleHandler(async (req, res) => {
    const chunks = [];
    req.on("data", (chunk) => {
      chunks.push(chunk);
      if (chunks.length === 1) googleGotChunk1.resolve(chunk.toString("utf8"));
    });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(Buffer.concat(chunks));
    });
  });
  const uploadReq = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${POD_TOKEN_1}`,
      "transfer-encoding": "chunked",
    },
    agent: false,
  });
  const uploadAnswered = once(uploadReq, "response");
  uploadReq.write("first-request-chunk|");
  assert.equal(await googleGotChunk1.promise, "first-request-chunk|");
  uploadReq.end("second-request-chunk");
  const [uploadRes] = await uploadAnswered;
  assert.equal(uploadRes.statusCode, 200);
  assert.equal(
    (await readBody(uploadRes)).toString("utf8"),
    "first-request-chunk|second-request-chunk",
  );

  // 3. Caller leaving ends Google's side
  fx.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: event-1\n\n");
    req.on("close", () => googleClosed.resolve("req-close"));
    res.on("close", () => googleClosed.resolve("res-close"));
  });
  const req2 = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  req2.end("{}");
  const [res2] = await once(req2, "response");
  await once(res2, "data");
  req2.destroy();
  res2.destroy();

  await Promise.race([
    googleClosed.promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("Google side did not close")), 3_000),
    ),
  ]);
});

test("401 retry: retried once with new token and full body; 401 after first byte, 500, and dropped connection are not retried", async (t) => {
  const fx = await setupFixture(t);
  let admitVersion = 0;
  fx.setLifecycleHandler(async (_req, res) => {
    admitVersion += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        workspace: "ws-1",
        accessToken: `test-google-version-${admitVersion}`,
        expires: Date.now() + 10 * 60 * 1000,
      }),
    );
  });

  // 1. 401 once -> re-admitted and repeated once with new token and identical request body
  const seen = [];
  fx.setGoogleHandler(async (req, res) => {
    const body = (await readBody(req)).toString("utf8");
    seen.push({ auth: req.headers.authorization, body });
    if (seen.length === 1) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "token expired" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ retried: true }));
  });

  const retried = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: '{"msg":"keep-this-body"}',
  });
  assert.equal(retried.status, 200);
  assert.deepEqual(seen, [
    { auth: "Bearer test-google-version-1", body: '{"msg":"keep-this-body"}' },
    { auth: "Bearer test-google-version-2", body: '{"msg":"keep-this-body"}' },
  ]);

  // 2. 401 twice -> only repeated once (2 total Google attempts)
  let double401Attempts = 0;
  fx.setGoogleHandler(async (req, res) => {
    await readBody(req);
    double401Attempts += 1;
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "still unauthorized", token: req.headers.authorization }));
  });
  const still401 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(still401.status, 401);
  assert.equal(double401Attempts, 2);
  assert.ok(!still401.text.includes("test-google-version-"));

  // 3. 500 -> not repeated
  let count500 = 0;
  fx.setGoogleHandler(async (req, res) => {
    await readBody(req);
    count500 += 1;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "server boom" }));
  });
  const r500 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(r500.status, 500);
  assert.equal(count500, 1);

  // 4. Dropped connection before headers -> 502, not repeated
  let countDrop = 0;
  fx.setGoogleHandler(async (req, res) => {
    countDrop += 1;
    req.socket.destroy();
  });
  const rDrop = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(rDrop.status, 502);
  assert.equal(countDrop, 1);

  // 5. 401 / drop after the first byte -> not repeated
  let countAfterFirstByte = 0;
  fx.setGoogleHandler(async (_req, res) => {
    countAfterFirstByte += 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"error":{"code":401}}\n\n');
    await new Promise((r) => setImmediate(r));
    res.socket.destroy();
  });
  const reqAfter = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  reqAfter.end("{}");
  const [resAfter] = await once(reqAfter, "response");
  assert.equal(resAfter.statusCode, 200);
  const chunks = [];
  await new Promise((resolve) => {
    resAfter.on("data", (c) => chunks.push(c));
    resAfter.on("error", resolve);
    resAfter.on("close", resolve);
    resAfter.on("end", resolve);
  });
  assert.match(Buffer.concat(chunks).toString("utf8"), /401/);
  assert.equal(countAfterFirstByte, 1);
});

test("POST /v1/recheck: ends revoked open stream on both sides, refuses next call, and coalesces concurrent rechecks", async (t) => {
  const fx = await setupFixture(t);
  let admitted = true;
  let recheckAdmitGate = null;
  let admitCalls = 0;

  fx.setLifecycleHandler(async (_req, res) => {
    admitCalls += 1;
    if (recheckAdmitGate) await recheckAdmitGate.promise;
    if (admitted) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-1",
          accessToken: "test-google-live",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    } else {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "REVOKED", message: "signed out" },
        }),
      );
    }
  });

  const googleEnded = deferred();
  fx.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: open\n\n");
    req.on("close", () => googleEnded.resolve("req-close"));
    res.on("close", () => googleEnded.resolve("res-close"));
  });

  // Start an open stream
  const req = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  req.end("{}");
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 200);
  await once(res, "data");
  assert.equal(admitCalls, 1);

  // Coalescing: 5 concurrent /v1/recheck calls while pass 1 is held -> at most 2 passes (1 running + 1 waiting)
  recheckAdmitGate = deferred();
  const recheckPromises = Array.from({ length: 5 }, () =>
    sendRequest(fx.controlPort, { method: "POST", path: "/v1/recheck" }),
  );
  while (admitCalls < 2) await new Promise((r) => setImmediate(r));
  // Release pass 1 (and allow pass 2 immediately)
  const firstGate = recheckAdmitGate;
  recheckAdmitGate = null;
  firstGate.resolve();
  const recheckResults = await Promise.all(recheckPromises);
  for (const r of recheckResults) {
    assert.equal(r.status, 200);
    assert.equal(r.text, "{}");
  }
  // 1 initial + 1 pass 1 + 1 queued pass 2 = 3 total lifecycle calls (never 1 + 5 = 6)
  assert.equal(admitCalls, 3);

  // Now revoke and trigger /v1/recheck -> open stream ends on both sides!
  admitted = false;
  const callerEnded = deferred();
  res.on("close", () => callerEnded.resolve("closed"));
  res.on("error", () => callerEnded.resolve("errored"));
  res.resume();

  const revokeRecheck = await sendRequest(fx.controlPort, {
    method: "POST",
    path: "/v1/recheck",
  });
  assert.equal(revokeRecheck.status, 200);
  assert.equal(revokeRecheck.text, "{}");

  await Promise.race([
    Promise.all([googleEnded.promise, callerEnded.promise]),
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("stream did not end on recheck")), 3_000),
    ),
  ]);

  // Next call is refused immediately
  const next = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(next.status, 403);
  assert.deepEqual(JSON.parse(next.text), {
    error: { code: "AGY_NOT_ADMITTED", message: "signed out" },
  });
});

test("limits: two workspaces have independent 16-call limits, body > limit is 413, idle and connect timeouts are 504", async (t) => {
  const fx = await setupFixture(t, {
    gatewayOptions: { maxRequestBodyBytes: 1024 },
  });

  // 1. Per-workspace 16 open calls: workspace 1's 17th gets 429, workspace 2 still gets 200
  const releaseWs1 = deferred();
  fx.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: hold\n\n");
    if (req.headers.authorization === "Bearer test-google-token-1") {
      await releaseWs1.promise;
    }
    res.end("data: done\n\n");
  });

  const openReqs = [];
  for (let i = 0; i < MAX_OPEN_CALLS_PER_WORKSPACE; i++) {
    const req = httpRequest({
      host: "127.0.0.1",
      port: fx.port,
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      headers: { authorization: `Bearer ${POD_TOKEN_1}` },
      agent: false,
    });
    req.end("{}");
    const [res] = await once(req, "response");
    assert.equal(res.statusCode, 200, `call ${i}`);
    await once(res, "data");
    openReqs.push({ req, res });
  }

  // 17th call for ws-1 -> 429
  const blocked = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(blocked.status, 429);

  // ws-2 is NOT blocked by ws-1
  const ws2 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_2}` },
    body: "{}",
  });
  assert.equal(ws2.status, 200);

  releaseWs1.resolve();
  await Promise.all(openReqs.map(({ res }) => readBody(res)));

  // 2. Body over limit -> 413 (both via content-length and via streamed chunked body)
  const overCl = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${POD_TOKEN_1}`,
      "content-length": "1025",
    },
    body: "x".repeat(1025),
  });
  assert.equal(overCl.status, 413);

  const chunkedReq = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${POD_TOKEN_1}`,
      "transfer-encoding": "chunked",
    },
    agent: false,
  });
  const chunkedAnswered = once(chunkedReq, "response");
  chunkedReq.write("a".repeat(600));
  chunkedReq.write("b".repeat(500));
  // Deliberately do not end request: must answer 413 immediately
  const [chunkedRes] = await chunkedAnswered;
  assert.equal(chunkedRes.statusCode, 413);
  await readBody(chunkedRes);
  chunkedReq.on("error", () => {}).destroy();

  // 3. Idle timeout from Google -> 504
  const slowFx = await setupFixture(t, {
    gatewayOptions: { idleTimeoutMs: 120 },
  });
  slowFx.setGoogleHandler(async (_req, _res) => {
    // Never sends a byte
  });
  const timedOut = await sendRequest(slowFx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(timedOut.status, 504);

  // 4. Connect timeout (stalled TLS handshake) -> 504
  const stalledSockets = [];
  const stalledTcp = createNetServer((sock) => {
    stalledSockets.push(sock);
  });
  stalledTcp.listen(0, "127.0.0.1");
  await once(stalledTcp, "listening");
  t.after(async () => {
    for (const s of stalledSockets) s.destroy();
    await new Promise((r) => stalledTcp.close(r));
  });
  const connFx = await setupFixture(t, {
    googleUpstream: {
      protocol: "https:",
      hostname: "127.0.0.1",
      port: stalledTcp.address().port,
    },
    gatewayOptions: { connectTimeoutMs: 120 },
  });
  const connTimedOut = await sendRequest(connFx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    body: "{}",
  });
  assert.equal(connTimedOut.status, 504);
});

test("HTTPS upstream verifies TLS certificates by default", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-tls-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  await promisify(execFile)("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-nodes",
    "-subj",
    "/CN=www.googleapis.com",
    "-addext",
    "subjectAltName=DNS:www.googleapis.com",
  ]);
  const [key, cert] = await Promise.all([
    readFile(keyPath),
    readFile(certPath),
  ]);
  const tlsGoogle = createHttpsServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tls: true }));
  });
  const started = await startServer(tlsGoogle);
  t.after(() => started.close());

  // Without trusting the self-signed cert, certificate check rejects it -> 502
  const untrusted = await setupFixture(t, {
    googleUpstream: {
      protocol: "https:",
      hostname: "127.0.0.1",
      port: started.port,
      servername: "www.googleapis.com",
    },
  });
  const rejected = await sendRequest(untrusted.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(rejected.status, 502);

  // With the matching CA, certificate check succeeds -> 200
  const trusted = await setupFixture(t, {
    googleUpstream: {
      protocol: "https:",
      hostname: "127.0.0.1",
      port: started.port,
      servername: "www.googleapis.com",
      ca: cert,
    },
  });
  const ok = await sendRequest(trusted.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { tls: true });
});

test("health probes and graceful shutdown: /ready turns 503, new calls 503, open call finishes, drain timeout & second signal end at once", async (t) => {
  const fx = await setupFixture(t);

  // Health and readiness probes on separate probe port
  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/health" })).status,
    200,
  );
  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/ready" })).status,
    200,
  );
  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/other" })).status,
    404,
  );

  // Open a stream, then initiate graceful shutdown
  const finishStream = deferred();
  fx.setGoogleHandler(async (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: before-sigterm\n\n");
    await finishStream.promise;
    res.end("data: after-sigterm\n\n");
  });

  const openReq = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  openReq.end("{}");
  const [openRes] = await once(openReq, "response");
  const [first] = await once(openRes, "data");
  assert.equal(first.toString("utf8"), "data: before-sigterm\n\n");

  const shuttingDown = fx.gateway.shutdown();

  // /ready turns 503, /health stays 200, new calls get 503
  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/ready" })).status,
    503,
  );
  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/health" })).status,
    200,
  );
  const rejected = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(rejected.status, 503);

  // Open stream still finishes cleanly, then shutdown resolves
  finishStream.resolve();
  const rest = await readBody(openRes);
  assert.equal(rest.toString("utf8"), "data: after-sigterm\n\n");
  await shuttingDown;

  // Drain timeout ends stuck open calls
  const fxTimeout = await setupFixture(t, {
    gatewayOptions: { drainTimeoutMs: 120 },
  });
  const googleClosedOnDrain = deferred();
  fxTimeout.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: stuck\n\n");
    req.on("close", () => googleClosedOnDrain.resolve());
    res.on("close", () => googleClosedOnDrain.resolve());
  });
  const stuckReq = httpRequest({
    host: "127.0.0.1",
    port: fxTimeout.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  stuckReq.end("{}");
  const [stuckRes] = await once(stuckReq, "response");
  await once(stuckRes, "data");
  stuckRes.on("error", () => {});
  stuckRes.resume();

  await fxTimeout.gateway.shutdown();
  await googleClosedOnDrain.promise;

  // Second signal (forceClose) ends a stuck call at once despite a long drain timeout
  const fxForce = await setupFixture(t, {
    gatewayOptions: { drainTimeoutMs: 25 * 60 * 1000 },
  });
  const googleClosedOnForce = deferred();
  fxForce.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: stuck-force\n\n");
    req.on("close", () => googleClosedOnForce.resolve());
    res.on("close", () => googleClosedOnForce.resolve());
  });
  const forceReq = httpRequest({
    host: "127.0.0.1",
    port: fxForce.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
    agent: false,
  });
  forceReq.end("{}");
  const [forceRes] = await once(forceReq, "response");
  await once(forceRes, "data");
  forceRes.on("error", () => {});
  forceRes.resume();

  const slowShutdown = fxForce.gateway.shutdown();
  await fxForce.gateway.forceClose();
  await slowShutdown;
  await googleClosedOnForce.promise;
});

test("agy-gateway-main CLI starts with --port, --control-port, --probe-port, --lifecycle-url, --identity-token-file and exits on SIGTERM", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-main-test-"));
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "sa-token\n", { mode: 0o600 });
  const mainPort = await unusedFixedPort();
  const controlPort = await unusedFixedPort();
  const probePort = await unusedFixedPort();
  const lifecyclePort = await unusedFixedPort();
  const entry = fileURLToPath(
    new URL("../src/agy-gateway-main.ts", import.meta.url),
  );

  const child = spawn(
    process.execPath,
    [
      entry,
      "--host",
      "127.0.0.1",
      "--port",
      String(mainPort),
      "--control-port",
      String(controlPort),
      "--probe-port",
      String(probePort),
      "--lifecycle-url",
      `http://127.0.0.1:${lifecyclePort}`,
      "--identity-token-file",
      tokenFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (c) => {
    stderr += c.toString("utf8");
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  });

  // Wait for /ready 200
  const deadline = Date.now() + 5_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await sendRequest(probePort, {
        method: "GET",
        path: "/ready",
      });
      if (res.status === 200) {
        ready = true;
        break;
      }
    } catch {
      // Starting up.
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(ready, `gateway did not become ready: ${stderr}`);

  // Disallowed path gets 403 on main port, /v1/recheck gets 404 on main port and 200 on control port
  const refused = await sendRequest(mainPort, {
    method: "GET",
    path: "/google/evil.example/v1internal:generateContent",
  });
  assert.equal(refused.status, 403);
  assert.equal(
    (await sendRequest(mainPort, { method: "POST", path: "/v1/recheck" }))
      .status,
    404,
  );
  assert.equal(
    (await sendRequest(controlPort, { method: "POST", path: "/v1/recheck" }))
      .status,
    200,
  );

  // SIGTERM shuts it down cleanly
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, stderr);
});

function startRawTcpGoogle(t, responder) {
  const connections = [];
  const server = createNetServer((socket) => {
    const conn = {
      socket,
      chunks: [],
      closed: deferred(),
      get raw() {
        return Buffer.concat(this.chunks).toString("utf8");
      },
    };
    connections.push(conn);
    socket.on("data", (chunk) => {
      conn.chunks.push(chunk);
      responder?.(conn, chunk);
    });
    socket.on("close", () => conn.closed.resolve());
    socket.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      t.after(async () => {
        for (const c of connections) c.socket.destroy();
        await new Promise((r) => server.close(r));
      });
      resolve({ port: server.address().port, connections });
    });
  });
}

test("review #1: refuses GET with body, CL+TE, Upgrade, Expect, wrong CL smuggling, and never reuses Google connections", async (t) => {
  const jwt = makeJwt({ sub: "ws-1" });
  const rawGoogle = await startRawTcpGoogle(t, (conn) => {
    const text = conn.raw;
    if (text.includes("\r\n\r\n")) {
      const lower = text.toLowerCase();
      if (lower.startsWith("get ")) {
        conn.socket.end(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
        );
      } else if (
        lower.includes("content-length: 2\r\n") &&
        text.endsWith("{}")
      ) {
        conn.socket.end(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
        );
      } else if (
        lower.includes("transfer-encoding: chunked\r\n") &&
        text.endsWith("\r\n0\r\n\r\n")
      ) {
        conn.socket.end(
          "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}",
        );
      }
    }
  });

  const fx = await setupFixture(t, {
    googleUpstream: {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: rawGoogle.port,
    },
    lifecycleHandler: async (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-1",
          accessToken: "test-google-real-token",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  // 1. Reviewer's exact attack: GET userinfo with chunked smuggled DELETE body
  const smuggled =
    "DELETE /storage/v1/b/nicks-bucket HTTP/1.1\r\nHost: storage.googleapis.com\r\n\r\n";
  const attackRes = await sendRawHttp(
    fx.port,
    `GET /google/www.googleapis.com/oauth2/v2/userinfo HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `\r\n` +
      `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`,
  );
  assert.match(attackRes, /^HTTP\/1\.1 400 /);
  assert.equal(
    rawGoogle.connections.length,
    0,
    "GET with chunked body must never reach Google",
  );

  // 2. GET with non-zero Content-Length
  const getClRes = await sendRawHttp(
    fx.port,
    `GET /google/www.googleapis.com/oauth2/v2/userinfo HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Content-Length: 5\r\n` +
      `\r\n` +
      `hello`,
  );
  assert.match(getClRes, /^HTTP\/1\.1 400 /);
  assert.equal(rawGoogle.connections.length, 0);

  // 3. POST with BOTH Content-Length and Transfer-Encoding
  const clTeRes = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Content-Length: 2\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `\r\n` +
      `2\r\n{}\r\n0\r\n\r\n`,
  );
  assert.match(clTeRes, /^HTTP\/1\.1 400 /);
  assert.equal(rawGoogle.connections.length, 0);

  // 4. Upgrade header (both with Connection: upgrade and standalone Upgrade)
  const upgradeRes1 = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Connection: upgrade\r\n` +
      `Upgrade: websocket\r\n` +
      `\r\n`,
  );
  assert.match(upgradeRes1, /^HTTP\/1\.1 400 /);
  const upgradeRes2 = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Upgrade: h2c\r\n` +
      `Content-Length: 2\r\n` +
      `\r\n{}`,
  );
  assert.match(upgradeRes2, /^HTTP\/1\.1 400 /);
  assert.equal(rawGoogle.connections.length, 0);

  // 5. Expect header (100-continue must NOT answer 100 Continue or reach Google)
  const expectRes = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Expect: 100-continue\r\n` +
      `Content-Length: 2\r\n` +
      `\r\n{}`,
  );
  assert.doesNotMatch(expectRes, /100 Continue/);
  assert.match(expectRes, /^HTTP\/1\.1 400 /);
  assert.equal(rawGoogle.connections.length, 0);

  // 6. POST with wrong Content-Length (too short, trailing smuggled DELETE)
  const shortClRes = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Content-Length: 2\r\n` +
      `\r\n` +
      `{}DELETE /storage/v1/b/nicks-bucket HTTP/1.1\r\nHost: storage.googleapis.com\r\nConnection: close\r\n\r\n`,
  );
  assert.match(shortClRes, /^HTTP\/1\.1 200 /);
  assert.equal(rawGoogle.connections.length, 1);
  assert.ok(!rawGoogle.connections[0].raw.includes("DELETE"));
  assert.match(rawGoogle.connections[0].raw, /content-length: 2\r\n/i);
  assert.match(rawGoogle.connections[0].raw, /connection: close\r\n/i);
  assert.ok(rawGoogle.connections[0].raw.endsWith("\r\n\r\n{}"));

  // 7. Two valid GETs each get their own connection (never reused) and send exact headers with no body
  const g1 = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${jwt}` },
  });
  const g2 = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${jwt}`, "content-length": "0" },
  });
  assert.equal(g1.status, 200);
  assert.equal(g2.status, 200);
  assert.equal(
    rawGoogle.connections.length,
    3,
    "each call to Google must use a brand-new connection",
  );
  for (const conn of rawGoogle.connections.slice(1)) {
    assert.ok(conn.raw.endsWith("\r\n\r\n"), `GET sent body bytes: ${conn.raw}`);
    assert.match(conn.raw, /connection: close\r\n/i);
  }

  // 8. Chunked POST explicitly sets Transfer-Encoding: chunked upstream
  const chunkedPost = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `Connection: close\r\n` +
      `\r\n` +
      `2\r\n{}\r\n0\r\n\r\n`,
  );
  assert.match(chunkedPost, /^HTTP\/1\.1 200 /);
  assert.equal(rawGoogle.connections.length, 4);
  assert.match(rawGoogle.connections[3].raw, /transfer-encoding: chunked\r\n/i);
  assert.match(rawGoogle.connections[3].raw, /connection: close\r\n/i);

  // 9. Duplicate Content-Length and non-chunked Transfer-Encoding refused with 400
  const dupCl = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Content-Length: 2\r\n` +
      `Content-Length: 2\r\n` +
      `\r\n{}`,
  );
  assert.match(dupCl, /^HTTP\/1\.1 400 /);
  const badTe = await sendRawHttp(
    fx.port,
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Transfer-Encoding: gzip, chunked\r\n` +
      `\r\n0\r\n\r\n`,
  );
  assert.match(badTe, /^HTTP\/1\.1 400 /);
  assert.equal(rawGoogle.connections.length, 4);

  // 10. POST with too-long Content-Length where caller disconnects early destroys Google's connection
  const truncatedSocket = netConnect({ host: "127.0.0.1", port: fx.port });
  await once(truncatedSocket, "connect");
  truncatedSocket.write(
    `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent HTTP/1.1\r\n` +
      `Host: gateway\r\n` +
      `Authorization: Bearer ${jwt}\r\n` +
      `Content-Length: 50\r\n` +
      `\r\n` +
      `short`,
  );
  while (rawGoogle.connections.length < 5)
    await new Promise((r) => setImmediate(r));
  truncatedSocket.destroy();
  await Promise.race([
    rawGoogle.connections[4].closed.promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("truncated POST upstream stayed open")), 3_000),
    ),
  ]);
  assert.match(rawGoogle.connections[4].raw, /content-length: 50\r\n/i);
  assert.match(rawGoogle.connections[4].raw, /connection: close\r\n/i);
});

test("review #2: /v1/recheck moves to --control-port, main port returns 404, and main-port /v1/recheck floods cannot affect honest admissions", async (t) => {
  const fx = await setupFixture(t, {
    lifecycleHandler: async (_req, res) => {
      await new Promise((r) => setTimeout(r, 15));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-1",
          accessToken: "test-google-token-recheck",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  // Main port must answer 404 for /v1/recheck
  const onMain = await sendRequest(fx.port, {
    method: "POST",
    path: "/v1/recheck",
  });
  assert.equal(onMain.status, 404);

  // Control port serves POST /v1/recheck (and 404 for unknown paths)
  assert.equal(
    (await sendRequest(fx.controlPort, { method: "GET", path: "/v1/recheck" }))
      .status,
    404,
  );
  assert.equal(
    (await sendRequest(fx.controlPort, { method: "POST", path: "/v1/recheck" }))
      .status,
    200,
  );

  // Hammering /v1/recheck on main port (what workspaces reach) does not disturb honest admissions
  let stopHammer = false;
  const hammer = (async () => {
    while (!stopHammer) {
      const r = await sendRequest(fx.port, {
        method: "POST",
        path: "/v1/recheck",
      });
      assert.equal(r.status, 404);
    }
  })();

  try {
    for (let i = 0; i < 5; i++) {
      const res = await sendRequest(fx.port, {
        method: "GET",
        path: "/google/www.googleapis.com/oauth2/v2/userinfo",
        headers: { authorization: `Bearer ${makeJwt({ sub: `ws-${i}` })}` },
      });
      assert.equal(res.status, 200, `honest call ${i} failed during main-port recheck flood`);
    }
  } finally {
    stopHammer = true;
    await hammer;
  }
});

test("review #3: non-JWT tokens refused without asking lifecycle, and per-IP admission waiting limited to 4 (429) without blocking another IP", async (t) => {
  const fx = await setupFixture(t);
  const gate = deferred();
  let lifecycleAdmits = 0;

  fx.setLifecycleHandler(async (_req, res, body) => {
    lifecycleAdmits += 1;
    if (body.token === makeJwt({ sub: "honest" })) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-honest",
          accessToken: "test-honest-tok",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
      return;
    }
    await gate.promise;
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "bad token" } }));
  });

  // Malformed tokens refused with 403 without reaching lifecycle
  for (const bad of [
    "not-a-jwt",
    "only.two",
    "one.two.three.four",
    "bad..empty",
    "bad.char+.sig",
    `${"a".repeat(8193)}.b.c`,
  ]) {
    const res = await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${bad}` },
    });
    assert.equal(res.status, 403, `bad token ${bad.slice(0, 20)}`);
  }
  assert.equal(lifecycleAdmits, 0, "malformed tokens must not reach lifecycle");

  // 4 distinct valid-shaped JWTs from 127.0.0.1 fill its 4-admission limit; 5th gets 429
  const waiting = Array.from({ length: 4 }, (_, i) =>
    sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${makeJwt({ fake: i })}` },
    }),
  );
  while (lifecycleAdmits < 4) await new Promise((r) => setImmediate(r));

  const fifth = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${makeJwt({ fake: 5 })}` },
  });
  assert.equal(fifth.status, 429);

  // Honest caller from another source IP (127.0.0.2) is NOT blocked
  const honest = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        localAddress: "127.0.0.2",
        port: fx.port,
        method: "GET",
        path: "/google/www.googleapis.com/oauth2/v2/userinfo",
        headers: { authorization: `Bearer ${makeJwt({ sub: "honest" })}` },
        agent: false,
      },
      async (res) => {
        const body = await readBody(res);
        resolve({ status: res.statusCode, body: body.toString("utf8") });
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(honest.status, 200);

  gate.resolve();
  await Promise.all(waiting);
});

test("review #4: 401-retry body buffering capped per workspace and globally; calls over budget stream through without 401 retry", async (t) => {
  const jwt1 = makeJwt({ sub: "ws-buf-1" });
  const jwt2 = makeJwt({ sub: "ws-buf-2" });
  let tokSeq = 0;
  const fx = await setupFixture(t, {
    gatewayOptions: {
      maxBufferedBodyBytesPerWorkspace: 1024,
      maxBufferedBodyBytesTotal: 1536,
    },
    lifecycleHandler: async (_req, res, body) => {
      tokSeq += 1;
      const ws = body.token === jwt1 ? "ws-buf-1" : "ws-buf-2";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: ws,
          accessToken: `test-tok-${ws}-${tokSeq}`,
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  const holdCall1 = deferred();
  let call2Attempts = 0;
  let call3Attempts = 0;
  const call1GotChunk = deferred();
  fx.setGoogleHandler(async (req, res) => {
    const tag = req.headers["x-goog-request-params"];
    if (tag === "call=1") {
      req.once("data", () => call1GotChunk.resolve());
      await holdCall1.promise;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    if (tag === "call=2") call2Attempts += 1;
    if (tag === "call=3") call3Attempts += 1;
    await readBody(req);
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "expired" }));
  });

  // Call 1 (ws-buf-1) holds 900 bytes buffered (leaving 124 B in ws-buf-1 and 636 B globally)
  const req1 = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${jwt1}`,
      "x-goog-request-params": "call=1",
      "transfer-encoding": "chunked",
    },
    agent: false,
  });
  req1.write("a".repeat(900));
  await call1GotChunk.promise;

  // Call 2 (same workspace ws-buf-1, 500 B > remaining 124 B per-workspace cap): not buffered, 401 not repeated
  const res2 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${jwt1}`,
      "x-goog-request-params": "call=2",
    },
    body: "b".repeat(500),
  });
  assert.equal(res2.status, 401);
  assert.equal(call2Attempts, 1, "over per-workspace cap must not repeat on 401");

  // Call 3 (other workspace ws-buf-2, 800 B fits per-workspace 1024 B cap, but 900+800 > 1536 B global cap): not buffered, 401 not repeated
  const res3 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${jwt2}`,
      "x-goog-request-params": "call=3",
    },
    body: "c".repeat(800),
  });
  assert.equal(res3.status, 401);
  assert.equal(call3Attempts, 1, "over global cap must not repeat on 401");

  holdCall1.resolve();
  req1.end();
  const [res1] = await once(req1, "response");
  assert.equal(res1.statusCode, 200);
  await readBody(res1);
});

test("review #5: early Google refusals close upstream connections, and stalled uploads are ended", async (t) => {
  const jwt = makeJwt({ sub: "ws-conn" });
  const fx = await setupFixture(t, {
    gatewayOptions: { uploadStallTimeoutMs: 120 },
    lifecycleHandler: async (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-conn",
          accessToken: "test-tok-conn",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  // 1. 20 calls refused early by Google while caller is still uploading: every Google socket closes promptly
  const closedSockets = [];
  fx.setGoogleHandler(async (req, res) => {
    const done = deferred();
    closedSockets.push(done.promise);
    req.socket.once("close", () => done.resolve());
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "early refusal" }));
  });

  for (let i = 0; i < 20; i++) {
    const req = httpRequest({
      host: "127.0.0.1",
      port: fx.port,
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
      headers: {
        authorization: `Bearer ${jwt}`,
        "transfer-encoding": "chunked",
      },
      agent: false,
    });
    const answered = once(req, "response");
    req.write("partial-body");
    const [res] = await answered;
    assert.equal(res.statusCode, 400);
    await readBody(res);
    req.on("error", () => {}).destroy();
  }
  await Promise.race([
    Promise.all(closedSockets),
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("upstream connections stayed open")), 3_000),
    ),
  ]);

  // 2. Stalled upload ends after uploadStallTimeoutMs
  const stallUpstreamClosed = deferred();
  fx.setGoogleHandler(async (req, _res) => {
    req.once("close", () => stallUpstreamClosed.resolve());
    req.socket.once("close", () => stallUpstreamClosed.resolve());
  });
  const stalledReq = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: {
      authorization: `Bearer ${jwt}`,
      "transfer-encoding": "chunked",
    },
    agent: false,
  });
  const stalledAnswered = once(stalledReq, "response");
  stalledReq.write("start-then-stall");
  const [stalledRes] = await stalledAnswered;
  assert.equal(stalledRes.statusCode, 408);
  await readBody(stalledRes);
  stalledReq.on("error", () => {}).destroy();
  await stallUpstreamClosed.promise;

  // 3. First 401 closes Google's connection before the retry opens a new one
  let admitRound = 0;
  fx.setLifecycleHandler(async (_req, res) => {
    admitRound += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        workspace: "ws-conn",
        accessToken: `test-tok-rotate-${admitRound}`,
        expires: Date.now() + 10 * 60 * 1000,
      }),
    );
  });
  const first401Closed = deferred();
  let attemptCount = 0;
  fx.setGoogleHandler(async (req, res) => {
    await readBody(req);
    attemptCount += 1;
    if (attemptCount === 1) {
      req.socket.once("close", () => first401Closed.resolve());
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "expired" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const retryJwt = makeJwt({ sub: "ws-conn-401-close" });
  const retried = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${retryJwt}` },
    body: "{}",
  });
  assert.equal(retried.status, 200);
  assert.equal(attemptCount, 2);
  await Promise.race([
    first401Closed.promise,
    new Promise((_, rej) =>
      setTimeout(() => rej(new Error("first 401 connection stayed open")), 3_000),
    ),
  ]);
});

test("review #6: /v1/recheck answers 503 when lifecycle is unreachable and ends unrechecked open calls after grace period", async (t) => {
  const jwt = makeJwt({ sub: "ws-grace" });
  let lifecycleUp = true;
  const fx = await setupFixture(t, {
    gatewayOptions: { recheckGraceMs: 150 },
    lifecycleHandler: async (_req, res) => {
      if (!lifecycleUp) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-grace",
          accessToken: "test-tok-grace",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  const googleEnded = deferred();
  fx.setGoogleHandler(async (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: open\n\n");
    req.on("close", () => googleEnded.resolve());
    res.on("close", () => googleEnded.resolve());
  });

  const req = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${jwt}` },
    agent: false,
  });
  req.end("{}");
  const [res] = await once(req, "response");
  await once(res, "data");

  const callerEnded = deferred();
  res.on("close", () => callerEnded.resolve());
  res.on("error", () => callerEnded.resolve());
  res.resume();

  // Lifecycle goes down; /v1/recheck must return 503
  lifecycleUp = false;
  const recheckRes = await sendRequest(fx.controlPort, {
    method: "POST",
    path: "/v1/recheck",
  });
  assert.equal(recheckRes.status, 503);

  // Open call ends automatically after recheckGraceMs
  await Promise.race([
    Promise.all([googleEnded.promise, callerEnded.promise]),
    new Promise((_, rej) =>
      setTimeout(
        () => rej(new Error("unrechecked open call did not end after grace")),
        3_000,
      ),
    ),
  ]);
});

test("review #7: 401 re-admit sends refusedSha256, never logs it, and does not repeat if lifecycle returns the same token", async (t) => {
  const jwt = makeJwt({ sub: "ws-401-hash" });
  const staleToken = "test-google-stale-token-xyz";
  const expectedHash = sha256(staleToken);
  const fx = await setupFixture(t, {
    lifecycleHandler: async (_req, res) => {
      // Always returns the exact same token
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-401-hash",
          accessToken: staleToken,
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  let googleAttempts = 0;
  fx.setGoogleHandler(async (req, res) => {
    await readBody(req);
    googleAttempts += 1;
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized", echo: req.headers.authorization }));
  });

  const res = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: `Bearer ${jwt}` },
    body: "{}",
  });

  assert.equal(res.status, 401);
  assert.equal(
    googleAttempts,
    1,
    "must not repeat call when lifecycle returns the same token",
  );
  assert.equal(fx.lifecycleCalls.length, 2);
  assert.equal(fx.lifecycleCalls[0].body.refusedSha256, undefined);
  assert.equal(fx.lifecycleCalls[1].body.refusedSha256, expectedHash);
  assert.ok(!res.text.includes(staleToken));
  assert.ok(!res.text.includes(expectedHash));
  assert.ok(
    !fx.logs.join("\n").includes(expectedHash),
    "refusedSha256 must never appear in logs",
  );
});

test("review2 #1: 10 concurrent cold-cache calls from one workspace share one lifecycle request and all get 200", async (t) => {
  const jwt = makeJwt({ sub: "ws-burst-10" });
  const gate = deferred();
  let lifecycleCalls = 0;
  const fx = await setupFixture(t, {
    lifecycleHandler: async (_req, res) => {
      lifecycleCalls += 1;
      await gate.promise;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-burst-10",
          accessToken: "test-tok-burst-10",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  const calls = Array.from({ length: 10 }, () =>
    sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${jwt}` },
    }),
  );
  while (lifecycleCalls === 0) await new Promise((r) => setImmediate(r));
  // Let all 10 requests arrive at the gateway before releasing the lifecycle reply
  await new Promise((r) => setTimeout(r, 20));
  gate.resolve();

  const results = await Promise.all(calls);
  assert.deepEqual(
    results.map((r) => r.status),
    Array(10).fill(200),
  );
  assert.equal(lifecycleCalls, 1);
});

test("review2 #2: sign-out always wins over in-flight admissions even after two rechecks, and endless rechecks answer 503 after 3 re-asks", async (t) => {
  // Part A: 2 rechecks land during one admission, with sign-out before the 2nd recheck.
  // The old yes must never count: call gets 403 and nothing reaches Google.
  const jwt = makeJwt({ sub: "ws-signout-race" });
  const admit1Entered = deferred();
  const admit1Release = deferred();
  const admit2Entered = deferred();
  const admit2Release = deferred();
  let admitAttempt = 0;

  const fx = await setupFixture(t, {
    lifecycleHandler: async (_req, res) => {
      admitAttempt += 1;
      const attempt = admitAttempt;
      if (attempt === 1) {
        admit1Entered.resolve();
        await admit1Release.promise;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace: "ws-signout-race",
            accessToken: "test-tok-before-signout",
            expires: Date.now() + 10 * 60 * 1000,
          }),
        );
        return;
      }
      if (attempt === 2) {
        admit2Entered.resolve();
        await admit2Release.promise;
        // Stale yes sent before the 2nd recheck (sign-out) completed
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace: "ws-signout-race",
            accessToken: "test-tok-stale-round2",
            expires: Date.now() + 10 * 60 * 1000,
          }),
        );
        return;
      }
      // After sign-out: lifecycle answers 403
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "signed out" } }));
    },
  });

  const callPromise = sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${jwt}` },
  });

  // Round 0 in flight -> 1st recheck lands -> round 0 returns yes -> gateway must re-ask (round 1)
  await admit1Entered.promise;
  assert.equal(
    (await sendRequest(fx.controlPort, { method: "POST", path: "/v1/recheck" }))
      .status,
    200,
  );
  admit1Release.resolve();

  // Round 1 in flight -> 2nd recheck (sign-out!) lands -> round 1 returns stale yes -> must re-ask (round 2) and get 403!
  await admit2Entered.promise;
  assert.equal(
    (await sendRequest(fx.controlPort, { method: "POST", path: "/v1/recheck" }))
      .status,
    200,
  );
  admit2Release.resolve();

  const res = await callPromise;
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.text).error.code, "AGY_NOT_ADMITTED");
  assert.equal(fx.googleCalls.length, 0, "signed-out call must never reach Google");

  // Part B: recheck lands during every single attempt -> asks again up to 3 times (4 total), then answers 503
  const jwt2 = makeJwt({ sub: "ws-endless-rechecks" });
  let endlessAttempts = 0;
  const fx2 = await setupFixture(t);
  fx2.setLifecycleHandler(async (_req, res) => {
    endlessAttempts += 1;
    // Trigger a recheck while this admission is in flight
    await sendRequest(fx2.controlPort, { method: "POST", path: "/v1/recheck" });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        workspace: "ws-endless-rechecks",
        accessToken: `test-tok-endless-${endlessAttempts}`,
        expires: Date.now() + 10 * 60 * 1000,
      }),
    );
  });

  const endlessRes = await sendRequest(fx2.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${jwt2}` },
  });
  assert.equal(endlessRes.status, 503);
  assert.equal(endlessAttempts, 4, "1 initial question + 3 re-asks = 4 attempts");
  assert.equal(fx2.googleCalls.length, 0);
});

test("review3: a client that resets its connection right after a request cannot stop the gateway", async (t) => {
  const fx = await setupFixture(t);
  const host = "Host: daily-cloudcode-pa.googleapis.com\r\n";
  const requests = [
    `CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\n${host}\r\n`,
    `GET /health HTTP/1.1\r\n${host}Connection: upgrade\r\nUpgrade: websocket\r\n\r\n`,
    `GET /health HTTP/1.1\r\n${host}Expect: 100-continue\r\n\r\n`,
    `GET /google/www.googleapis.com/oauth2/v2/userinfo HTTP/1.1\r\n${host}\r\n`,
    "not http\r\n\r\n",
  ];
  const reset = (port, raw) =>
    new Promise((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port });
      socket.on("error", () => {});
      socket.once("close", resolve);
      socket.once("connect", () =>
        socket.write(raw, () => socket.resetAndDestroy()),
      );
    });
  for (const port of [fx.port, fx.controlPort, fx.probePort])
    for (const raw of requests)
      await Promise.all(Array.from({ length: 80 }, () => reset(port, raw)));

  assert.equal(
    (await sendRequest(fx.probePort, { method: "GET", path: "/health" })).status,
    200,
  );
  const call = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${POD_TOKEN_1}` },
  });
  assert.equal(call.status, 200);
});

test("review3: the gateway closes a refused CONNECT and Upgrade although the client keeps its side open", async (t) => {
  const fx = await setupFixture(t);
  for (const raw of [
    "CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: x\r\n\r\n",
    "GET / HTTP/1.1\r\nHost: x\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n",
  ]) {
    const accepted = once(fx.gateway.server, "connection");
    const socket = netConnect({
      host: "127.0.0.1",
      port: fx.port,
      allowHalfOpen: true,
    });
    t.after(() => socket.destroy());
    socket.on("error", () => {});
    socket.resume();
    socket.write(raw);
    const [gatewaySide] = await accepted;
    if (!gatewaySide.destroyed)
      await once(gatewaySide, "close", { signal: AbortSignal.timeout(5_000) });
  }
});

test("periodic recheck: an open stream is asked about every 2 minutes without /v1/recheck and ends if lifecycle says no", async (t) => {
  const jwt = makeJwt({ sub: "ws-periodic" });
  let allow = true;
  let admitCount = 0;
  const secondAsk = deferred();
  const fx = await setupFixture(t, {
    gatewayOptions: { openCallRecheckIntervalMs: 80 },
    lifecycleHandler: async (_req, res) => {
      admitCount += 1;
      if (admitCount === 2) secondAsk.resolve();
      if (!allow) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "AGY_NOT_ADMITTED",
              message: "workspace is not admitted to the agy gateway",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workspace: "ws-periodic",
          accessToken: "test-tok-periodic",
          expires: Date.now() + 10 * 60 * 1000,
        }),
      );
    },
  });

  const googleEnded = deferred();
  let googleResRef = null;
  fx.setGoogleHandler(async (req, res) => {
    googleResRef = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: open\n\n");
    req.on("close", () => googleEnded.resolve());
    res.on("close", () => googleEnded.resolve());
  });

  const req = httpRequest({
    host: "127.0.0.1",
    port: fx.port,
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    headers: { authorization: `Bearer ${jwt}` },
    agent: false,
  });
  req.end("{}");
  const [res] = await once(req, "response");
  assert.equal(res.statusCode, 200);
  await once(res, "data");

  const callerEnded = deferred();
  res.on("close", () => callerEnded.resolve());
  res.on("error", () => callerEnded.resolve());
  res.resume();

  // First periodic question still says yes: stream must stay open.
  await Promise.race([
    secondAsk.promise,
    new Promise((_, rej) =>
      setTimeout(
        () => rej(new Error("periodic recheck did not ask lifecycle")),
        2_000,
      ),
    ),
  ]);
  assert.equal(googleResRef.destroyed, false);
  assert.equal(res.destroyed, false);

  // Lifecycle now says no, with NO /v1/recheck call: next periodic question ends the stream.
  allow = false;
  await Promise.race([
    Promise.all([googleEnded.promise, callerEnded.promise]),
    new Promise((_, rej) =>
      setTimeout(
        () => rej(new Error("open stream did not end at periodic recheck")),
        2_000,
      ),
    ),
  ]);
  assert.ok(admitCount >= 3, `expected >= 3 admit calls, got ${admitCount}`);

  // Cache was evicted on periodic denial: next call gets 403 right away.
  const followUp = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: `Bearer ${jwt}` },
  });
  assert.equal(followUp.status, 403);
});

for (const rejection of [
  {
    label: "plain 401",
    status: 401,
    body: {
      error: {
        code: "UNAUTHORIZED",
        message: "valid lifecycle bearer token required",
      },
    },
  },
  {
    label: "403 AGY_GATEWAY_FORBIDDEN",
    status: 403,
    body: {
      error: {
        code: "AGY_GATEWAY_FORBIDDEN",
        message: "caller is not the agy gateway",
      },
    },
  },
  {
    label: "503 AGY_TOKEN_UNAVAILABLE",
    status: 503,
    body: {
      error: {
        code: "AGY_TOKEN_UNAVAILABLE",
        message: "provider authentication failed with HTTP 400",
      },
    },
  },
]) {
  test(`gateway identity refusal (${rejection.label}) is treated as unavailable (503) and gives open calls grace`, async (t) => {
    const jwt = makeJwt({ sub: `ws-gw-refused-${rejection.status}` });
    let refuseGateway = true;
    const fx = await setupFixture(t, {
      gatewayOptions: { recheckGraceMs: 250 },
      lifecycleHandler: async (_req, res) => {
        if (refuseGateway) {
          res.writeHead(rejection.status, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify(rejection.body));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            workspace: `ws-gw-refused-${rejection.status}`,
            accessToken: "test-tok-gw-refused",
            expires: Date.now() + 10 * 60 * 1000,
          }),
        );
      },
    });

    // 1. A new call gets 503 AGY_LIFECYCLE_UNAVAILABLE, not 403 AGY_NOT_ADMITTED.
    const refusedNew = await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: `Bearer ${jwt}` },
    });
    assert.equal(refusedNew.status, 503);
    assert.equal(
      JSON.parse(refusedNew.text).error.code,
      "AGY_LIFECYCLE_UNAVAILABLE",
    );

    // 2. Open a stream once the gateway's identity works again.
    refuseGateway = false;
    let googleResRef = null;
    const googleEnded = deferred();
    fx.setGoogleHandler(async (req, res) => {
      googleResRef = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      req.on("close", () => googleEnded.resolve());
      res.on("close", () => googleEnded.resolve());
    });

    const req = httpRequest({
      host: "127.0.0.1",
      port: fx.port,
      method: "POST",
      path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
      headers: { authorization: `Bearer ${jwt}` },
      agent: false,
    });
    req.end("{}");
    const [res] = await once(req, "response");
    assert.equal(res.statusCode, 200);
    await once(res, "data");

    const callerEnded = deferred();
    res.on("close", () => callerEnded.resolve());
    res.on("error", () => callerEnded.resolve());

    // 3. Gateway identity starts being refused again: /v1/recheck answers 503
    // and the open stream stays alive during the grace period.
    refuseGateway = true;
    const recheckRes = await sendRequest(fx.controlPort, {
      method: "POST",
      path: "/v1/recheck",
    });
    assert.equal(recheckRes.status, 503);
    assert.equal(res.destroyed, false, "open stream must not end immediately");
    assert.equal(
      googleResRef.destroyed,
      false,
      "upstream must not end immediately",
    );

    // Stream still delivers bytes while within grace.
    const nextChunk = once(res, "data");
    googleResRef.write("data: still-open\n\n");
    const [chunk] = await nextChunk;
    assert.match(chunk.toString("utf8"), /still-open/);
    res.resume();

    // 4. If the refusal persists past recheckGraceMs, the open stream ends.
    await Promise.race([
      Promise.all([googleEnded.promise, callerEnded.promise]),
      new Promise((_, rej) =>
        setTimeout(
          () => rej(new Error("open stream did not end after grace period")),
          3_000,
        ),
      ),
    ]);
  });
}
