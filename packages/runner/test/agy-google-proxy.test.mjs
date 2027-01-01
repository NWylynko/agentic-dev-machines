// ADM-393 piece 5c: local Google proxy, ephemeral CA/leaf certs with name
// constraints, placeholder login, agy env, streaming/drops, and plain-word
// gateway errors in status & history.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect as tlsConnect, checkServerIdentity } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AgySession } from "../src/agy-agent.ts";
import {
  AGY_GATEWAY_UNREACHABLE_MESSAGE,
  AGY_NOT_ADMITTED_MESSAGE,
  AgyGoogleProxy,
  buildCaOpenSslConfig,
} from "../src/agy-google-proxy.ts";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const run = promisify(execFile);
const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);

async function filesUnder(directory) {
  const results = [];
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      const fullPath = join(entry.parentPath, entry.name);
      results.push({
        path: fullPath,
        name: entry.name,
        text: await readFile(fullPath, "latin1"),
      });
    }
  }
  return results;
}

/** Issue a raw HTTP CONNECT through the proxy and return { statusCode, socket, head }. */
function proxyConnect(proxyPort, authority) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: authority,
    });
    req.on("error", reject);
    req.on("connect", (res, socket, head) => {
      resolve({ statusCode: res.statusCode ?? 0, socket, head });
    });
    req.end();
  });
}

