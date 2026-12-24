import "./host-environment.ts";
// What the workspace runner answers, route by route (ADM-169).
// runner-routes.txt lists requests in the order they are sent and, under each,
// the status, the headers a client may act on, and an error's JSON or the names
// in any other. After a change that is meant to change an answer:
//   ADM_RECORD_CONTRACT=1 node --test packages/runner/test/runner-routes.test.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRunner } from "./http-fixture.mjs";

const recorded = new URL("./runner-routes.txt", import.meta.url);
const TOKEN = "made-up-token";
const root = join(tmpdir(), "adm-test-runner-routes");
const config = (id, more) =>
  JSON.stringify({
    id,
    name: id,
    localRoot: root,
    environment: "pod",
    ...more,
  });

// {pi} is /v1/workspaces/coder, a Pi agent.
const requests = [
  "GET /health",
  "GET /ready",
  "POST /health",
  "POST /ready",
  "GET /health/",
  "GET /",
  "GET /nothing",
  "GET /v1/workspaces",
  "POST /v1/workspaces {}",
  "GET /v1/workspaces/",
  "GET {pi}",

  `PUT {pi} ${config("someone-else", { role: "coding" })}`,
  "PUT {pi} {}",
  "PUT {pi} []",
  "PUT {pi} {",
  `PUT {pi} ${config("coder", { role: "coding" })}`,
  `PUT {pi} ${config("coder", { role: "bot" })}`,
  `PUT /v1/workspaces/helper ${config("helper", { role: "bot" })}`,
  `PUT /v1/workspaces/shell ${config("shell", { role: "coding", harness: "none" })}`,
  "GET /v1/workspaces",
  "GET {pi}",
  "GET {pi}/",
  "PATCH {pi} {}",
  "POST {pi} {}",
  "GET /v1/workspaces/unknown",
  "GET /v1/workspaces/unknown/queue",
  "GET /v1/workspaces/not%20an%20id",
  "GET /v1/workspaces/%ZZ",
  "GET /v1/workspaces/code%72",
  "GET {pi}/nothing",
  "GET {pi}/queue/",
  "GET {pi}/queue/nothing",

  // Open to whoever reaches the Pod.
  "GET {pi}/runtime-status",
  "GET /v1/workspaces/shell/runtime-status",
  "GET /v1/workspaces/unknown/runtime-status",
  "GET /v1/workspaces/code%72/runtime-status",
  "GET {pi}/runtime-status/",
  "POST {pi}/runtime-status {}",
  "POST {pi}/claude-login",
  "POST /v1/workspaces/unknown/claude-login",
  "GET {pi}/claude-login",

  "GET /v1/workspaces/shell",
  "GET /v1/workspaces/shell/queue",
  "POST /v1/workspaces/shell/input {}",

  "PUT {pi}/kubernetes-connection {}",
  'PUT {pi}/kubernetes-connection {"kubectl":"kubectl"}',
  "GET {pi}/kubernetes-connection",
  "POST {pi}/agent-ready",
  "GET {pi}/agent-ready",
  "GET {pi}/drain",
  "POST /v1/workspaces/unknown/drain {}",
  "POST {pi}/agent-messages {}",
  "POST /v1/workspaces/helper/agent-messages {}",
  'POST /v1/workspaces/helper/agent-messages {"message":"Hello."}',

  "GET {pi}/history",
  "GET {pi}/history?after=-1",
  "GET {pi}/history?last=5",
  "GET {pi}/history?last=0",
  "GET {pi}/entries",
  "GET {pi}/entries?limit=0",
  "GET {pi}/events",
  "GET {pi}/events?conversationId=0",
  "GET {pi}/events?conversationId=999",
  "GET {pi}/notes",
  "GET {pi}/tools",
  "GET {pi}/branches",
  "GET {pi}/tree",
  "GET {pi}/tree?limit=0",
  "GET {pi}/settings",
  "GET {pi}/models",
  "GET {pi}/resources",
  "GET {pi}/trust",
  "GET {pi}/extensions",
  "GET {pi}/extensions/nothing",
  "GET {pi}/queue",

  "POST {pi}/input",
  "POST {pi}/input {}",
  "POST {pi}/input {",
  "POST {pi}/input null",
  'POST {pi}/input {"message":"Hi.","images":[]}',
  'POST {pi}/input {"message":"Hi.","images":[1]}',
  'POST {pi}/input {"message":"Hi.","whenBusy":"never"}',
  'POST {pi}/input {"message":"Hi.","requestId":1}',
  'POST {pi}/input {"message":"Hi.","waitMs":0}',
  'POST {pi}/input {"message":"Hi.","waitMs":20000}',
  "GET {pi}/input",
  "POST {pi}/abort {}",
  "GET {pi}/abort",
  "POST {pi}/resume {}",
  "POST {pi}/retry {}",
  "POST {pi}/queue/clear {}",
  "GET {pi}/queue/clear",

  "PUT {pi}/branch {}",
  "POST {pi}/tree {}",
  "POST {pi}/import {}",
  'POST {pi}/compact {"instructions":1}',
  'POST {pi}/reset {"handoff":1}',
  "POST {pi}/goals {}",
  "GET {pi}/goals",
  "POST {pi}/loops {}",
  "POST {pi}/wakeup {}",
  'PUT {pi}/settings {"nothing":1}',
  "PUT {pi}/model {}",
  "PUT {pi}/trust {}",
  "POST {pi}/resources/reload {}",
  "GET {pi}/resources/reload",
  "POST {pi}/extensions/commands {}",
  "POST {pi}/extensions/shortcuts {}",
  "GET {pi}/extensions/commands/unknown/events",
  "POST {pi}/extensions/commands/unknown/ui {}",
  "POST {pi}/extensions/commands/unknown/cancel",

  "POST {pi}/bash {}",
  'POST {pi}/bash {"command":"echo hello","requestId":"hello"}',
  "GET {pi}/bash",
  "GET {pi}/bash/unknown/events",
  "GET {pi}/bash/%ZZ/events",
  "POST {pi}/bash/unknown/abort",
  "GET {pi}/bash/unknown",

  // What a router that tidies requests up would answer otherwise.
  "HEAD /health",
  "HEAD /ready",
  "HEAD {pi}",
  "HEAD {pi}/runtime-status",
  "OPTIONS {pi}",
  "GET /he%61lth",
  "GET {pi}/queu%65",
  "GET //health",
  "GET /v1/../health",
  "GET /v1/%2e%2e/health",
  "GET http://elsewhere.invalid/health",

  "POST {pi}/new {}",
  "POST {pi}/clear {}",
  "DELETE {pi}/queue",
  "DELETE /v1/workspaces/unknown",
  "DELETE {pi}",
  "GET {pi}",
  "GET {pi}/queue",
  "POST {pi}/new {}",
  "DELETE {pi}",
];

