import "./host-environment.ts";
// What every server of the runner answers to a request body it can't take (ADM-169).
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { startRunner } from "./http-fixture.mjs";

const KiB = 1024;
const id = "http-body-workspace";
const missing = (code, message) => ({ status: 400, code, message });

// `empty`, `list` and `nothing` (null) say what the route itself then answers.
const readers = [
  {
    name: "provider-auth",
    path: "/v1/provider-auth/logout",
    limit: 64 * KiB,
    code: "PROVIDER_AUTH_ERROR",
    says: (text) =>
      `provider-auth: POST /v1/provider-auth/logout failed (${text})`,
    empty: missing(
      "PROVIDER_AUTH_ERROR",
      /failed \(request body must be JSON\)/,
    ),
    list: missing("INVALID_REQUEST", /^provider is required$/),
    nothing: "PROVIDER_AUTH_ERROR",
  },
  {
    name: "the shared agents file",
    method: "PUT",
    path: "/v1/agents-file",
    limit: 257 * KiB,
    code: "INVALID_AGENTS_FILE",
    tooLarge: "shared agents file is limited to 256 KiB",
    empty: missing("INVALID_AGENTS_FILE", /^content must be text$/),
    list: missing("INVALID_AGENTS_FILE", /^content must be text$/),
    nothing: "AGENTS_FILE_ERROR",
  },
  {
    name: "connectors",
    path: "/v1/runtime/connectors/token",
    limit: 64 * KiB,
    code: "INVALID_REQUEST",
    empty: missing("INVALID_REQUEST", /^name is required$/),
    list: missing("INVALID_REQUEST", /^name is required$/),
    nothing: "CONNECTOR_ERROR",
  },
  {
    name: "GitHub",
    path: "/v1/repos/logout",
    limit: 4 * KiB,
    code: "INVALID_REQUEST",
    empty: missing("INVALID_REQUEST", /^only the github repository provider/),
    list: missing("INVALID_REQUEST", /^only the github repository provider/),
    nothing: "GITHUB_ERROR",
  },
  {
    name: "Infisical",
    path: "/v1/infisical/login",
    limit: 4 * KiB,
    code: "INVALID_REQUEST",
    empty: missing("INVALID_REQUEST", /^clientId is required$/),
    list: missing("INVALID_REQUEST", /^clientId is required$/),
    nothing: "INFISICAL_ERROR",
  },
];

/** Sends the parts one by one, and with `hold` never ends the request. */
async function send(url, { method = "POST", parts, hold = false }) {
  const request = httpRequest(url, {
    method,
    agent: false,
    headers: { "content-type": "application/json" },
  });
  const answered = once(request, "response");
  for (const [index, part] of parts.entries()) {
    if (index) await new Promise((resolve) => setTimeout(resolve, 50));
    request.write(part);
  }
  if (!hold) request.end();
  const [response] = await answered;
  let text = "";
  for await (const chunk of response.setEncoding("utf8")) text += chunk;
  request.on("error", () => {}).destroy();
  assert.equal(response.headers["content-type"], "application/json");
  return { status: response.statusCode, body: JSON.parse(text) };
}

/** A JSON object of exactly this many bytes. */
const bodyOf = (bytes) => `{"pad":"${"x".repeat(bytes - 10)}"}`;

test("every reader of provider-auth refuses a body it can't take", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-http-body-"));
  const logs = [];
  const authority = await createProviderAuthAuthority({
    authPath: join(directory, "auth.json"),
    log: (line) => logs.push(line),
  });
  t.after(() => authority.close());
  authority.server.listen(0, "127.0.0.1");
  await once(authority.server, "listening");
  const origin = `http://127.0.0.1:${authority.server.address().port}`;

  for (const reader of readers) {
    const says = reader.says ?? ((text) => text);
    const ask = (parts, options) =>
      send(origin + reader.path, { method: reader.method, parts, ...options });

    await t.test(
      `${reader.name}: one byte too many is 413 while the client still sends`,
      async () => {
        assert.deepEqual(
          await ask([bodyOf(reader.limit + 1)], { hold: true }),
          {
            status: 413,
            body: {
              error: {
                code: reader.code,
                message: reader.tooLarge ?? says("request body too large"),
              },
            },
          },
        );
        const fits = await ask([bodyOf(reader.limit)]);
        assert.equal(fits.status, 400);
        assert.doesNotMatch(fits.body.error.message, /too large|limited/);
      },
    );

    await t.test(
      `${reader.name}: malformed JSON is 400 and never quoted`,
      async () => {
        logs.length = 0;
        assert.deepEqual(await ask(['{"token":"hunter2" oops']), {
          status: 400,
          body: {
            error: {
              code: reader.code,
              message: says("request body must be JSON"),
            },
          },
        });
        assert.doesNotMatch(logs.join("\n"), /hunter2|oops/);
      },
    );

    await t.test(
      `${reader.name}: an empty body and JSON that is no object`,
      async () => {
        for (const [body, expected] of [
          ["", reader.empty],
          ["[]", reader.list],
        ]) {
          const answer = await ask([body]);
          assert.equal(answer.status, expected.status);
          assert.equal(answer.body.error.code, expected.code);
          assert.match(answer.body.error.message, expected.message);
        }
        const nothing = await ask(["null"]);
        assert.equal(nothing.status, 400);
        assert.equal(nothing.body.error.code, reader.nothing);
        assert.match(
          nothing.body.error.message,
          /request body must be a JSON object/,
        );
      },
    );
  }

  await t.test(
    "a character split across two chunks arrives whole",
    async () => {
      const body = Buffer.from(
        JSON.stringify({ content: "déjà vu 🦀", baseRevision: 0 }),
      );
      const middle = body.indexOf("🦀") + 2;
      const saved = await send(`${origin}/v1/agents-file`, {
        method: "PUT",
        parts: [body.subarray(0, middle), body.subarray(middle)],
      });
      assert.equal(saved.body.content, "déjà vu 🦀");
    },
  );
});

