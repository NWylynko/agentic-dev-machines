// A bot stops, starts and wakes its coding agents (ADM-68). The tools run in
// the real bot MCP server (the same code as a Pi bot's tools); the lifecycle
// side of each operation is covered in tests/lifecycle.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { unusedFixedPort } from "./fixed-port.mjs";
import { startBotLifecycle, startPodRunner } from "./http-fixture.mjs";

const server = new URL("../src/bot-mcp.ts", import.meta.url).pathname;

async function botWithAgent(t, onOperation) {
  const directory = await mkdtemp(join(tmpdir(), "adm-bot-power-"));
  const workspaces = [];
  const port = await unusedFixedPort();
  const lifecycle = await startBotLifecycle(
    join(directory, "management"),
    workspaces,
    { onOperation: (request, receipt) => onOperation?.(request, receipt) },
    t,
  );
  const bot = { id: "boss", name: "boss", role: "bot", phase: "ready" };
  const token = await lifecycle.addWorkspace(bot, "token-boss");
  const config = join(directory, "bot.json");
  await writeFile(
    config,
    JSON.stringify({ ...bot, environment: "pod", localRoot: directory }),
  );
  const target = await startPodRunner(directory, lifecycle, {
    id: "alpha",
    name: "albatross",
    role: "coding",
    host: "127.0.0.2",
    port,
    podUid: "22222222-2222-4222-8222-222222222222",
  });
  const child = spawn(process.execPath, [server], {
    env: {
      PATH: process.env.PATH,
      ADM_LIFECYCLE_URL: lifecycle.url,
      ADM_LIFECYCLE_TOKEN_FILE: token,
      ADM_RUNTIME_PORT: String(port),
      ADM_WORKSPACE_CONFIG: config,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(async () => {
    child.kill();
    await target.runner.stop();
    await lifecycle.close();
  });
  const replies = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
  });
  let next = 0;
  const rpc = (method, params) => {
    const id = ++next;
    const reply = new Promise((resolve) => replies.set(id, resolve));
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
    );
    return reply;
  };
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
  );
  const agent = workspaces.find((workspace) => workspace.id === "alpha");
  return {
    agent,
    target,
    operations: () =>
      [...lifecycle.operations.values()].map(({ request }) => {
        const { operationId, ...rest } = request;
        assert.ok(operationId);
        return rest;
      }),
    async call(name, args) {
      const { result, error } = await rpc("tools/call", {
        name,
        arguments: args,
      });
      assert.equal(error, undefined, JSON.stringify(error));
      const text = result.content[0].text;
      return result.isError ? { error: text } : JSON.parse(text);
    },
    prompts: async () =>
      (
        await target.runner.request(
          "/v1/workspaces/alpha/history?limit=100",
          "GET",
          undefined,
          undefined,
          target.token,
        )
      ).body.events
        .filter((event) => event.kind === "user")
        .map((event) => event.data.text),
  };
}

const stopped = (agent, phase = "stopped") => {
  agent.phase = phase;
  agent.stopped_at = 1_766_400_000;
  agent.waiting_prompts = 1;
  agent.runtime_status = { ready: false, activity: { status: phase } };
};
const running = (agent) => {
  agent.phase = "ready";
  delete agent.stopped_at;
  delete agent.waiting_prompts;
  agent.runtime_status = {
    ready: true,
    podIP: "127.0.0.2",
    activity: { status: "idle" },
  };
};

