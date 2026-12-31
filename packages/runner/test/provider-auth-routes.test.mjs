import "./host-environment.ts";
// What provider-auth answers, route by route (ADM-169). provider-auth-routes.txt
// lists requests in the order they are sent and, under each, the status, the
// content type and the JSON. A change to the server that changes an answer
// shows up in that file's diff. After one that is meant to:
//   ADM_RECORD_CONTRACT=1 node --test packages/runner/test/provider-auth-routes.test.mjs
// Everything in it is made up. IDs and times are placeholders.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createProviderAuthAuthority,
  createRearmingProviderAuth,
} from "../src/provider-auth-authority.ts";

const recorded = new URL("./provider-auth-routes.txt", import.meta.url);
const NOWHERE = "00000000-0000-4000-8000-000000000001";
const SECRET = "made-up-secret";

// {login} is the sign-in that POST /v1/provider-auth/login started.
const requests = [
  "GET /health",
  "POST /health",
  "GET /health/",
  "GET /health?x=1",
  "GET /",
  "GET /nothing",

  "GET /v1/provider-auth/providers",
  "POST /v1/provider-auth/providers {}",
  "GET /v1/provider-auth/providers/",
  "GET /v1/provider-auth/providers?x=1",
  "GET /v1/provider-auth",
  "GET /v1/provider-auth/nothing",
  "POST /v1/provider-auth/catalog",
  "GET /v1/provider-auth/catalog",
  "GET /v1/provider-auth/resolve/fixture",
  "GET /v1/provider-auth/resolve/agy",
  "GET /v1/provider-auth/resolve/a%20b%2Fc",
  "GET /v1/provider-auth/resolve/%ZZ",
  "GET /v1/provider-auth/resolve/",
  "GET /v1/provider-auth/resolve/fixture/more",
  "GET /v1/provider-auth/resolve",
  "DELETE /v1/provider-auth/resolve/fixture",
  "POST /v1/provider-auth/resolve {}",
  'POST /v1/provider-auth/resolve {"provider":"fixture"}',
  'POST /v1/provider-auth/resolve {"provider":"agy"}',
  'POST /v1/provider-auth/resolve {"provider":"unknown"}',
  "POST /v1/provider-auth/resolve",
  "POST /v1/provider-auth/logout {}",
  'POST /v1/provider-auth/logout {"provider":"fixture"}',
  "PATCH /v1/provider-auth/logout {}",
  "GET /v1/provider-auth/logout",

  "POST /v1/provider-auth/login {}",
  'POST /v1/provider-auth/login {"provider":"fixture","type":"password"}',
  'POST /v1/provider-auth/login {"provider":"fixture","type":"api_key"}',
  "GET /v1/provider-auth/login",
  "GET /v1/provider-auth/login/{login}",
  "GET /v1/provider-auth/login/{login}/reply",
  "POST /v1/provider-auth/login/{login}/events {}",
  "GET /v1/provider-auth/login/{login}/events",
  "GET /v1/provider-auth/login/{login}/events/",
  "GET /v1/provider-auth/login/{login}/nothing",
  "POST /v1/provider-auth/login/{login}/reply {}",
  `POST /v1/provider-auth/login/{login}/reply {"promptId":"${NOWHERE}","value":"${SECRET}"}`,
  `POST /v1/provider-auth/login/{login}/reply {"promptId":"{prompt}","value":"${SECRET}"}`,
  "GET /v1/provider-auth/login/{login}/events",
  "GET /v1/provider-auth/login/{login}/events",
  "GET /v1/provider-auth/providers",
  "GET /v1/provider-auth/resolve/fixture",
  "GET /v1/provider-auth/resolve/agy",
  'POST /v1/provider-auth/login {"provider":"fixture","type":"api_key"}',
  "DELETE /v1/provider-auth/login/{login}/events",
  "DELETE /v1/provider-auth/login/{login}",
  "DELETE /v1/provider-auth/login/{login}",
  `GET /v1/provider-auth/login/${NOWHERE}`,
  `PUT /v1/provider-auth/login/${NOWHERE}/events`,
  "GET /v1/provider-auth/login/nothing",

  "POST /v1/runtime/claude/credentials",
  "GET /v1/runtime/claude/credentials",
  "POST /v1/agy/access-token",
  "GET /v1/agy/access-token",
  "GET /v1/runtime/nothing",

  "GET /v1/agents-file",
  "PUT /v1/agents-file {}",
  'PUT /v1/agents-file {"content":"Be kind.","baseRevision":0}',
  'PUT /v1/agents-file {"content":"Be quick.","baseRevision":0}',
  "POST /v1/agents-file {}",
  "HEAD /v1/agents-file",
  "GET /v1/agents-file/",
  "GET /v1/runtime/agents-file",
  "PUT /v1/runtime/agents-file {}",

  "GET /v1/connectors",
  "PUT /v1/connectors {}",
  "GET /v1/connectors/",
  "GET /v1/connectorsx",
  "POST /v1/connectors {}",
  'POST /v1/connectors {"name":"linear","url":"nonsense"}',
  'POST /v1/connectors {"name":"linear","url":"https://mcp.invalid/mcp"}',
  'POST /v1/connectors {"name":"linear","url":"https://mcp.invalid/mcp"}',
  'POST /v1/connectors {"name":"linear","url":"https://other.invalid/mcp"}',
  "GET /v1/connectors",
  "GET /v1/connectors/linear",
  "GET /v1/connectors/Linear",
  "GET /v1/connectors/linear/nothing",
  "POST /v1/connectors/linear/access {}",
  'POST /v1/connectors/linear/access {"access":"opt-in"}',
  'POST /v1/connectors/nobody/access {"access":"opt-in"}',
  "GET /v1/connectors/linear/access",
  "POST /v1/connectors/linear/logout",
  "POST /v1/connectors/nobody/logout",
  "POST /v1/connectors/linear/sign-in {}",
  "DELETE /v1/connectors/linear/sign-in",
  "POST /v1/connectors/linear/sign-in/complete {}",
  "POST /v1/connectors/linear/sign-in/ {}",
  "POST /v1/runtime/connectors/catalog",
  "GET /v1/runtime/connectors/catalog",
  "POST /v1/runtime/connectors/token {}",
  'POST /v1/runtime/connectors/token {"name":"linear"}',
  'POST /v1/runtime/connectors/token {"name":"nobody"}',
  "POST /v1/runtime/connectors/nothing",
  "POST /v1/runtime/connectors",
  "DELETE /v1/connectors/linear/access",
  "DELETE /v1/connectors/linear",
  "DELETE /v1/connectors/linear",

  "GET /v1/repos/status",
  "POST /v1/repos/status",
  "GET /v1/repos",
  "GET /v1/repos/",
  "GET /v1/repos/nothing",
  "POST /v1/repos/create {}",
  "POST /v1/repos/check {}",
  "POST /v1/repos/dev-image {}",
  "POST /v1/repos/login {}",
  "GET /v1/repos/login",
  `DELETE /v1/repos/login/${NOWHERE}`,
  `GET /v1/repos/login/${NOWHERE}/events`,
  `GET /v1/repos/login/${NOWHERE}/nothing`,
  "GET /v1/repos/login/nothing/events",
  "POST /v1/repos/logout {}",
  'POST /v1/repos/logout {"provider":"github"}',
  "GET /v1/runtime/repos",
  "GET /v1/runtime/repos/token",
  "POST /v1/runtime/repos/token",
  "POST /v1/runtime/repos/rejected",
  "GET /v1/runtime/repos/rejected",

  "GET /v1/infisical/status",
  "GET /v1/infisical",
  "GET /v1/infisical/nothing",
  "POST /v1/infisical/login {}",
  `POST /v1/infisical/login {"clientId":"made-up","clientSecret":"${SECRET}","domain":"nonsense"}`,
  "GET /v1/infisical/login",
  "POST /v1/infisical/logout",
  "GET /v1/runtime/infisical/token",
  "POST /v1/runtime/infisical/token",

  // What a router that tidies requests up would answer otherwise.
  "HEAD /health",
  "HEAD /nothing",
  "HEAD /v1/connectors",
  "OPTIONS /health",
  "GET /he%61lth",
  "GET /v1/connector%73",
  "GET //health",
  "GET /v1/../health",
  "GET /v1/%2e%2e/health",
  "GET /v1/repos/%2e%2e/connectors",
  "GET http://elsewhere.invalid/health",
  "GET /health#x",
];

