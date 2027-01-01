// Each model request of an agent reaches the lifecycle once, with its tokens
// (ADM-373). Real runner, adm-claude and claude; the fake Anthropic API gives
// each answer the ID that Claude names it by. What the lifecycle keeps and
// `adm usage --by` shows is in tests/lifecycle/token_use.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { claudePod, until } from "./claude-pod.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

/** In everything an agent is told or answers here; it may leave nowhere. */
const SECRET = "PRIVATE-WORDS";
const FIELDS = "at cacheRead cacheWrite id input kind model output".split(" ");

/** A directory, a server and a lifecycle; `stops` run last first. */
async function pod(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-token-use-"));
  const stops = [() => rm(directory, { recursive: true, maxRetries: 10 })];
  t.after(async () => {
    for (const stop of stops.reverse()) await stop();
  });
  const listen = async (server) => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    stops.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    return `http://127.0.0.1:${server.address().port}`;
  };
  const authorityUrl = await listen(
    createServer((request, response) => {
      const json = { "content-type": "application/json" };
      if (request.url === "/v1/runtime/claude/credentials")
        return response.writeHead(200, json).end(
          JSON.stringify({
            accessToken: "sk-ant-oat01-fixture",
            expiresAt: Date.now() + 8 * 3600_000,
            scopes: [
              "user:inference",
              "user:profile",
              "user:sessions:claude_code",
            ],
            subscriptionType: "max",
            oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
          }),
        );
      if (request.url === "/v1/runtime/connectors/catalog")
        return response.writeHead(200, json).end("[]");
      response.writeHead(404, json).end("{}");
    }),
  );
  const lifecycle = await startPodLifecycle({ authorityUrl });
  stops.push(() => lifecycle.close());
  /** The requests the lifecycle took, by ID; `sent` counts how often. */
  const taken = () => {
    const requests = new Map();
    for (const report of lifecycle.tokenReports)
      if (report.status === 200)
        for (const request of report.requests)
          requests.set(request.id, {
            ...request,
            sent: (requests.get(request.id)?.sent ?? 0) + 1,
          });
    return requests;
  };
  const allTaken = (ids, what) =>
    until(() => ids().every((id) => taken().has(id)), what).catch((error) => {
      console.log("Missing:", what, {
        wanted: ids(),
        taken: [...taken().keys()],
      });
      throw error;
    });
  return { directory, stops, listen, authorityUrl, lifecycle, taken, allTaken };
}

function onlyCounts(lifecycle, ...runners) {
  for (const { requests } of lifecycle.tokenReports)
    for (const request of requests)
      assert.deepEqual(Object.keys(request).sort(), FIELDS);
  const said =
    JSON.stringify(lifecycle.tokenReports) +
    runners.map(({ errors }) => errors).join("");
  for (const text of [SECRET, "acct", "@", "sk-ant"])
    assert.ok(!said.includes(text), `${text} left the workspace`);
}