test(
  "a bot stops and starts an agent, looks at a stopped one without waking it, and wakes it with a prompt or an action",
  { timeout: 60_000 },
  async (t) => {
    let agent;
    const c = await botWithAgent(t, (request, receipt) => {
      if (request.kind !== "start" || request.prompt) return;
      running(agent);
      receipt.status = "completed";
    });
    agent = c.agent;
    await c.call("promptAgent", { agentId: "alpha", message: "Before." });

    const stop = await c.call("stopAgent", { agentId: "alpha" });
    assert.equal(stop.status, "accepted");
    await c.call("stopAgent", { agentId: "alpha", force: true });
    stopped(agent);

    // Looking at it, or listing it, leaves it stopped.
    const view = await c.call("monitorAgent", { agentId: "alpha" });
    assert.equal(view.status, "stopped");
    assert.equal(view.stoppedSince, "2025-12-22T10:40:00.000Z");
    assert.equal(view.waitingPrompts, 1);
    assert.match(view.note, /history needs the agent running/);
    const { agents } = await c.call("listAgents", {});
    assert.equal(agents[0].status, "stopped");
    agent.idle_stop = true;
    assert.equal(
      (await c.call("listAgents", {})).agents[0].status,
      "stopped (idle)",
    );
    delete agent.idle_stop;

    // A prompt travels on the start: the lifecycle keeps and delivers it.
    const prompted = await c.call("promptAgent", {
      agentId: "alpha",
      message: "Wake up.",
      whenBusy: "followUp",
    });
    assert.equal(prompted.status, "starting");
    assert.match(prompted.note, /delivered once/);
    stopped(agent, "queued");
    const queued = await c.call("promptAgent", {
      agentId: "alpha",
      message: "And this.",
    });
    assert.equal(queued.status, "queued");

    stopped(agent);
    await c.call("startAgent", { agentId: "alpha" });
    assert.equal(agent.phase, "ready");
    stopped(agent);
    const awake = await c.call("monitorAgent", {
      agentId: "alpha",
      wake: true,
    });
    assert.ok(awake.history.events.length > 0, JSON.stringify(awake));
    stopped(agent);
    const goal = await c.call("saveAgentGoal", {
      agentId: "alpha",
      goal: { description: "Ship it" },
    });
    assert.equal(goal.description, "Ship it");

    const operations = c.operations();
    for (const operation of operations)
      if (operation.prompt) {
        assert.match(operation.prompt.requestId, /^bot:boss:/);
        delete operation.prompt.requestId;
      }
    const on = { workspaceId: "alpha" };
    assert.deepEqual(operations, [
      { kind: "stop", ...on, force: false },
      { kind: "stop", ...on, force: true },
      {
        kind: "start",
        ...on,
        prompt: { message: "Wake up.", whenBusy: "followUp" },
      },
      {
        kind: "start",
        ...on,
        prompt: { message: "And this.", whenBusy: "steer" },
      },
      { kind: "start", ...on },
      { kind: "start", ...on },
      { kind: "start", ...on },
    ]);
    // The tools never typed a waiting prompt into the agent themselves.
    assert.deepEqual(await c.prompts(), ["Before."]);
  },
);

test(
  "an action on a stopped agent says it is queued instead of hanging, and a stopping agent takes no new goal",
  { timeout: 60_000 },
  async (t) => {
    const c = await botWithAgent(t, (request, receipt) => {
      receipt.status = request.kind === "start" ? "queued" : "running";
    });
    const goal = await c.call("saveAgentGoal", {
      agentId: "alpha",
      goal: { description: "Finish the ticket" },
    });
    c.agent.phase = "stopping";
    for (const [tool, args] of [
      ["saveAgentGoal", { goal: { description: "More work" } }],
      ["saveAgentLoop", { loop: { prompt: "again", intervalMs: 60_000 } }],
    ]) {
      const refused = await c.call(tool, { agentId: "alpha", ...args });
      assert.match(refused.error, /HTTP 409: The workspace is stopping/);
    }
    // Ending the goal is what lets the stop finish.
    const ended = await c.call("saveAgentGoal", {
      agentId: "alpha",
      goal: { id: goal.id, status: "completed" },
    });
    assert.equal(ended.status, "completed");

    // Going down only because it was idle: a prompt travels on a start, which
    // cancels that stop (ADM-198).
    c.agent.idle_stop = true;
    const view = await c.call("monitorAgent", { agentId: "alpha" });
    assert.equal(view.status, "stopping", JSON.stringify(view));
    const prompted = await c.call("promptAgent", {
      agentId: "alpha",
      message: "One more thing.",
    });
    assert.equal(prompted.error, undefined);
    assert.equal(c.operations().at(-1).prompt.message, "One more thing.");
    delete c.agent.idle_stop;

    c.agent.phase = "ready";
    const listed = async () =>
      (await c.call("listAgents", {})).agents.find(({ id }) => id === "alpha");
    c.agent.runtime_status.idle = { forSeconds: 600, stopsAfterSeconds: 7200 };
    assert.equal((await listed()).idleSeconds, 600);
    c.agent.runtime_status.activity = { status: "needs_model" };
    assert.equal((await listed()).idleSeconds, 600);
    assert.equal((await listed()).status, "needs_model");
    c.agent.runtime_status.activity = { status: "running" };
    assert.equal((await listed()).idleSeconds, undefined);
    assert.equal((await listed()).waitsFor, undefined);
    // Its turn is over, and a background command runs on (ADM-307).
    const waitsFor = { kind: "command", seconds: 2040, commands: ["ci"] };
    c.agent.runtime_status.waitsFor = waitsFor;
    assert.deepEqual((await listed()).waitsFor, waitsFor);
    assert.equal((await listed()).status, "running");
    delete c.agent.runtime_status.waitsFor;
    c.agent.runtime_status.activity = { status: "idle" };
    c.agent.runtime_status.idle = { forSeconds: 0, blockedBy: ["a server"] };
    assert.deepEqual((await listed()).notIdleBecause, ["a server"]);
    assert.equal((await listed()).idleSeconds, undefined);

    stopped(c.agent);
    const abort = await c.call("abortAgent", { agentId: "alpha" });
    assert.match(
      abort.error,
      /albatross was stopped and now waits in the queue/,
    );
  },
);