/** The provider that the requests sign in to. */
const fixture = {
  id: "fixture",
  name: "Fixture",
  auth: {
    apiKey: {
      name: "Fixture key",
      login: async ({ prompt }) => ({
        type: "api_key",
        key: await prompt({ type: "secret", message: "Key" }),
      }),
      resolve: async ({ credential }) =>
        credential ? { auth: { apiKey: "made-up-key" } } : undefined,
    },
  },
  getModels: () => [],
};

async function listening(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "adm-provider-auth-routes-"));
  const logs = [];
  const authority = await createProviderAuthAuthority({
    authPath: join(directory, "auth.json"),
    log: (line) => logs.push(line),
    configure: (runtime) => {
      runtime.registerNativeProvider(fixture);
      // Pi's own providers come and go with its version.
      const all = runtime.getProviders.bind(runtime);
      runtime.getProviders = () => all().filter(({ id }) => id === "fixture");
    },
    ...options,
  });
  authority.server.listen(0, "127.0.0.1");
  await once(authority.server, "listening");
  t.after(() => authority.close());
  return {
    port: authority.server.address().port,
    logs,
    server: authority.server,
  };
}

/** One request as written, over a raw socket: a client would tidy it up. */
async function ask(port, line, { host = "Host: adm\r\n", headers = "" } = {}) {
  const [, method, target, body = ""] = /^(\S+) (\S+)(?: (.*))?$/s.exec(line);
  const socket = connect(port, "127.0.0.1");
  const closed = once(socket, "close");
  let answer = "";
  socket.setEncoding("utf8").on("data", (chunk) => (answer += chunk));
  socket.write(
    `${method} ${target} HTTP/1.${host ? 1 : 0}\r\n${host}${headers}Connection: close\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
  await closed;
  const [head, ...rest] = answer.split("\r\n\r\n");
  const json = rest.join("\r\n\r\n");
  const status = Number(head.split(" ")[1]);
  const type = /^content-type: (.*)$/im.exec(head)?.[1] ?? "no content type";
  // Between a chunk's length and the last, empty chunk.
  const chunked = /^transfer-encoding: chunked$/im.test(head);
  return {
    status,
    type,
    body: chunked
      ? json
          .split("\r\n")
          .filter((_, i) => i % 2)
          .join("")
      : json,
  };
}

const tidy = (text) =>
  text
    .replaceAll(NOWHERE, "{nowhere}")
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "{id}")
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"{time}"')
    .replace(/"addedAt":\d+/g, '"addedAt":"{time}"');

async function transcript(port, options) {
  const lines = [];
  let login = NOWHERE;
  let prompt = NOWHERE;
  for (const request of requests) {
    const answer = await ask(
      port,
      request.replaceAll("{login}", login).replaceAll("{prompt}", prompt),
      options,
    );
    const value = answer.body.startsWith("{") ? JSON.parse(answer.body) : {};
    login = value.operationId ?? login;
    prompt = value.event?.promptId ?? prompt;
    lines.push(
      tidy(request),
      `  ${answer.status} ${answer.type} ${tidy(answer.body)}`.trimEnd(),
    );
  }
  return `${lines.join("\n")}\n`;
}

test("every route of provider-auth answers as recorded", async (t) => {
  const { port, logs } = await listening(t);
  const answers = await transcript(port);
  if (process.env.ADM_RECORD_CONTRACT) await writeFile(recorded, answers);
  assert.equal(answers, await readFile(recorded, "utf8"));
  // The requests themselves name the secret; no answer and no log may.
  const said = answers.split("\n").filter((line) => line.startsWith("  "));
  assert.doesNotMatch([...said, ...logs].join("\n"), new RegExp(SECRET));
});

// Who may ask is decided by the lifecycle, before it passes a request on
// (tests/lifecycle/contract.txt has every route with every caller).
// provider-auth is on loopback and takes no login, so none and a wrong one
// must change nothing here, and neither may turn up in an answer or a log.
test("a login, a missing one or a wrong one changes no answer of provider-auth", async (t) => {
  for (const headers of [
    "",
    "Authorization: Bearer made-up-token\r\n",
    "Authorization: Basic made-up-token\r\nX-Adm-Release: made-up-token\r\nCookie: a=made-up-token\r\n",
  ]) {
    const { port, logs } = await listening(t);
    const answers = await transcript(port, { headers });
    assert.equal(answers, await readFile(recorded, "utf8"));
    assert.doesNotMatch(answers + logs.join("\n"), /made-up-token/);
  }
});

test("a request with no Host header is answered like any other", async (t) => {
  const { port } = await listening(t);
  for (const line of ["GET /health", "GET /nothing", "POST /v1/repos/check {}"])
    assert.deepEqual(
      await ask(port, line, { host: "" }),
      await ask(port, line),
    );
});

test("every route is 503 while another lifecycle owns provider-auth", async (t) => {
  const { port } = await listening(t, { ownerGuard: async () => false });
  for (const request of requests) {
    const answer = await ask(port, request.replaceAll("{login}", NOWHERE));
    assert.equal(answer.status, 503, request);
    if (!request.startsWith("HEAD"))
      assert.equal(answer.body, '{"status":"unavailable"}', request);
  }
});

test("the server in front of each owner's authority passes every request on, also one that is no URL", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-provider-auth-routes-"));
  const provider = await createRearmingProviderAuth({
    readOwnerEpoch: async () => 1,
    createAuthority: (ownerGuard) =>
      createProviderAuthAuthority({
        authPath: join(directory, "auth.json"),
        ownerGuard,
        log: () => {},
      }),
    log: () => {},
  });
  t.after(() => provider.close());
  provider.server.listen(0, "127.0.0.1");
  await once(provider.server, "listening");
  const { port } = provider.server.address();
  // The server went down with the first one before ADM-169.
  for (const target of ["//", "/a/..//"])
    assert.equal((await ask(port, `GET ${target}`)).status, 404, target);
  assert.equal((await ask(port, "GET /health")).status, 200);
  assert.equal(
    (await ask(port, 'POST /v1/repos/logout {"provider":"github"}')).status,
    200,
  );
});

test("an owner check that fails is an answer for any path, and the server goes on", async (t) => {
  let fails = true;
  const { port, logs } = await listening(t, {
    ownerGuard: async () => {
      if (fails) throw new Error("no owner to ask");
      return true;
    },
  });
  for (const target of ["/health", "//", "/a/..//", "/a/..//b?x=1", "/%ZZ"]) {
    const answer = await ask(port, `GET ${target}`);
    assert.equal(answer.status, 400, target);
    assert.equal(JSON.parse(answer.body).error.code, "PROVIDER_AUTH_ERROR");
  }
  // Node or the server refuses it; either way it is answered.
  assert.match(String((await ask(port, "GET foo://x")).status), /^40[04]$/);
  assert.match(logs.join("\n"), /no owner to ask/);
  fails = false;
  assert.equal((await ask(port, "GET /health")).status, 200);
});

/** Nothing may reach the terminal while a poll is left or cancelled. */
function printed(t) {
  const lines = [];
  for (const name of ["error", "warn", "info", "log"])
    t.mock.method(console, name, (...values) => lines.push(values));
  return lines;
}

/** Asks for the next event of a sign-in that has none yet. */
async function poll(server, path) {
  const { port } = server.address();
  const arrived = once(server, "request");
  const socket = connect(port, "127.0.0.1");
  let text = "";
  socket.setEncoding("utf8").on("data", (chunk) => (text += chunk));
  socket.write(`GET ${path} HTTP/1.1\r\nHost: adm\r\n\r\n`);
  const [, response] = await arrived;
  // Past the owner check, which reads nothing here, and into the wait.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return {
    text: () => text,
    leave: async () => {
      const gone = once(response, "close");
      socket.destroy();
      await gone;
    },
  };
}

const signIns = {
  "a provider": {
    path: "/v1/provider-auth/login",
    body: '{"provider":"fixture","type":"api_key"}',
    /** Leaves the sign-in waiting, and returns what ends the wait. */
    async pending(port, path) {
      const { event } = JSON.parse(
        (await ask(port, `GET ${path}/events`)).body,
      );
      return async () => {
        const reply = JSON.stringify({
          promptId: event.promptId,
          value: SECRET,
        });
        assert.equal(
          (await ask(port, `POST ${path}/reply ${reply}`)).status,
          200,
        );
      };
    },
    last: { event: { type: "complete" }, done: true },
  },
  GitHub: {
    path: "/v1/repos/login",
    body: '{"provider":"github"}',
    pending: async (_port, _path, gh) => () => writeFile(join(gh, "end"), ""),
    last: {
      event: {
        type: "error",
        message: "GitHub login failed (gh auth login exited 1)",
      },
      done: true,
    },
  },
};

for (const [name, { path: login, body, pending, last }] of Object.entries(
  signIns,
))
  test(`a poll for ${name}'s sign-in that is left loses no event, and one that is cancelled stays unanswered`, async (t) => {
    // A `gh` that waits for the test.
    const gh = await mkdtemp(join(tmpdir(), "adm-waiting-gh-"));
    await writeFile(
      join(gh, "gh"),
      '#!/bin/sh\nwhile [ ! -e "$(dirname "$0")/end" ]; do sleep 0.05; done\nexit 1\n',
      { mode: 0o755 },
    );
    const path = process.env.PATH;
    process.env.PATH = `${gh}:${path}`;
    t.after(() => (process.env.PATH = path));
    const lines = printed(t);
    const { port, logs, server } = await listening(t);
    const start = async () => {
      const { operationId } = JSON.parse(
        (await ask(port, `POST ${login} ${body}`)).body,
      );
      return `${login}/${operationId}`;
    };

    const left = await start();
    const end = await pending(port, left, gh);
    await (await poll(server, `${left}/events`)).leave();
    await end();
    assert.deepEqual(
      JSON.parse((await ask(port, `GET ${left}/events`)).body),
      last,
    );

    await rm(join(gh, "end"), { force: true });
    const cancelled = await start();
    await pending(port, cancelled, gh);
    const waiting = await poll(server, `${cancelled}/events`);
    assert.equal((await ask(port, `DELETE ${cancelled}`)).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(waiting.text(), "");
    await waiting.leave();
    assert.equal((await ask(port, `GET ${cancelled}/events`)).status, 404);

    assert.equal((await ask(port, "GET /health")).status, 200);
    assert.deepEqual(lines, []);
    assert.doesNotMatch(logs.join("\n"), /request_failed/);
  });
