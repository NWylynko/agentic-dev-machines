import "./host-environment.ts";
// Where hono would answer differently from the routing it replaced (ADM-169).
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { answer, createApp, lastSegment, serveApp } from "../src/http-app.ts";

const globals = [globalThis.Request, globalThis.Response];

async function serve(
  t,
  app,
  answerError = () => Response.json({ error: "answered" }, { status: 400 }),
) {
  const server = createServer(serveApp(app, answerError));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  /** The request exactly as given, and the status and last line of its answer. */
  return async (request) => {
    const socket = connect(server.address().port, "127.0.0.1");
    let text = "";
    socket.setEncoding("utf8").on("data", (chunk) => (text += chunk));
    socket.write(`${request}\r\nConnection: close\r\n\r\n`);
    await once(socket, "close");
    return `${text.split(" ")[1]} ${text.split("\r\n\r\n")[1]}`;
  };
}

function fixture() {
  const app = createApp();
  app.get("/health", (c) =>
    answer(c, 200, { path: c.req.path, query: c.req.query("x") ?? null }),
  );
  app.get("/named/:name", (c) => answer(c, 200, { name: lastSegment(c) }));
  app.all("/any", (c) => answer(c, 405, { method: c.env.incoming.method }));
  app.notFound((c) => answer(c, 404, { path: c.req.path }));
  return app;
}
const host = "HTTP/1.1\r\nHost: adm";

test("HEAD is not answered by the GET route", async (t) => {
  const ask = await serve(t, fixture());
  assert.equal(await ask(`HEAD /health ${host}`), "404 ");
  assert.equal(await ask(`HEAD /any ${host}`), "405 ");
});

test("an encoded letter is another path, and a parameter is decoded once", async (t) => {
  const ask = await serve(t, fixture());
  assert.equal(await ask(`GET /he%61lth ${host}`), '404 {"path":"/he%61lth"}');
  assert.equal(
    await ask(`GET /named/a%2Fb%2520 ${host}`),
    '200 {"name":"a/b%20"}',
  );
  assert.equal(await ask(`GET /named/%ZZ ${host}`), '400 {"error":"answered"}');
});

test("the Host header doesn't matter", async (t) => {
  const ask = await serve(t, fixture());
  const healthy = '200 {"path":"/health","query":null}';
  assert.equal(await ask("GET /health HTTP/1.0"), healthy);
  for (const name of ["", "a b", "adm/x?y", "[::1", "elsewhere.invalid:1"])
    assert.equal(
      await ask(`GET /health HTTP/1.1\r\nHost: ${name}`),
      healthy,
      name,
    );
});

test("dots, slashes and whole URLs in a request are read as before", async (t) => {
  const ask = await serve(t, fixture());
  const healthy = '200 {"path":"/health","query":"1"}';
  for (const target of [
    "/health?x=1",
    "/a/../health?x=1",
    "/a/%2e%2e/health?x=1",
    "http://elsewhere.invalid/health?x=1",
  ])
    assert.equal(await ask(`GET ${target} ${host}`), healthy, target);
  assert.equal(await ask(`GET /health/ ${host}`), '404 {"path":"/health/"}');
  assert.equal(await ask(`GET //health ${host}`), '404 {"path":"/"}');
  for (const target of ["//", "/a/..//", "/a/..//b", "foo://x", "foo:/x"])
    assert.match(await ask(`GET ${target} ${host}`), /^40[04] /, target);
  assert.equal(
    await ask(`GET /health ${host}`),
    '200 {"path":"/health","query":null}',
  );
});

test("only the server's own error answer says what went wrong, and hono prints nothing", async (t) => {
  const printed = [];
  for (const name of ["error", "warn", "info", "log"])
    t.mock.method(console, name, (...values) => printed.push(values));
  const app = fixture();
  app.get("/throws", () => {
    throw new Error("made-up-secret");
  });
  app.get("/rejects", async () => Promise.reject("made-up-secret"));
  const area = createApp();
  area.onError(() => {
    throw new Error("made-up-secret");
  });
  area.get("/area", () => {
    throw new Error("first");
  });
  app.route("/", area);
  const errors = [];
  const ask = await serve(t, app, (error, { incoming }) => {
    errors.push([String(error), incoming.url]);
    return Response.json({ error: "answered" }, { status: 400 });
  });
  for (const path of ["/throws", "/rejects", "/area"])
    assert.equal(await ask(`GET ${path} ${host}`), '400 {"error":"answered"}');
  assert.deepEqual(errors, [
    ["Error: made-up-secret", "/throws"],
    ["made-up-secret", "/rejects"],
    ["Error: made-up-secret", "/area"],
  ]);
  assert.deepEqual(printed, []);
});

test("a route may write its own answer, and a failure after that ends it", async (t) => {
  const app = fixture();
  app.get("/stream", async ({ env: { outgoing } }) => {
    outgoing.writeHead(200, { "content-length": 5 }).write("first");
    await new Promise((resolve) => setTimeout(resolve, 20));
    throw new Error("made-up-secret");
  });
  app.get("/written", ({ env: { outgoing } }) => {
    outgoing.writeHead(202).end();
    return RESPONSE_ALREADY_SENT;
  });
  const ask = await serve(t, app, (_error, { outgoing }) => {
    outgoing.end();
    return RESPONSE_ALREADY_SENT;
  });
  assert.equal(await ask(`GET /stream ${host}`), "200 first");
  assert.match(await ask(`GET /written ${host}`), /^202 /);
});

test("the global Request and Response stay Node's own", async (t) => {
  const ask = await serve(t, fixture());
  await ask(`GET /health ${host}`);
  assert.deepEqual([globalThis.Request, globalThis.Response], globals);
});
