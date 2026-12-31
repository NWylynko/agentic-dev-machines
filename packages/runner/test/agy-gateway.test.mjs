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
  MAX_OPEN_CALLS_PER_WORKSPACE,
  MAX_REQUEST_BODY_BYTES,
} from "../src/agy-gateway.ts";
import { unusedFixedPort } from "./fixed-port.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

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
      if (body.token === "pod-token-1") {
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
      if (body.token === "pod-token-2") {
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
  gateway.probeServer.listen(0, "127.0.0.1");
  await Promise.all([
    once(gateway.server, "listening"),
    once(gateway.probeServer, "listening"),
  ]);
  const port = gateway.server.address().port;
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
});

test("allowlist permits every specified Google RPC and userinfo endpoint with allowed queries", async (t) => {
  const fx = await setupFixture(t);
  const auth = { authorization: "Bearer pod-token-1" };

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
  const auth = { authorization: "Bearer pod-token-1" };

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
    headers: { authorization: "Bearer pod-token-1" },
  });
  const p2 = sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: "Bearer pod-token-1" },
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
  assert.deepEqual(fx.lifecycleCalls[0].body, { token: "pod-token-1" });

  // 2. Cached for 2 minutes
  now += 119_000;
  const cached = await sendRequest(fx.port, {
    method: "GET",
    path: "/google/www.googleapis.com/oauth2/v2/userinfo",
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
        headers: { authorization: "Bearer pod-token-1" },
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
        headers: { authorization: "Bearer pod-token-1" },
      })
    ).status,
    200,
  );
  assert.equal(admitCount, 3);

  // 3. 401 and 403 from lifecycle -> 403 AGY_NOT_ADMITTED with lifecycle message, never cached
  for (const status of [401, 403]) {
    let calls = 0;
    fx.setLifecycleHandler(async (_req, res) => {
      calls += 1;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "DENIED", message: `lifecycle said no (${status})` },
        }),
      );
    });
    const denied1 = await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: "Bearer pod-denied" },
    });
    assert.equal(denied1.status, 403);
    assert.deepEqual(JSON.parse(denied1.text), {
      error: {
        code: "AGY_NOT_ADMITTED",
        message: `lifecycle said no (${status})`,
      },
    });
    // Second call asks lifecycle again (no is not remembered)
    await sendRequest(fx.port, {
      method: "GET",
      path: "/google/www.googleapis.com/oauth2/v2/userinfo",
      headers: { authorization: "Bearer pod-denied" },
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
    headers: { authorization: "Bearer pod-token-1" },
  });
  assert.equal(unreach.status, 503);
  assert.equal(deadFx.googleCalls.length, 0);
});

test("headers filtering, no redirects (3xx -> 502), response header stripping, and token secrecy including echoed error bodies", async (t) => {
  const podToken = "pod-identity-value-one";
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
    headers: { authorization: "Bearer pod-token-1" },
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
      authorization: "Bearer pod-token-1",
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    sendRequest(fx.port, { method: "POST", path: "/v1/recheck" }),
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

  const revokeRecheck = await sendRequest(fx.port, {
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
    headers: { authorization: "Bearer pod-token-1" },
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
      headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
    body: "{}",
  });
  assert.equal(blocked.status, 429);

  // ws-2 is NOT blocked by ws-1
  const ws2 = await sendRequest(fx.port, {
    method: "POST",
    path: "/google/daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    headers: { authorization: "Bearer pod-token-2" },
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
      authorization: "Bearer pod-token-1",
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
      authorization: "Bearer pod-token-1",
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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
    headers: { authorization: "Bearer pod-token-1" },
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

test("agy-gateway-main CLI starts with --port, --probe-port, --lifecycle-url, --identity-token-file and exits on SIGTERM", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-main-test-"));
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "sa-token\n", { mode: 0o600 });
  const mainPort = await unusedFixedPort();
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

  // Disallowed path gets 403 on main port
  const refused = await sendRequest(mainPort, {
    method: "GET",
    path: "/google/evil.example/v1internal:generateContent",
  });
  assert.equal(refused.status, 403);

  // SIGTERM shuts it down cleanly
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code] = await exited;
  assert.equal(code, 0, stderr);
});