test(
  "Claude's requests count once: from its history, live, interrupted, compacted, cleared and killed",
  { skip, timeout: 180_000 },
  async (t) => {
    const { directory, stops, listen, authorityUrl, lifecycle, ...pods } =
      await pod(t);
    const { taken, allTaken } = pods;
    const root = join(directory, "claude-pod");
    const checkout = join(root, "checkout");
    const state = join(root, "state");
    const projects = join(state, "config", "projects");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(root, "tmux"));

    // --- What was there before this release
    const line = (requestId, output, more = {}) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-23T10:00:00.000Z",
        requestId,
        ...more,
        message: {
          id: `msg_${requestId}`,
          model: "claude-opus-5-6",
          content: [{ type: "text", text: SECRET }],
          usage: {
            input_tokens: 2,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 4000,
            output_tokens: output,
          },
          ...more.message,
        },
      }) + "\n";
    const old = join(projects, "-old", "session.jsonl");
    const subagent = join(
      projects,
      "-old",
      "session",
      "subagents",
      "agent-1.jsonl",
    );
    await mkdir(dirname(subagent), { recursive: true });
    const synthetic = { message: { model: "<synthetic>" } };
    await appendFile(
      old,
      JSON.stringify({ type: "user", message: { content: SECRET } }) +
        "\n" +
        // One answer of three blocks; the last line has the final count.
        line("req_old_1", 9) +
        line("req_old_1", 9) +
        line("req_old_1", 50) +
        line("req_error", 1, synthetic) +
        "{ cut off\n" +
        // Many, so that they need more than one batch.
        Array.from({ length: 1200 }, (_, n) => line(`req_many_${n}`, 1)).join(
          "",
        ) +
        // Still being written.
        line("req_later", 7).slice(0, -20),
    );
    await appendFile(subagent, line("req_old_sub", 5, { isSidechain: true }));

    lifecycle.tokenUseStatus = 503;
    const start = () =>
      startPodRunner(directory, lifecycle, {
        id: "claude",
        name: "claude",
        role: "coding",
        harness: "claude",
        cwd: checkout,
        env: { ADM_CLAUDE_STATE: state, TMUX_TMPDIR: join(root, "tmux") },
      });
    let runner = await start();
    const first = runner;
    stops.push(() => runner.stop());
    await until(() => lifecycle.tokenReports.length, "a report");
    assert.ok(lifecycle.tokenReports[0].requests.length <= 500, "in batches");
    assert.equal((await runner.request("/runtime-status")).status, 200);
    lifecycle.tokenUseStatus = 200;
    // The next lease renewal sends what the lifecycle missed.
    await allTaken(
      () => ["req_old_1", "req_old_sub", "req_many_0", "req_many_1199"],
      "the history",
    );
    const history = taken();
    assert.equal(history.size, 1202, "nothing for errors or a cut-off line");
    const { sent, ...whole } = history.get("req_old_1");
    assert.deepEqual(whole, {
      id: "req_old_1",
      at: Date.parse("2026-12-23T10:00:00.000Z"),
      model: "claude-opus-5-6",
      kind: "main",
      input: 2,
      cacheWrite: 300,
      cacheRead: 4000,
      output: 50,
    });
    assert.equal(sent, 1);
    assert.equal(history.get("req_old_sub").kind, "subagent");
    await appendFile(old, line("req_later", 7).slice(-20));
    await allTaken(() => ["req_later"], "the line that was still written");

    // --- Live
    const api = startTuiFake();
    const issued = [];
    const apiUrl = await listen(
      createServer((request, response) => {
        if (
          request.url.startsWith("/v1/messages") &&
          !request.url.includes("count_tokens")
        ) {
          issued.push(`req_live_${issued.length}`);
          response.setHeader("request-id", issued.at(-1));
        }
        api.server.emit("request", request, response);
      }),
    );
    const claude = await claudePod({
      root,
      apiPort: new URL(apiUrl).port,
      env: {
        ADM_LIFECYCLE_URL: authorityUrl,
        ADM_LIFECYCLE_TOKEN_FILE: runner.tokenFile,
        ADM_WORKSPACE_CONFIG: runner.workspaceConfig,
        ADM_CLAUDE_STATE: state,
      },
    });
    stops.push(() => claude.stop());
    const turn = async (text) => {
      const before = issued.length;
      await claude.prompt(text);
      await until(() => issued.length > before, `a request for ${text}`);
      await claude.idle();
    };
    await claude.admClaude(["start", "--task"], `FIRST JOB ${SECRET}`);
    await claude.requestWith("FIRST JOB", "the first prompt");
    await claude.idle();
    await turn(`carry on ${SECRET}`);

    await claude.prompt("please HOLD this");
    await claude.requestWith("please HOLD", "the prompt that hangs");
    // Claude shows no unfinished line, so nothing says that the answer began.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await claude.tmux("send-keys", "-t", "=claude:", "Escape");
    await claude.idle();
    await turn("/compact");
    await turn("after the compaction");
    await claude.prompt("/clear");
    await turn("in a new chat");
    // Every request the API answered, helpers too, and no other.
    await allTaken(() => issued, "all live requests");
    const live = () => [...taken().keys()].filter((id) => /_live_/.test(id));
    assert.deepEqual(live().sort(), [...issued].sort());
    const kinds = new Set(issued.map((id) => taken().get(id).kind));
    assert.ok(kinds.has("main") && kinds.has("helper"), [...kinds].join());

    // --- Its telemetry alone, and only its own
    const { url, key } = JSON.parse(
      await readFile(join(state, "telemetry.json"), "utf8"),
    );
    const event = (id, name, more) => ({
      attributes: Object.entries({
        "event.name": name,
        "event.timestamp": "2026-12-28T10:00:00.000Z",
        "user.email": "someone@example.com",
        "user.account_uuid": "acct",
        prompt: SECRET,
        model: "claude-opus-5-6[1m]",
        request_id: id,
        query_source: "agent:builtin:general-purpose",
        ...more,
      })
        .map(([name, stringValue]) => ({ key: name, value: { stringValue } }))
        .concat(
          Object.entries({
            input_tokens: 2,
            cache_creation_tokens: 300,
            cache_read_tokens: 4000,
            output_tokens: 80,
          }).map(([name, intValue]) => ({ key: name, value: { intValue } })),
        ),
    });
    const send = (authorization) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body: JSON.stringify({
          resourceLogs: [
            {
              scopeLogs: [
                {
                  logRecords: [
                    // Found in the transcript too, with a lower count.
                    event("req_old_sub", "api_request"),
                    event("req_event_sub", "api_request"),
                    event("req_event_sub", "api_request"),
                    event("req_other", "user_prompt"),
                    event("", "api_request"),
                  ],
                },
              ],
            },
          ],
        }),
      });
    assert.equal((await send("Bearer wrong")).status, 401);
    assert.equal((await send(`Bearer ${key}`)).status, 200);
    await until(() => taken().get("req_old_sub").output === 80, "the higher");
    await allTaken(() => ["req_event_sub"], "the subagent's request");
    assert.equal(taken().get("req_old_sub").sent, 2);
    assert.equal(taken().get("req_event_sub").sent, 1);
    assert.equal(taken().get("req_event_sub").model, "claude-opus-5-6");
    assert.equal(taken().get("req_event_sub").kind, "subagent");
    assert.ok(!taken().has("req_other"));

    // --- Its Pod dies right after an answer, whose event is lost
    const before = taken();
    await rm(join(state, "telemetry.json"));
    const reboot = async () => {
      // The killed Claude's own record still says idle.
      await rm(join(state, "config", "sessions"), { recursive: true });
      await claude.admClaude(["boot"]);
      await claude.idle();
    };
    await claude.crash();
    await reboot();
    await turn("one more thing");
    const lost = issued.at(-1);
    // Claude is idle before it has written its answer down. Killed in between,
    // it leaves the request nowhere.
    await until(async () => {
      for (const file of await readdir(projects, { recursive: true })) {
        if (!file.endsWith(".jsonl")) continue;
        const lines = (await readFile(join(projects, file), "utf8")).split(
          "\n",
        );
        lines.pop(); // Still being written.
        if (lines.some((line) => line.includes(`"requestId":"${lost}"`)))
          return true;
      }
    }, `Claude never wrote the transcript line of ${lost}`);
    await claude.crash();
    await runner.stop();
    runner = await start();
    await allTaken(() => [lost], "the request only the transcript has");
    await reboot();
    await turn("and after the restart");
    await allTaken(() => [issued.at(-1)], "live again");
    for (const [id, { sent }] of before)
      assert.equal(taken().get(id).sent, sent, `${id} is not sent again`);
    onlyCounts(lifecycle, first, runner);
  },
);