/** Perform an HTTPS request through the CONNECT proxy to an intercepted host. */
async function httpsViaProxy(
  proxy,
  { host, method = "POST", path, headers = {}, body },
) {
  const { statusCode, socket, head } = await proxyConnect(
    proxy.port,
    `${host}:443`,
  );
  assert.equal(
    statusCode,
    200,
    `CONNECT ${host}:443 failed with ${statusCode}`,
  );
  if (head.length) socket.unshift(head);
  const tlsSocket = tlsConnect({
    socket,
    servername: host,
    ca: proxy.caCertPem,
    rejectUnauthorized: true,
  });
  await new Promise((resolve, reject) => {
    tlsSocket.once("secureConnect", resolve);
    tlsSocket.once("error", reject);
  });
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        createConnection: () => tlsSocket,
        hostname: host,
        port: 443,
        method,
        path,
        headers: { host, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          tlsSocket.destroy();
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test("intercepted hosts forward raw path/query with rotating Pod token, strip sensitive/hop-by-hop headers, and refuse non-CONNECT and play.googleapis.com", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-proxy-"));
  const stateDir = join(dir, "runner-state");
  const tokenFile = join(dir, "pod-gateway-token");
  await writeFile(tokenFile, "pod-token-v1\n", { mode: 0o600 });

  const received = [];
  const gateway = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      method: req.method,
      rawUrl: req.url,
      headers: { ...req.headers },
      body: Buffer.concat(chunks).toString("utf8"),
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, n: received.length }));
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;

  const proxy = new AgyGoogleProxy({
    gatewayUrl,
    gatewayTokenFile: tokenFile,
    stateDirectory: stateDir,
  });
  await proxy.start();
  t.after(async () => {
    await proxy.stop();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  // Non-CONNECT HTTP methods are refused.
  for (const method of ["GET", "POST"]) {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/anything`, {
      method,
    });
    assert.equal(res.status, 405, `method ${method} must be refused`);
  }

  // play.googleapis.com (telemetry) is refused without connecting.
  const telemetry = await proxyConnect(proxy.port, "play.googleapis.com:443");
  assert.equal(telemetry.statusCode, 403);
  telemetry.socket.destroy();

  // Call 1: daily-cloudcode-pa.googleapis.com with raw path + query and headers to strip.
  const call1 = await httpsViaProxy(proxy, {
    host: "daily-cloudcode-pa.googleapis.com",
    method: "POST",
    path: "/v1internal:streamGenerateContent?alt=sse&extra=1",
    headers: {
      authorization: "Bearer adm-placeholder",
      cookie: "SID=should-not-forward",
      connection: "keep-alive, x-custom-hop",
      "x-custom-hop": "drop-me",
      "proxy-authorization": "Basic secret",
      "content-type": "application/json",
      "x-goog-api-client": "agy/1.6.6",
    },
    body: '{"hello":"world"}',
  });
  assert.equal(call1.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].method, "POST");
  assert.equal(
    received[0].rawUrl,
    "/google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse&extra=1",
  );
  assert.equal(received[0].headers.authorization, "Bearer pod-token-v1");
  assert.equal(received[0].headers.cookie, undefined);
  assert.equal(received[0].headers["x-custom-hop"], undefined);
  assert.equal(received[0].headers["proxy-authorization"], undefined);
  assert.equal(received[0].headers["x-goog-api-client"], "agy/1.6.6");
  assert.notEqual(
    received[0].headers.host,
    "daily-cloudcode-pa.googleapis.com",
  );
  assert.equal(received[0].body, '{"hello":"world"}');
  assert.ok(!JSON.stringify(received[0]).includes("adm-placeholder"));

  // Rotate the Pod's gateway token file and call www.googleapis.com with a raw non-normalized path
  // (the proxy must not judge or normalize paths: the gateway does).
  await writeFile(tokenFile, "pod-token-v2\n", { mode: 0o600 });
  const call2 = await httpsViaProxy(proxy, {
    host: "www.googleapis.com",
    method: "GET",
    path: "/oauth2/v2/../v2/userinfo?alt=json",
    headers: {
      authorization: "Bearer adm-placeholder",
    },
  });
  assert.equal(call2.status, 200);
  assert.equal(received.length, 2);
  assert.equal(received[1].method, "GET");
  assert.equal(
    received[1].rawUrl,
    "/google/www.googleapis.com/oauth2/v2/../v2/userinfo?alt=json",
  );
  assert.equal(received[1].headers.authorization, "Bearer pod-token-v2");
  assert.ok(!JSON.stringify(received[1]).includes("adm-placeholder"));
});

test("streaming passes bytes incrementally both ways and drops propagate on either side", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-stream-"));
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "stream-token\n", { mode: 0o600 });

  let gatewaySawClientDrop;
  const clientDropPromise = new Promise((resolve) => {
    gatewaySawClientDrop = resolve;
  });
  let releaseGatewayChunk;
  const gatewayChunkGate = new Promise((resolve) => {
    releaseGatewayChunk = resolve;
  });
  let gatewayGotFirstReqChunk;
  const firstReqChunkSeen = new Promise((resolve) => {
    gatewayGotFirstReqChunk = resolve;
  });

  const gateway = createHttpServer((req, res) => {
    if (req.url?.includes("/stream-both")) {
      req.once("data", (chunk) => {
        gatewayGotFirstReqChunk(chunk.toString("utf8"));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
        res.write("data: first\n\n");
        void gatewayChunkGate.then(() => {
          res.write("data: second\n\n");
          res.end();
        });
      });
      return;
    }
    if (req.url?.includes("/client-drops")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write("data: start\n\n");
      res.once("close", () => {
        if (!res.writableFinished) gatewaySawClientDrop(true);
      });
      return;
    }
    if (req.url?.includes("/gateway-drops")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      res.write("data: partial\n\n");
      // Drop abruptly without ending cleanly!
      setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));

  const proxy = new AgyGoogleProxy({
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}`,
    gatewayTokenFile: tokenFile,
    stateDirectory: join(dir, "state"),
  });
  await proxy.start();
  t.after(async () => {
    await proxy.stop();
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const openTls = async () => {
    const { statusCode, socket, head } = await proxyConnect(
      proxy.port,
      "daily-cloudcode-pa.googleapis.com:443",
    );
    assert.equal(statusCode, 200);
    if (head.length) socket.unshift(head);
    const tlsSocket = tlsConnect({
      socket,
      servername: "daily-cloudcode-pa.googleapis.com",
      ca: proxy.caCertPem,
      rejectUnauthorized: true,
    });
    await new Promise((resolve, reject) => {
      tlsSocket.once("secureConnect", resolve);
      tlsSocket.once("error", reject);
    });
    return tlsSocket;
  };

  // 1. Bidirectional incremental streaming (bytes arrive before either side finishes).
  {
    const tlsSocket = await openTls();
    const gotFirstResponseChunk = new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          createConnection: () => tlsSocket,
          hostname: "daily-cloudcode-pa.googleapis.com",
          port: 443,
          method: "POST",
          path: "/stream-both",
          headers: { host: "daily-cloudcode-pa.googleapis.com" },
        },
        (res) => {
          let received = "";
          res.on("data", (chunk) => {
            received += chunk.toString("utf8");
            if (received.includes("data: first\n\n")) {
              resolve({ req, res, getReceived: () => received });
            }
          });
          res.on("error", reject);
        },
      );
      req.on("error", reject);
      // Send first chunk WITHOUT ending req yet.
      req.write("chunk-1");
    });

    const firstReq = await firstReqChunkSeen;
    assert.equal(firstReq, "chunk-1");

    const { req, res, getReceived } = await gotFirstResponseChunk;
    assert.ok(getReceived().includes("data: first\n\n"));
    assert.ok(!getReceived().includes("data: second\n\n"));

    const finished = new Promise((resolve, reject) => {
      res.once("end", resolve);
      res.once("error", reject);
    });
    req.end("chunk-2");
    releaseGatewayChunk();
    await finished;
    assert.equal(getReceived(), "data: first\n\ndata: second\n\n");
    tlsSocket.destroy();
  }

  // 2. Client drops mid-stream -> gateway call ends too.
  {
    const tlsSocket = await openTls();
    await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          createConnection: () => tlsSocket,
          hostname: "daily-cloudcode-pa.googleapis.com",
          port: 443,
          method: "POST",
          path: "/client-drops",
          headers: { host: "daily-cloudcode-pa.googleapis.com" },
        },
        (res) => {
          res.once("data", () => {
            tlsSocket.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => {});
      req.end();
    });
    const dropped = await Promise.race([
      clientDropPromise,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("gateway did not see client drop")),
          3000,
        ),
      ),
    ]);
    assert.equal(dropped, true);
  }

  // 3. Gateway drops mid-stream -> client sees abrupt error/incomplete stream.
  {
    const tlsSocket = await openTls();
    const outcome = await new Promise((resolve) => {
      let endedCleanly = false;
      const req = httpRequest(
        {
          createConnection: () => tlsSocket,
          hostname: "daily-cloudcode-pa.googleapis.com",
          port: 443,
          method: "POST",
          path: "/gateway-drops",
          headers: { host: "daily-cloudcode-pa.googleapis.com" },
        },
        (res) => {
          res.on("data", () => {});
          res.once("end", () => {
            endedCleanly = true;
            resolve({ endedCleanly, complete: res.complete });
          });
          res.once("error", (err) => resolve({ endedCleanly, error: err }));
          res.once("close", () =>
            resolve({ endedCleanly, complete: res.complete }),
          );
        },
      );
      req.on("error", (err) => resolve({ endedCleanly, error: err }));
      req.end();
    });
    assert.ok(
      outcome.error ||
        outcome.complete === false ||
        outcome.endedCleanly === false,
      `client must see abrupt drop, got ${JSON.stringify(outcome)}`,
    );
    tlsSocket.destroy();
  }
});

