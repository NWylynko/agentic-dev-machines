// A coding agent's runner tells the lifecycle when it starts to work, goes
// idle or waits for an answer (ADM-248, src/activity.ts). What the lifecycle
// makes of it is covered in tests/lifecycle/agent_states.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { claudePod, until } from "./claude-pod.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

/** A directory, a server and a lifecycle; `stops` run last first. */
async function pod(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-activity-"));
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
      const headers = { "content-type": "application/json" };
      if (request.url === "/v1/runtime/claude/credentials")
        return response.writeHead(200, headers).end(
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
        return response.writeHead(200, headers).end("[]");
      response.writeHead(404, headers).end("{}");
    }),
  );
  const lifecycle = await startPodLifecycle({ authorityUrl });
  stops.push(() => lifecycle.close());
  /** The states the lifecycle took, once there are `count` of them. */
  const taken = (count) =>
    until(() => {
      const reports = lifecycle.activityReports.filter(
        ({ status }) => status === 200,
      );
      return reports.length >= count && reports.map(({ state }) => state);
    }, `${count} states reported`).catch((error) => {
      console.log("Reported:", lifecycle.activityReports);
      throw error;
    });
  return { directory, stops, listen, authorityUrl, lifecycle, taken };
}

test(
  "a Pi agent reports each change once, also what happened while the lifecycle was away",
  { timeout: 90_000 },
  async (t) => {
    const { directory, stops, lifecycle, taken } = await pod(t);
    const runner = await startPodRunner(directory, lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
    });
    stops.push(() => runner.stop());
    let turns = 0;
    let seen = 0;
    const turn = async () => {
      const answer = `answer ${++turns}`;
      const call = { tool: "bash", args: { command: "sleep 0.3" } };
      const accepted = await runner.request("/input", "POST", {
        requestId: `turn-${turns}`,
        message: `/faux ${JSON.stringify({ calls: [call], answer })}`,
      });
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      const event = await runner.event(
        ({ kind, data }) => kind === "assistant" && data.text === answer,
        seen,
      );
      seen = event.seq;
    };
    const lived = ["idle", "working", "idle"];
    await taken(1);
    await turn();
    assert.deepEqual(await taken(3), lived);

    lifecycle.activityStatus = 503;
    await turn();
    await until(
      () => lifecycle.activityReports.some(({ status }) => status === 503),
      "a report that found no lifecycle",
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    lifecycle.activityStatus = 200;
    // The next lease renewal sends them, with when they happened.
    lived.push("working", "idle");
    assert.deepEqual(await taken(5), lived);
    const [working, idle] = lifecycle.activityReports.slice(-2);
    assert.ok(idle.agoMs >= 900, `idle ${idle.agoMs} ms ago`);
    assert.ok(working.agoMs >= idle.agoMs + 250, JSON.stringify(working));
    const failed = lifecycle.activityReports.find(
      ({ status }) => status === 503,
    );
    assert.equal(failed.reportId, working.reportId, "sent again as the same");

    // A refusal, as from a lifecycle that doesn't know the route, loses the
    // change and nothing else.
    lifecycle.activityStatus = 404;
    await turn();
    await until(
      () =>
        lifecycle.activityReports.filter(({ status }) => status === 404)
          .length === 2,
      "both changes refused",
    );
    lifecycle.activityStatus = 200;
    await turn();
    lived.push("working", "idle");
    assert.deepEqual(await taken(7), lived);
    assert.equal(runner.errors.split("activity_report_refused").length, 2);
    const ids = lifecycle.activityReports
      .filter(({ status }) => status !== 503)
      .map(({ reportId }) => reportId);
    assert.equal(new Set(ids).size, ids.length);
    for (const report of lifecycle.activityReports)
      assert.deepEqual(
        Object.keys(report).sort(),
        [
          "agoMs",
          "fencingToken",
          "holder",
          "reportId",
          "sourceId",
          "state",
          "status",
        ],
        "only times, states and ids",
      );
  },
);

test("a bot reports no activity", { timeout: 60_000 }, async (t) => {
  const { directory, stops, lifecycle } = await pod(t);
  const runner = await startPodRunner(directory, lifecycle, {
    id: "bot",
    name: "bot",
    role: "bot",
  });
  stops.push(() => runner.stop());
  assert.deepEqual(lifecycle.activityReports, []);
});

test(
  "a Claude agent reports working, waiting for an answer and idle",
  { skip, timeout: 120_000 },
  async (t) => {
    const { directory, stops, listen, authorityUrl, lifecycle, taken } =
      await pod(t);
    const root = join(directory, "claude-pod");
    const checkout = join(root, "checkout");
    const state = join(root, "state");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(root, "tmux"));
    const runner = await startPodRunner(directory, lifecycle, {
      id: "claude",
      name: "claude",
      role: "coding",
      harness: "claude",
      cwd: checkout,
      env: { ADM_CLAUDE_STATE: state, TMUX_TMPDIR: join(root, "tmux") },
    });
    stops.push(() => runner.stop());
    assert.deepEqual(lifecycle.activityReports, [], "Claude is not up yet");
    const api = startTuiFake();
    const claude = await claudePod({
      root,
      apiPort: new URL(await listen(api.server)).port,
      env: {
        ADM_LIFECYCLE_URL: authorityUrl,
        ADM_LIFECYCLE_TOKEN_FILE: runner.tokenFile,
        ADM_WORKSPACE_CONFIG: runner.workspaceConfig,
        ADM_CLAUDE_STATE: state,
      },
    });
    stops.push(() => claude.stop());
    const reported = async (wanted, from = 0) => {
      const states = async () => (await taken(from + 1)).slice(from);
      await until(
        async () => (await states()).at(-1) === wanted,
        `${wanted} reported`,
      );
      return states();
    };
    // A turn that is answered at once can be over before the runner looks at it,
    // so its answer is held until "working" was reported.
    const turn = async (from, start) => {
      const release = claude.holdAnswers();
      await start();
      await reported("working", from);
      release();
    };
    await turn(0, () => claude.admClaude(["start", "--task"], "FIRST JOB"));
    await claude.requestWith("FIRST JOB", "the first prompt");
    await claude.idle();
    // Claude may be seen idle for a moment before it takes the task.
    const first = await reported("idle");
    assert.deepEqual(first.slice(-2), ["working", "idle"]);

    await turn(first.length, () => claude.prompt("please ASK me"));
    assert.deepEqual(await reported("waiting", first.length), [
      "working",
      "waiting",
    ]);
    await claude.tmux("send-keys", "-t", "=claude:", "Escape");
    await reported("idle");
    const before = (await taken(1)).length;
    await turn(before, () => claude.prompt("carry on"));
    await claude.requestWith("carry on", "the next prompt");
    assert.deepEqual((await taken(before + 2)).slice(before), [
      "working",
      "idle",
    ]);
  },
);