test(
  "a Pi agent's requests and compaction count once, and a lifecycle that doesn't know the route stops nothing",
  { timeout: 120_000 },
  async (t) => {
    const { directory, stops, lifecycle, taken, allTaken } = await pod(t);
    lifecycle.tokenUseStatus = 404;
    const start = () =>
      startPodRunner(directory, lifecycle, {
        id: "pi",
        name: "pi",
        role: "coding",
      });
    let runner = await start();
    const first = runner;
    stops.push(() => runner.stop());
    let turns = 0;
    const turn = async (more = "") => {
      const answer = `answer ${++turns} ${SECRET}${more}`;
      const accepted = await runner.request("/input", "POST", {
        requestId: `turn-${turns}`,
        message: `/faux ${JSON.stringify({
          calls: [{ tool: "bash", args: { command: "true" } }],
          answer,
        })}`,
      });
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      await runner.event(
        ({ kind, data }) => kind === "assistant" && data.text === answer,
      );
    };
    await turn();
    await turn();
    await until(
      () => runner.errors.includes("token_use_refused"),
      "the refusal in the log",
    );
    assert.equal(
      lifecycle.tokenReports.length,
      1,
      "not asked again with every request",
    );
    await turn();
    assert.equal(
      (await (await fetch(`${runner.url}/health`)).json()).status,
      "ok",
    );

    // After `adm update` the lifecycle takes them, also those from before.
    await runner.stop();
    lifecycle.tokenUseStatus = 200;
    runner = await start();
    await until(() => taken().size === 6, "two requests for each turn");
    const earlier = taken();
    for (const { kind, model, output, ...tokens } of earlier.values()) {
      assert.deepEqual([kind, model], ["main", "faux/faux-1"]);
      assert.ok(
        tokens.input + tokens.cacheRead + tokens.cacheWrite > 0 && output > 0,
      );
    }

    // Pi keeps the last 20,000 tokens or so out of a compaction.
    await turn(" word".repeat(18_000));
    const compact = await runner.request("/compact", "POST", {});
    assert.ok(compact.status < 300, JSON.stringify(compact.body));
    await until(
      () => [...taken().values()].some(({ kind }) => kind === "helper"),
      "the compaction",
    );
    await until(
      async () => (await runner.request("/new", "POST", {})).status < 300,
      "a new chat, once the compaction is over",
    );
    await turn();
    await until(() => taken().size === 11, "the turn in a new chat");

    await runner.stop();
    runner = await start();
    await turn();
    await until(() => taken().size === 13, "the turn after a restart");
    for (const { id, sent } of taken().values())
      assert.equal(sent, 1, `${id} is sent once`);

    // A conversation from before the ledger: its entries have the same counts.
    const kept = [...taken().values()].filter(({ kind }) => kind === "main");
    assert.equal(kept.length, 12);
    await runner.stop();
    for (const suffix of ["", "-wal", "-shm"])
      await rm(
        join(directory, `pi/state/sessions/pi/token-use.sqlite${suffix}`),
        { force: suffix !== "" },
      );
    runner = await start();
    const again = () => kept.map(({ id }) => taken().get(id));
    await until(
      () => again().every(({ sent }) => sent === 2),
      "the requests read from the conversation",
    );
    assert.deepEqual(
      again(),
      kept.map((request) => ({ ...request, sent: 2 })),
    );
    onlyCounts(lifecycle, first, runner);
  },
);