/** What the lifecycle reports of every agent when it couldn't list the Pods (ADM-315). */
const POD_LIST_FAILED =
  "Kubernetes did not list the workspace Pods, so no agent was asked for its status: kubectl get pods: gave no answer within 5 s";

test(
  "a failed Pod list is named as the reason an agent wasn't reached, and only a harmless repeat is called safe (ADM-317)",
  { timeout: 60_000 },
  async (t) => {
    const c = await botWithAgent(t);
    const agentId = "alpha";
    await c.call("promptAgent", { agentId, message: "Before." });
    c.agent.runtime_status = {
      error: POD_LIST_FAILED,
      activity: { status: "unavailable", error: POD_LIST_FAILED },
      selectedModel: null,
    };
    const refusals = {};
    for (const [tool, args] of [
      ["monitorAgent", {}],
      ["abortAgent", {}],
      ["promptAgent", { message: "After." }],
      ["saveAgentGoal", { goal: { description: "Ship it" } }],
      ["saveAgentLoop", { loop: { prompt: "again", intervalMs: 60_000 } }],
    ]) {
      const { error } = await c.call(tool, { agentId, ...args });
      assert.ok(error?.includes(POD_LIST_FAILED), `${tool}: ${error}`);
      assert.match(error, /albatross/, tool);
      assert.doesNotMatch(error, /no routable Pod IP/, tool);
      refusals[tool] = error;
    }
    for (const tool of ["monitorAgent", "abortAgent"])
      assert.match(refusals[tool], /Trying again is safe\.$/);
    // A second call is a new request to the agent, which can't tell it from the first.
    for (const tool of ["promptAgent", "saveAgentGoal", "saveAgentLoop"])
      assert.match(
        refusals[tool],
        /This try sent it nothing\. .*If an earlier try may have arrived, look with monitorAgent first/,
      );

    // One that waits for the node with its files has a Pod there, which can't
    // answer (ADM-295).
    const waits = "waiting for node n3, which holds its files";
    c.agent.runtime_status = {
      podPhase: "Running",
      podIP: "192.0.2.1",
      ready: false,
      waitsForNodes: ["n3"],
      activity: { status: "unavailable", error: waits },
    };
    const waiting = await c.call("promptAgent", { agentId, message: "After." });
    assert.ok(waiting.error?.includes(waits), waiting.error);

    // An agent whose Pod really is missing is still told apart.
    c.agent.runtime_status = {
      podPhase: "Missing",
      ready: false,
      activity: { status: "unavailable", error: "workspace Pod is missing" },
    };
    const missing = await c.call("monitorAgent", { agentId });
    assert.match(missing.error, /no routable Pod IP/);

    running(c.agent);
    assert.deepEqual(await c.prompts(), ["Before."]);
    await c.call("promptAgent", { agentId, message: "After." });
    // It joins the history when the turn of "Before." ends, if that still runs.
    let prompts = await c.prompts();
    while (prompts.length < 2) prompts = await c.prompts();
    assert.deepEqual(prompts, ["Before.", "After."]);
  },
);