test("tunnelled hosts see their own TLS certificate untouched, and refused connections return 502", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-tunnel-"));
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "tunnel-token\n", { mode: 0o600 });

  // Create a local HTTPS server with its own independent self-signed certificate.
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=local-tunnel-target",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    join(dir, "target.key"),
    "-out",
    join(dir, "target.crt"),
  ]);
  const targetKey = await readFile(join(dir, "target.key"), "utf8");
  const targetCert = await readFile(join(dir, "target.crt"), "utf8");
  const targetFingerprint = new X509Certificate(targetCert).fingerprint256;

  const targetServer = createHttpsServer(
    { key: targetKey, cert: targetCert },
    (req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`tunnelled:${req.url}`);
    },
  );
  await new Promise((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
  const targetPort = targetServer.address().port;

  // Bind an ephemeral server just to refuse connections? No — never release a port
  // and reuse it! Instead connect to a closed port? Better: verify 502 with an
  // unroutable/refused target or a server that closes? Wait: AGENTS.md says
  // "A test never binds port 0, lets go of it and uses the number."
  // Port 1 on 127.0.0.1 (non-root) is always ECONNREFUSED on Linux!
  const proxy = new AgyGoogleProxy({
    gatewayUrl: "http://127.0.0.1:1",
    gatewayTokenFile: tokenFile,
    stateDirectory: join(dir, "state"),
  });
  await proxy.start();
  t.after(async () => {
    await proxy.stop();
    targetServer.closeAllConnections();
    await new Promise((resolve) => targetServer.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  // Tunnel to local HTTPS server: client sees targetServer's cert, NOT ours.
  const { statusCode, socket, head } = await proxyConnect(
    proxy.port,
    `127.0.0.1:${targetPort}`,
  );
  assert.equal(statusCode, 200);
  if (head.length) socket.unshift(head);

  const tlsSocket = tlsConnect({
    socket,
    host: "127.0.0.1",
    ca: targetCert,
    rejectUnauthorized: true,
  });
  await new Promise((resolve, reject) => {
    tlsSocket.once("secureConnect", resolve);
    tlsSocket.once("error", reject);
  });
  const peerCert = tlsSocket.getPeerCertificate();
  assert.equal(peerCert.fingerprint256, targetFingerprint);
  assert.notEqual(
    peerCert.fingerprint256,
    new X509Certificate(proxy.leafCertPem).fingerprint256,
  );
  assert.equal(peerCert.subject.CN, "local-tunnel-target");

  const body = await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        createConnection: () => tlsSocket,
        hostname: "127.0.0.1",
        port: targetPort,
        method: "GET",
        path: "/hello-tunnel",
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(body, "tunnelled:/hello-tunnel");
  tlsSocket.destroy();

  // Refused connection gives 502 at once.
  const refused = await proxyConnect(proxy.port, "127.0.0.1:1");
  assert.equal(refused.statusCode, 502);
  refused.socket.destroy();
});

test("certificates: leaf rejects other names, CA has critical name constraints blocking other names, and no private key stays on disk", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-certs-"));
  const stateDir = join(dir, "runner-state");
  const tokenFile = join(dir, "token");
  await writeFile(tokenFile, "cert-test-token\n", { mode: 0o600 });

  const proxy = new AgyGoogleProxy({
    gatewayUrl: "http://127.0.0.1:1",
    gatewayTokenFile: tokenFile,
    stateDirectory: stateDir,
  });
  await proxy.start();
  t.after(async () => {
    await proxy.stop();
    await rm(dir, { recursive: true, force: true });
  });

  // State directory is mode 0700 and contains zero private keys on disk.
  const st = await stat(stateDir);
  assert.equal(st.mode & 0o777, 0o700);
  const diskFiles = await filesUnder(stateDir);
  for (const file of diskFiles) {
    assert.ok(
      !file.name.endsWith(".key"),
      `private key file left on disk: ${file.path}`,
    );
    assert.ok(
      !file.text.includes("PRIVATE KEY"),
      `private key material left on disk in ${file.path}`,
    );
  }

  // Combined CA bundle ends with our CA and starts with system certificates.
  const bundle = await readFile(proxy.caBundlePath, "utf8");
  assert.ok(bundle.includes(proxy.caCertPem.trim()));
  const certCount = (bundle.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length;
  assert.ok(
    certCount >= 2,
    `bundle must contain system certs + our CA, got ${certCount}`,
  );

  // Leaf validates for both intercepted hosts, and NOT for any other host.
  const leaf = new X509Certificate(proxy.leafCertPem);
  const ca = new X509Certificate(proxy.caCertPem);
  assert.equal(leaf.verify(ca.publicKey), true);
  assert.equal(
    leaf.checkHost("daily-cloudcode-pa.googleapis.com"),
    "daily-cloudcode-pa.googleapis.com",
  );
  assert.equal(leaf.checkHost("www.googleapis.com"), "www.googleapis.com");
  assert.equal(leaf.checkHost("storage.googleapis.com"), undefined);
  assert.equal(leaf.checkHost("example.com"), undefined);
  assert.ok(
    checkServerIdentity("storage.googleapis.com", {
      subject: { CN: "daily-cloudcode-pa.googleapis.com" },
      subjectaltname: leaf.subjectAltName,
    }) instanceof Error,
  );

  // CA validity is ~30 days and has critical Name Constraints limited to the two names.
  const validDays =
    (Date.parse(ca.validTo) - Date.parse(ca.validFrom)) / (24 * 60 * 60 * 1000);
  assert.ok(
    validDays >= 29.5 && validDays <= 30.5,
    `expected ~30d validity, got ${validDays}`,
  );

  const caTextDir = join(dir, "verify");
  await mkdir(caTextDir, { recursive: true });
  await writeFile(join(caTextDir, "live-ca.crt"), proxy.caCertPem);
  const { stdout: caText } = await run("openssl", [
    "x509",
    "-in",
    join(caTextDir, "live-ca.crt"),
    "-noout",
    "-text",
  ]);
  assert.match(caText, /X509v3 Name Constraints:\s*critical/);
  assert.match(caText, /DNS:daily-cloudcode-pa\.googleapis\.com/);
  assert.match(caText, /DNS:www\.googleapis\.com/);

  // Cryptographically prove our CA config's name constraints reject a cert signed for another host.
  const ncDir = join(dir, "nc-check");
  await mkdir(ncDir, { recursive: true });
  await writeFile(join(ncDir, "ca.cnf"), buildCaOpenSslConfig());
  await writeFile(
    join(ncDir, "evil.cnf"),
    `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = evil.example.com\n[v3_leaf]\nbasicConstraints = critical, CA:FALSE\nkeyUsage = critical, digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:evil.example.com\n`,
  );
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-sha256",
    "-days",
    "30",
    "-keyout",
    join(ncDir, "ca.key"),
    "-out",
    join(ncDir, "ca.crt"),
    "-config",
    join(ncDir, "ca.cnf"),
  ]);
  await run("openssl", [
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-sha256",
    "-keyout",
    join(ncDir, "evil.key"),
    "-out",
    join(ncDir, "evil.csr"),
    "-config",
    join(ncDir, "evil.cnf"),
  ]);
  await run("openssl", [
    "x509",
    "-req",
    "-in",
    join(ncDir, "evil.csr"),
    "-CA",
    join(ncDir, "ca.crt"),
    "-CAkey",
    join(ncDir, "ca.key"),
    "-CAcreateserial",
    "-out",
    join(ncDir, "evil.crt"),
    "-days",
    "30",
    "-sha256",
    "-extfile",
    join(ncDir, "evil.cnf"),
    "-extensions",
    "v3_leaf",
  ]);
  await assert.rejects(
    () =>
      run("openssl", [
        "verify",
        "-CAfile",
        join(ncDir, "ca.crt"),
        join(ncDir, "evil.crt"),
      ]),
    /permitted subtree violation/i,
  );
});

test("AgySession writes placeholder login (replacing foreign logins), isolates proxy env to agy, hides Pod token, and surfaces plain-word gateway errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-session-proxy-"));
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const stateDir = join(dir, "agy-state");
  const runnerStateDir = join(dir, "runner-state");
  const store = join(dir, "fake-store");
  for (const d of [cwd, home, store]) await mkdir(d, { recursive: true });

  const secretPodToken = "SUPER-SECRET-POD-GATEWAY-TOKEN-98765";
  const tokenFile = join(dir, "gateway-token");
  await writeFile(tokenFile, `${secretPodToken}\n`, { mode: 0o600 });

  // Pre-seed a foreign login file in HOME to verify it gets replaced.
  const agyLoginDir = join(home, ".gemini", "antigravity-cli");
  await mkdir(agyLoginDir, { recursive: true });
  const loginFile = join(agyLoginDir, "antigravity-oauth-token-unified");
  const loginSessionFile = join(
    agyLoginDir,
    "antigravity-oauth-token-unified-session",
  );
  await writeFile(
    loginFile,
    JSON.stringify({ token: { access_token: "REAL-STOLEN-TOKEN" } }),
    { mode: 0o644 },
  );
  await writeFile(loginSessionFile, "foreign-session-data", { mode: 0o644 });

  let gatewayMode = "ok";
  const gateway = createHttpServer(async (req, res) => {
    for await (const _chunk of req) {
    }
    if (gatewayMode === "not_admitted") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "AGY_NOT_ADMITTED",
            message: AGY_NOT_ADMITTED_MESSAGE,
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const gatewayUrl = `http://127.0.0.1:${gateway.address().port}`;

  const config = {
    id: "ws-agy-proxy-1",
    name: "agy-proxy-test",
    role: "coding",
    environment: "pod",
    cwd,
    localRoot: dir,
    model: { provider: "agy", id: "gemini-4-neon-high" },
  };

  const session = new AgySession(config, {
    command: fakeAgy,
    stateDirectory: stateDir,
    runnerStateDirectory: runnerStateDir,
    env: {
      HOME: home,
      FAKE_AGY_STORE: store,
      FAKE_AGY_RECORD_ENV: "1",
    },
    googleGateway: { url: gatewayUrl, tokenFile },
  });

  const stderrLines = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrLines.push(String(chunk));
    return origStderrWrite(chunk, ...rest);
  };

  t.after(async () => {
    process.stderr.write = origStderrWrite;
    await session.shutdown().catch(() => {});
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const readLog = async () =>
    (await readFile(join(store, "log.jsonl"), "utf8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

  const envBefore = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    https_proxy: process.env.https_proxy,
    NO_PROXY: process.env.NO_PROXY,
    no_proxy: process.env.no_proxy,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE:
      process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  };

  await session.start();

  // Runner's own process.env was NOT mutated.
  for (const [key, value] of Object.entries(envBefore)) {
    assert.equal(
      process.env[key],
      value,
      `runner process.env.${key} must not be mutated`,
    );
  }

  // Made-up login file replaced the foreign login with mode 0600 and expected shape.
  const loginStat = await stat(loginFile);
  assert.equal(loginStat.mode & 0o777, 0o600);
  const loginJson = JSON.parse(await readFile(loginFile, "utf8"));
  assert.equal(loginJson.token.access_token, "adm-placeholder");
  assert.equal(loginJson.token.token_type, "Bearer");
  assert.equal(loginJson.token.refresh_token, "adm-placeholder");
  assert.equal(loginJson.unified, true);
  assert.equal(loginJson.id_token_email, "agy@adm.invalid");
  assert.equal(typeof loginJson.auth_method, "string");
  assert.ok(loginJson.auth_method.length > 0);
  const yearsAhead =
    (Date.parse(loginJson.token.expiry) - Date.now()) /
    (365 * 24 * 60 * 60 * 1000);
  assert.ok(
    yearsAhead >= 9.9 && yearsAhead <= 10.1,
    `expected ~10y expiry, got ${yearsAhead}`,
  );
  assert.equal(await readFile(loginSessionFile, "utf8"), "");

  // agy received the proxy env vars, and did NOT receive the Pod's gateway token.
  const spawns1 = (await readLog()).filter((e) => e.event === "spawn");
  assert.equal(spawns1.length, 1);
  const agyEnv = spawns1[0].env;
  assert.match(agyEnv.HTTPS_PROXY, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(agyEnv.https_proxy, agyEnv.HTTPS_PROXY);
  for (const required of [
    "localhost",
    "127.0.0.1",
    "::1",
    ".svc",
    ".cluster.local",
  ]) {
    assert.ok(
      agyEnv.NO_PROXY.split(",").includes(required),
      `NO_PROXY missing ${required}: ${agyEnv.NO_PROXY}`,
    );
    assert.equal(agyEnv.no_proxy, agyEnv.NO_PROXY);
  }
  assert.ok(agyEnv.SSL_CERT_FILE);
  assert.equal(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(agyEnv.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.ok(!JSON.stringify(agyEnv).includes(secretPodToken));

  // Successful call through proxy works.
  const okTurn = await session.input(
    "google-call:daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    "req-ok",
  );
  const okOutcome = await session.waitForTurn(okTurn.turnId, 5000);
  assert.equal(okOutcome.status, "completed");

  // AGY_NOT_ADMITTED surfaces in plain words in status, waitForTurn, and history.
  gatewayMode = "not_admitted";
  const deniedTurn = await session.input(
    "google-call:daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    "req-denied",
  );
  const deniedOutcome = await session.waitForTurn(deniedTurn.turnId, 5000);
  assert.equal(deniedOutcome.status, "failed");
  assert.ok(
    deniedOutcome.error.includes(AGY_NOT_ADMITTED_MESSAGE),
    deniedOutcome.error,
  );
  const deniedStatus = await session.status();
  assert.equal(deniedStatus.status, "error");
  assert.ok(
    deniedStatus.error.includes(AGY_NOT_ADMITTED_MESSAGE),
    deniedStatus.error,
  );
  const deniedHistory = await session.history({ last: 5 });
  assert.ok(
    deniedHistory.events.some(
      (e) => e.kind === "error" && e.text.includes(AGY_NOT_ADMITTED_MESSAGE),
    ),
    JSON.stringify(deniedHistory.events),
  );

  // Gateway unreachable surfaces in plain words in status, waitForTurn, and history.
  // Use a separate session pointed at 127.0.0.1:1 (always ECONNREFUSED, never releasing a port 0).
  const downStore = join(dir, "fake-store-down");
  await mkdir(downStore, { recursive: true });
  const downSession = new AgySession(config, {
    command: fakeAgy,
    stateDirectory: join(dir, "agy-state-down"),
    runnerStateDirectory: join(dir, "runner-state-down"),
    env: {
      HOME: home,
      FAKE_AGY_STORE: downStore,
    },
    googleGateway: { url: "http://127.0.0.1:1", tokenFile },
  });
  t.after(() => downSession.shutdown().catch(() => {}));
  await downSession.start();
  const downTurn = await downSession.input(
    "google-call:daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    "req-down",
  );
  const downOutcome = await downSession.waitForTurn(downTurn.turnId, 5000);
  assert.equal(downOutcome.status, "failed");
  assert.ok(
    downOutcome.error.includes(AGY_GATEWAY_UNREACHABLE_MESSAGE),
    downOutcome.error,
  );
  const downStatus = await downSession.status();
  assert.equal(downStatus.status, "error");
  assert.ok(
    downStatus.error.includes(AGY_GATEWAY_UNREACHABLE_MESSAGE),
    downStatus.error,
  );
  const downHistory = await downSession.history({ last: 5 });
  assert.ok(
    downHistory.events.some(
      (e) =>
        e.kind === "error" && e.text.includes(AGY_GATEWAY_UNREACHABLE_MESSAGE),
    ),
    JSON.stringify(downHistory.events),
  );
  await downSession.shutdown();

  // Token is in NO log, NO error, NO file we wrote (outside tokenFile itself), and no private key on disk.
  const allWritten = [
    ...(await filesUnder(stateDir)),
    ...(await filesUnder(runnerStateDir)),
    ...(await filesUnder(home)),
    ...(await filesUnder(store)),
  ];
  for (const f of allWritten) {
    assert.ok(
      !f.text.includes(secretPodToken),
      `Pod token leaked into ${f.path}`,
    );
    assert.ok(
      !f.text.includes("PRIVATE KEY"),
      `Private key left on disk in ${f.path}`,
    );
  }
  assert.ok(
    !stderrLines.join("").includes(secretPodToken),
    "Pod token leaked to stderr",
  );
  assert.ok(!deniedOutcome.error.includes(secretPodToken));
  assert.ok(!downOutcome.error.includes(secretPodToken));

  // Stopping session stops the proxy too (its port is closed).
  const lastProxyPort = Number(new URL(agyEnv.HTTPS_PROXY).port);
  await session.shutdown();
  await assert.rejects(() => proxyConnect(lastProxyPort, "example.com:443"));
});

test("without ADM_AGY_GATEWAY_URL and ADM_AGY_GATEWAY_TOKEN_FILE, agy starts without proxy or placeholder login", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-noproxy-"));
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const stateDir = join(dir, "agy-state");
  const store = join(dir, "fake-store");
  for (const d of [cwd, home, store]) await mkdir(d, { recursive: true });

  const envBefore = {
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE,
  };
  const session = new AgySession(
    {
      id: "ws-agy-noproxy",
      name: "agy-noproxy",
      role: "coding",
      environment: "pod",
      cwd,
      localRoot: dir,
      model: { provider: "agy", id: "gemini-4-neon-high" },
    },
    {
      command: fakeAgy,
      stateDirectory: stateDir,
      env: { HOME: home, FAKE_AGY_STORE: store, FAKE_AGY_RECORD_ENV: "1" },
    },
  );
  t.after(async () => {
    await session.shutdown().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  await session.start();
  const spawns = (await readFile(join(store, "log.jsonl"), "utf8"))
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((e) => e.event === "spawn");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].env.HTTPS_PROXY, envBefore.HTTPS_PROXY);
  assert.equal(spawns[0].env.SSL_CERT_FILE, envBefore.SSL_CERT_FILE);
  assert.deepEqual(await filesUnder(home), []);
});

test("cert renewal waits until an active turn finishes, and Pod runner wires ADM_AGY_GATEWAY_URL/TOKEN_FILE from env", async (t) => {
  // Part 1: cert renewal defers while a turn is running and restarts once idle.
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-renew-pod-"));
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const store = join(dir, "fake-store");
  for (const d of [cwd, home, store]) await mkdir(d, { recursive: true });
  const tokenFile = join(dir, "gateway-token");
  await writeFile(tokenFile, "renew-pod-token\n", { mode: 0o600 });

  const session = new AgySession(
    {
      id: "ws-agy-renew",
      name: "agy-renew",
      role: "coding",
      environment: "pod",
      cwd,
      localRoot: dir,
      model: { provider: "agy", id: "gemini-4-neon-high" },
    },
    {
      command: fakeAgy,
      stateDirectory: join(dir, "agy-state"),
      runnerStateDirectory: join(dir, "runner-state"),
      env: { HOME: home, FAKE_AGY_STORE: store, FAKE_AGY_RECORD_ENV: "1" },
      googleGateway: { url: "http://127.0.0.1:1", tokenFile },
    },
  );
  const authority = await createProviderAuthAuthority({
    authPath: join(dir, "authority", "auth.json"),
    log: () => {},
  });
  await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
  const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
  const lifecycle = await startPodLifecycle({ authorityUrl });
  const gateway = createHttpServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: { code: "AGY_NOT_ADMITTED", message: AGY_NOT_ADMITTED_MESSAGE },
      }),
    );
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));
  let podRunner;

  t.after(async () => {
    await session.shutdown().catch(() => {});
    await podRunner?.stop().catch(() => {});
    await lifecycle.close();
    await authority.close();
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 10 });
  });

  const readLog = async (s) =>
    (await readFile(join(s, "log.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));

  await session.start();
  const initialCaBundle = await readFile(
    join(dir, "runner-state", "agy-google-proxy", "ca-bundle.pem"),
    "utf8",
  );
  const held = await session.input("hold", "req-hold-renew");
  const heldDeadline = Date.now() + 10_000;
  while (Date.now() < heldDeadline) {
    if ((await readLog(store)).some((e) => e.event === "prompt_held")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(
    (await readLog(store)).some((e) => e.event === "prompt_held"),
    "expected held prompt before triggering renewal",
  );

  // Trigger renewal while the turn is active: must NOT restart mid-turn.
  session.renewGoogleCertWhenIdle();
  await new Promise((r) => setTimeout(r, 50));
  const spawnsWhileBusy = (await readLog(store)).filter(
    (e) => e.event === "spawn",
  );
  assert.equal(spawnsWhileBusy.length, 1);

  // Finish the turn: renewal should now restart agy cleanly with a newly minted CA.
  const pid = Number((await readFile(join(store, "pid"), "utf8")).trim());
  process.kill(pid, "SIGUSR1");
  const heldOutcome = await session.waitForTurn(held.turnId, 10_000);
  assert.equal(heldOutcome.status, "completed");

  const renewDeadline = Date.now() + 10_000;
  let spawnsAfterIdle = [];
  while (Date.now() < renewDeadline) {
    spawnsAfterIdle = (await readLog(store)).filter((e) => e.event === "spawn");
    if (spawnsAfterIdle.length >= 2) break;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(spawnsAfterIdle.length, 2, "renewal must restart agy once idle");
  const renewedCaBundle = await readFile(
    join(dir, "runner-state", "agy-google-proxy", "ca-bundle.pem"),
    "utf8",
  );
  assert.notEqual(
    renewedCaBundle,
    initialCaBundle,
    "renewal must mint a fresh CA certificate",
  );
  await session.shutdown();

  // Part 2: Pod runner reads ADM_AGY_GATEWAY_URL and ADM_AGY_GATEWAY_TOKEN_FILE
  // from its environment, places proxy state under runner's state dir (0700),
  // and exposes plain-word gateway errors over HTTP status and history.
  const podStore = join(dir, "pod-store");
  await mkdir(podStore, { recursive: true });
  podRunner = await startPodRunner(dir, lifecycle, {
    id: "agy-gw-pod",
    name: "agy-gw-pod",
    role: "coding",
    harness: "agy",
    env: {
      ADM_AGY_BIN: fakeAgy,
      FAKE_AGY_STORE: podStore,
      FAKE_AGY_RECORD_ENV: "1",
      ADM_AGY_GATEWAY_URL: `http://127.0.0.1:${gateway.address().port}`,
      ADM_AGY_GATEWAY_TOKEN_FILE: tokenFile,
    },
  });

  const turnRes = await podRunner.request("/input", "POST", {
    message:
      "google-call:daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    requestId: "pod-req-1",
    waitMs: 5000,
  });
  assert.equal(turnRes.status, 200);
  assert.equal(turnRes.body.turn.status, "failed");
  assert.ok(turnRes.body.turn.error.includes(AGY_NOT_ADMITTED_MESSAGE));

  const statusRes = await podRunner.request("");
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.status, "error");
  assert.ok(statusRes.body.error.includes(AGY_NOT_ADMITTED_MESSAGE));

  const historyRes = await podRunner.request("/history");
  assert.equal(historyRes.status, 200);
  assert.ok(
    historyRes.body.events.some(
      (e) => e.kind === "error" && e.text.includes(AGY_NOT_ADMITTED_MESSAGE),
    ),
    JSON.stringify(historyRes.body),
  );

  // Proxy CA bundle lives in runner's state dir (outside localRoot), and no private key is on disk.
  const podSpawns = (await readLog(podStore)).filter(
    (e) => e.event === "spawn",
  );
  assert.equal(podSpawns.length, 1);
  assert.ok(
    podSpawns[0].env.SSL_CERT_FILE.startsWith(
      join(podRunner.directory, "state"),
    ),
    `SSL_CERT_FILE must live in runner state dir, got ${podSpawns[0].env.SSL_CERT_FILE}`,
  );
  for (const f of await filesUnder(join(podRunner.directory, "state"))) {
    assert.ok(
      !f.text.includes("PRIVATE KEY"),
      `Private key leaked in ${f.path}`,
    );
  }
});

test("review 1: a turn that ended with an answer succeeds despite a gateway refusal during/after it, while a silent end fails", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-good-answer-"));
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const store = join(dir, "fake-store");
  for (const d of [cwd, home, store]) await mkdir(d, { recursive: true });
  const tokenFile = join(dir, "gateway-token");
  await writeFile(tokenFile, "review1-token\n", { mode: 0o600 });

  const gateway = createHttpServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          code: "AGY_NOT_ADMITTED",
          message: "quota call refused",
        },
      }),
    );
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));

  const session = new AgySession(
    {
      id: "ws-agy-review1",
      name: "agy-review1",
      role: "coding",
      environment: "pod",
      cwd,
      localRoot: dir,
      model: { provider: "agy", id: "gemini-4-neon-high" },
    },
    {
      command: fakeAgy,
      stateDirectory: join(dir, "agy-state"),
      runnerStateDirectory: join(dir, "runner-state"),
      env: { HOME: home, FAKE_AGY_STORE: store },
      googleGateway: {
        url: `http://127.0.0.1:${gateway.address().port}`,
        tokenFile,
      },
    },
  );
  t.after(async () => {
    await session.shutdown().catch(() => {});
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  await session.start();

  // Turn produced an answer, then a quota call failed before end_turn: must stay completed/idle!
  const goodTurn = await session.input(
    "google-answer-then-call:daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    "req-good-answer",
  );
  const goodOutcome = await session.waitForTurn(goodTurn.turnId, 5000);
  assert.deepEqual(goodOutcome, {
    status: "completed",
    seq: 2,
    reply: "The build is green",
  });
  assert.equal((await session.status()).status, "idle");

  // Turn ended with no answer at all after a gateway refusal: must fail with the refusal!
  const silentTurn = await session.input(
    "google-call-silent-end:daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    "req-silent-end",
  );
  const silentOutcome = await session.waitForTurn(silentTurn.turnId, 5000);
  assert.equal(silentOutcome.status, "failed");
  assert.equal((await session.status()).status, "error");
});