/** One request as written, over a raw socket: a client would tidy it up. */
async function ask(url, line, headers = `Authorization: Bearer ${TOKEN}\r\n`) {
  const [, method, target, body = ""] = /^(\S+) (\S+)(?: (.*))?$/s.exec(
    line.replace("{pi}", "/v1/workspaces/coder"),
  );
  const socket = connect(Number(new URL(url).port), "127.0.0.1");
  const answer = await new Promise((resolve, reject) => {
    let text = "";
    socket.on("error", reject).on("close", () => resolve(text));
    socket.setEncoding("utf8").on("data", (chunk) => {
      text += chunk;
      // A stream stays open; its first event is enough.
      if (
        /^content-type: text\/event-stream/im.test(text) &&
        /^data: .*\n\n/m.test(text)
      )
        socket.destroy();
    });
    socket.write(
      `${method} ${target} HTTP/1.1\r\nHost: adm\r\n${headers}Connection: close\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  });
  const [head, ...rest] = answer.split("\r\n\r\n");
  const header = (name) =>
    new RegExp(`^${name}: (.*)$`, "im").exec(head)?.[1] ?? "-";
  const raw = rest.join("\r\n\r\n");
  return {
    status: Number(head.split(" ")[1]),
    type: header("content-type"),
    cache: header("cache-control"),
    body: header("transfer-encoding") === "chunked" ? unchunked(raw) : raw,
  };
}

function unchunked(text) {
  let bytes = Buffer.from(text);
  const parts = [];
  for (;;) {
    const end = bytes.indexOf("\r\n");
    const size = Number.parseInt(bytes.subarray(0, end).toString(), 16);
    if (end < 0 || !size) return Buffer.concat(parts).toString();
    parts.push(bytes.subarray(end + 2, end + 2 + size));
    bytes = bytes.subarray(end + 2 + size + 2);
  }
}

/** Errors whole. Of anything else the names: the values are other tests' job. */
function shown({ type, body }) {
  if (type === "text/event-stream") return /^event: .*$/m.exec(body)?.[0] ?? "";
  if (!body) return "";
  const value = JSON.parse(body);
  if (value.error?.code) return JSON.stringify(value);
  return Array.isArray(value)
    ? "[]"
    : `{${Object.keys(value).sort().join(" ")}}`;
}

async function started(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-runner-routes-"));
  const tokenFile = join(directory, "token");
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const runner = await startRunner(join(directory, "state"), {}, { tokenFile });
  t.after(() => runner.stop());
  return runner;
}

const line = (answer) =>
  `  ${answer.status} ${answer.type} ${answer.cache} ${shown(answer)}`.trimEnd();

test(
  "every route of the runner answers as recorded",
  { timeout: 120_000 },
  async (t) => {
    const runner = await started(t);
    const lines = [];
    for (const request of requests)
      lines.push(request, line(await ask(runner.url, request)));
    const answers = `${lines.join("\n")}\n`;
    if (process.env.ADM_RECORD_CONTRACT) await writeFile(recorded, answers);
    assert.equal(answers, await readFile(recorded, "utf8"));
  },
);

// Only these four take no token: the probes, and the two that the
// NetworkPolicy guards.
const open = (request) =>
  /^GET (\/ready|(\/v1\/\S+|http:\/\/\S+)?\/health)$/.test(request) ||
  /^GET \/v1\/workspaces\/[^/]+\/runtime-status$/.test(request) ||
  /^POST \/v1\/workspaces\/[^/]+\/claude-login$/.test(request);

test(
  "every other route wants the token, and says nothing about it",
  { timeout: 120_000 },
  async (t) => {
    const runner = await started(t);
    for (const request of requests.map((r) =>
      r.replace("{pi}", "/v1/workspaces/coder"),
    ))
      for (const headers of [
        "",
        "Authorization: Bearer made-up-wrong\r\n",
        `Authorization: Basic ${TOKEN}\r\n`,
      ]) {
        const answer = await ask(runner.url, request, headers);
        if (open(request)) assert.notEqual(answer.status, 401, request);
        else if (request.startsWith("HEAD"))
          assert.equal(answer.status, 401, request);
        else
          assert.equal(
            `${answer.status} ${answer.body}`,
            '401 {"error":{"code":"UNAUTHORIZED","message":"A valid workspace runtime bearer token is required"}}',
            request,
          );
      }
    assert.doesNotMatch(runner.errors, /made-up/);
  },
);

test("a browser is refused before anything else, also on open routes", async (t) => {
  const runner = await started(t);
  for (const request of [
    "GET /health",
    "GET /nothing",
    "GET {pi}/runtime-status",
    "GET {pi}",
  ])
    assert.match(
      line(
        await ask(runner.url, request, "Origin: https://elsewhere.invalid\r\n"),
      ),
      /^  403 application\/json no-store \{"error":\{"code":"ORIGIN_FORBIDDEN"/,
      request,
    );
});

test("a request that is no URL is an unknown endpoint, not a failure of the runner", async (t) => {
  const runner = await started(t);
  assert.equal(
    line(await ask(runner.url, "GET //")),
    '  404 application/json no-store {"error":{"code":"NOT_FOUND","message":"Unknown endpoint"}}',
  );
  assert.equal((await ask(runner.url, "GET //", "")).status, 401);
});
