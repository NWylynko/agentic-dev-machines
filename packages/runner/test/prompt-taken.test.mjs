// The runner tells the lifecycle that its agent took a prompt, which clears an
// earlier refused one from adm list (ADM-322). What the lifecycle makes of it
// is covered in tests/lifecycle/refused_prompt.rs.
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
  const directory = await mkdtemp(join(tmpdir(), "adm-prompt-taken-"));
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
  const reports = (count) =>
    until(
      () => lifecycle.promptsTaken.length >= count && lifecycle.promptsTaken,
      `${count} reports of a taken prompt`,
    );
  return { directory, stops, listen, authorityUrl, lifecycle, reports };
}

test(
  "a Pi agent's taken prompt is reported once, only when there is a refusal to clear, and never depends on the report",
  { timeout: 90_000 },
  async (t) => {
    const { directory, stops, lifecycle, reports } = await pod(t);
    const runner = await startPodRunner(directory, lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
    });
    stops.push(() => runner.stop());
    let seen = 0;
    const prompt = async (name) => {
      const message = `/faux ${JSON.stringify({ calls: [], answer: `answer ${name}` })}`;
      const taken = await runner.request("/input", "POST", {
        requestId: name,
        message,
      });
      assert.equal(taken.status, 202, JSON.stringify(taken.body));
      const { seq } = await runner.event(
        ({ kind, data }) =>
          kind === "assistant" && data.text === `answer ${name}`,
        seen,
      );
      seen = seq;
    };

    await prompt("nothing-to-clear");
    lifecycle.refusedPrompt = 7;
    // Not taken, so not reported.
    const refused = await runner.request("/input", "POST", { message: " " });
    assert.equal(refused.status, 400);
    await prompt("clears");
    const [report, ...more] = await reports(1);
    assert.deepEqual(more, []);
    assert.equal(report.refusedPrompt, 7);
    assert.equal(report.fencingToken, 1);
    assert.deepEqual(Object.keys(report).sort(), [
      "fencingToken",
      "holder",
      "refusedPrompt",
      "sourceId",
    ]);

    // The lifecycle doesn't answer: the prompt is taken and answered anyway.
    let answer;
    lifecycle.promptTakenStatus = new Promise((resolve) => (answer = resolve));
    await prompt("unanswered");
    await reports(2);
    // One from before doesn't know the route.
    answer(404);
    await until(
      () => runner.errors.includes("prompt_taken_report_failed"),
      "the failed report in the log",
    );
    lifecycle.promptTakenStatus = 503;
    await prompt("unavailable");
    await reports(3);
    lifecycle.promptTakenStatus = 200;
    lifecycle.refusedPrompt = undefined;
    await prompt("still-running");

    assert.equal(lifecycle.promptsTaken.length, 3, "none was sent again");
    const { body } = await runner.request("/history?after=0&limit=100");
    const prompts = body.events.filter(({ kind }) => kind === "user");
    assert.equal(prompts.length, 5, "each prompt ran once");
  },
);

test(
  "a Claude agent's taken prompt is reported, a refused one and one typed by hand are not",
  { skip, timeout: 120_000 },
  async (t) => {
    const { directory, stops, listen, authorityUrl, lifecycle, reports } =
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
    lifecycle.refusedPrompt = 7;
    const input = (message) => runner.request("/input", "POST", { message });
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
    await claude.admClaude(["start", "--task"], "FIRST JOB");
    await claude.requestWith("FIRST JOB", "the first prompt");
    await claude.idle();

    await claude.prompt("please ASK me");
    await until(
      async () => (await runner.request()).body.status === "waiting",
      "Claude's question",
    );
    const refused = await input("not now");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    await claude.tmux("send-keys", "-t", "=claude:", "Escape");
    await claude.idle();
    assert.deepEqual(lifecycle.promptsTaken, []);

    const taken = await input("carry on");
    assert.equal(taken.status, 202, JSON.stringify(taken.body));
    const [report] = await reports(1);
    assert.equal(report.refusedPrompt, 7);
  },
);