test("review 2: AGY_NOT_ADMITTED passes on the gateway's own message as one line up to 300 characters", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "adm-agy-refusal-msg-"));
  const cwd = join(dir, "work");
  const home = join(dir, "home");
  const store = join(dir, "fake-store");
  for (const d of [cwd, home, store]) await mkdir(d, { recursive: true });
  const tokenFile = join(dir, "gateway-token");
  await writeFile(tokenFile, "review2-token\n", { mode: 0o600 });

  let refusalMessage = "workspace is stopped\nstart it with adm start";
  const gateway = createHttpServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(403, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          code: "AGY_NOT_ADMITTED",
          message: refusalMessage,
        },
      }),
    );
  });
  await new Promise((r) => gateway.listen(0, "127.0.0.1", r));

  // Unit check via proxy + end-to-end via AgySession.
  const proxy = new AgyGoogleProxy({
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}`,
    gatewayTokenFile: tokenFile,
    stateDirectory: join(dir, "proxy-unit"),
  });
  await proxy.start();

  const session = new AgySession(
    {
      id: "ws-agy-review2",
      name: "agy-review2",
      role: "coding",
      environment: "pod",
      cwd,
      localRoot: dir,
      model: { provider: "agy", id: "gemini-4-neon-high" },
    },
    {
      command: fakeAgy,
      stateDirectory: join(dir, "agy-state"),
      runnerStateDirectory: join(dir, "runner-state"),
      env: { HOME: home, FAKE_AGY_STORE: store },
      googleGateway: {
        url: `http://127.0.0.1:${gateway.address().port}`,
        tokenFile,
      },
    },
  );
  t.after(async () => {
    await proxy.stop().catch(() => {});
    await session.shutdown().catch(() => {});
    gateway.closeAllConnections();
    await new Promise((r) => gateway.close(r));
    await rm(dir, { recursive: true, force: true });
  });

  // Multi-line stopped-workspace reason passes through as one line, NOT "not signed in".
  await session.start();
  const stoppedTurn = await session.input(
    "google-call:daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    "req-stopped",
  );
  const stoppedOutcome = await session.waitForTurn(stoppedTurn.turnId, 5000);
  assert.equal(stoppedOutcome.status, "failed");
  assert.ok(
    stoppedOutcome.error.includes(
      "workspace is stopped start it with adm start",
    ),
    stoppedOutcome.error,
  );
  assert.ok(
    !stoppedOutcome.error.includes("not signed in"),
    stoppedOutcome.error,
  );
  const stoppedStatus = await session.status();
  assert.equal(stoppedStatus.status, "error");
  assert.ok(
    stoppedStatus.error.includes(
      "workspace is stopped start it with adm start",
    ),
    stoppedStatus.error,
  );

  // Overlong multi-line message is collapsed to one line and capped at 300 chars.
  refusalMessage = `line one\n${"a".repeat(450)}\nline three`;
  await httpsViaProxy(proxy, {
    host: "daily-cloudcode-pa.googleapis.com",
    method: "POST",
    path: "/v1internal:loadCodeAssist",
  });
  const longFailure = proxy.lastFailure();
  assert.ok(longFailure, "expected recorded refusal");
  assert.equal(longFailure.kind, "not_admitted");
  assert.doesNotMatch(longFailure.message, /[\r\n]/);
  assert.ok(
    longFailure.message.length <= 300,
    `expected <= 300 chars, got ${longFailure.message.length}`,
  );
  assert.ok(longFailure.message.startsWith("line one aaaa"));
});