test("the workspace runner refuses a body it can't take, and keeps every character of one it can", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-http-body-runner-"));
  const runner = await startRunner(directory);
  t.after(() => runner.stop());
  const workspace = `${runner.url}/v1/workspaces/${id}`;
  const created = await runner.request(`/v1/workspaces/${id}`, "PUT", {
    id,
    name: "http-body",
    role: "coding",
    environment: "local",
    localRoot: join(directory, "repo"),
    model: { provider: "faux", id: "faux-1" },
  });
  assert.equal(created.status, 200);

  for (const [action, limit] of [
    ["abort", 1024 * KiB],
    ["input", 6 * 1024 * KiB],
    ["import", 9 * 1024 * KiB],
  ])
    await t.test(`${action} takes ${limit / KiB} KiB`, async () => {
      assert.deepEqual(
        await send(`${workspace}/${action}`, {
          parts: [bodyOf(limit + 1)],
          hold: true,
        }),
        {
          status: 413,
          body: {
            error: {
              code: "BODY_TOO_LARGE",
              message: "Request body exceeds the route limit",
            },
          },
        },
      );
      const fits = await send(`${workspace}/${action}`, {
        parts: [bodyOf(limit)],
      });
      assert.notEqual(fits.status, 413);
    });

  await t.test("malformed JSON", async () => {
    assert.deepEqual(await send(`${workspace}/input`, { parts: ["{oops"] }), {
      status: 400,
      body: {
        error: { code: "INVALID_JSON", message: "Request body must be JSON" },
      },
    });
  });

  await t.test(
    "a prompt whose characters are split across chunks",
    async () => {
      const message = "Crème brûlée, 日本語 🦀";
      const body = Buffer.from(JSON.stringify({ message }));
      // Every byte in a chunk of its own would take a second; these cut three characters.
      const cuts = ["è", "日", "🦀"].map(
        (character) => body.indexOf(character) + 1,
      );
      const parts = [0, ...cuts].map((start, index) =>
        body.subarray(start, cuts[index]),
      );
      const sent = await send(`${workspace}/input`, { parts });
      assert.equal(sent.status, 202);
      const history = await runner.request(
        `/v1/workspaces/${id}/history?limit=100`,
      );
      const user = history.body.events.find(({ kind }) => kind === "user");
      assert.match(JSON.stringify(user.data), new RegExp(message));
    },
  );
});

test("only http-body.ts reads a request's body", async () => {
  const source = new URL("../src/", import.meta.url);
  const reads = [
    /for await \([^)]*\bof (request|req|incoming)\b/,
    /\b(request|req|incoming)\s*\.\s*(on|once|addListener)\(\s*["'`](data|readable|end)\b/,
    /\b(request|req|incoming)\s*\.\s*(read|pipe|iterator|setEncoding|toArray|json|text|arrayBuffer|bytes|formData|blob)\(/,
    /stream\/consumers/,
  ];
  // The guard itself finds what it is there for.
  const reader = await readFile(new URL("http-body.ts", source), "utf8");
  assert.ok(reads.some((pattern) => pattern.test(reader)));
  for (const file of await readdir(source)) {
    if (!file.endsWith(".ts") || file === "http-body.ts") continue;
    const text = await readFile(new URL(file, source), "utf8");
    for (const pattern of reads)
      assert.doesNotMatch(
        text,
        pattern,
        `${file} reads a request's body itself; use jsonBodyReader from http-body.ts`,
      );
  }
});
