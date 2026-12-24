import "./host-environment.ts";
import assert from "node:assert/strict";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  GUIDE_AGENTS_BOT_NOTE,
  MANAGED_AGENT_NOTE,
} from "../src/manager-messages.ts";
import {
  startRunner,
  startPodRunner,
  startBotLifecycle,
  nextEvent,
} from "./http-fixture.mjs";

test(
  "a bot publishes only explicit messages and has a shell and files in its own folder, also through Code Mode",
  { timeout: 20000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-bot-"));
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const coding = {
      id: "allowed-coder",
      name: "coder",
      role: "coding",
      environment: "local",
      localRoot: join(directory, "repo"),
      model: { provider: "faux", id: "faux-1" },
    };
    const bot = {
      id: "private-bot",
      name: "bot",
      role: "bot",
      environment: "local",
      localRoot: join(directory, "bot"),
      model: { provider: "faux", id: "faux-1" },
    };
    assert.equal(
      (await runner.request("/v1/workspaces/allowed-coder", "PUT", coding))
        .status,
      200,
    );
    const registration = await runner.request(
      "/v1/workspaces/private-bot",
      "PUT",
      bot,
    );
    assert.equal(registration.status, 200);
    assert.ok(registration.body.tools.includes("sendMessage"));
    for (const tool of ["read", "write", "edit", "bash"])
      assert.ok(registration.body.tools.includes(tool), tool);
    const send = {
      calls: [{ tool: "sendMessage", args: { text: "The agent is ready." } }],
      answer: "This private model response must not be published.",
    };
    await runner.request("/v1/workspaces/private-bot/input", "POST", {
      message: "/faux " + JSON.stringify(send),
      requestId: "bot-message",
    });
    const published = await nextEvent(
      runner,
      bot.id,
      (event) =>
        event.kind === "message" && event.data.text === "The agent is ready.",
    );
    assert.equal(published.data.text, "The agent is ready.");
    const shell = {
      calls: [
        {
          tool: "codemode",
          args: { code: 'await tools.bash({command:"touch notes.md"})' },
        },
      ],
      answer: "Private after the shell.",
    };
    await runner.request("/v1/workspaces/private-bot/input", "POST", {
      message: "/faux " + JSON.stringify(shell),
      requestId: "bot-codemode",
    });
    const codeResult = await nextEvent(
      runner,
      bot.id,
      (event) => event.kind === "tool" && event.data.name === "codemode",
      published.seq,
      true,
    );
    assert.equal(codeResult.data.isError, false, JSON.stringify(codeResult));
    await access(join(bot.localRoot, "notes.md"));
    const history = await runner.request(
      "/v1/workspaces/private-bot/history?limit=1000",
    );
    assert.ok(
      history.body.events.every(
        (event) => !["assistant", "tool"].includes(event.kind),
      ),
    );
    assert.equal(
      history.body.events.filter((event) => event.kind === "message").length,
      2,
    );
  },
);

test(
  "a pod bot controls isolated coding runtimes, observes durable operations, and keeps broad discovery after restart",
  { timeout: 45000 },
  async (t) => {
    const directory = await mkdtemp(
      join(tmpdir(), "adm-runner-agent-directory-"),
    );
    const workspaces = [];
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      workspaces,
      {},
      t,
    );
    const botId = "directory-bot";
    const botWorkspace = {
      id: botId,
      name: "bot",
      role: "bot",
      phase: "ready",
      namespace: "fixture-directory-bot",
    };
    const botPod = await startPodRunner(directory, lifecycle, {
      ...botWorkspace,
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
    });
    const targets = new Map();
    async function addTarget(id, name, host) {
      const target = await startPodRunner(directory, lifecycle, {
        id,
        name,
        role: "coding",
        host,
        port,
        podUid:
          id === "alpha"
            ? "22222222-2222-4222-8222-222222222222"
            : "33333333-3333-4333-8333-333333333333",
      });
      targets.set(id, target);
      return target;
    }
    await addTarget("alpha", "project-albatross", "127.0.0.2");
    await addTarget("beta", "project-bee", "127.0.0.3");
    const bot = botPod.runner;
    const targetRunner = (id) => targets.get(id)?.runner;
    t.after(async () => {
      await Promise.all([
        bot.stop(),
        ...[...targets.values()].map(({ runner }) => runner.stop()),
      ]);
      await lifecycle.close();
    });
    const authRequest = async (runner, token, path, method = "GET", body) => {
      const response = await fetch(runner.url + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    let cursor = 0;
    async function call(tool, args, requestId, code = false) {
      const calls = code
        ? [
            {
              tool: "codemode",
              args: {
                code: `return await tools.${tool}(${JSON.stringify(args)})`,
              },
            },
          ]
        : [{ tool, args }];
      const input = await authRequest(
        bot,
        botPod.token,
        `/v1/workspaces/${botId}/input`,
        "POST",
        {
          message:
            "/faux " +
            JSON.stringify({ calls, answer: "Private lifecycle result." }),
          requestId,
        },
      );
      assert.equal(input.status, 202);
      const event = await nextEvent(
        bot,
        botId,
        (value) =>
          value.kind === "tool" &&
          value.data.name === (code ? "codemode" : tool),
        cursor,
        true,
        0,
        botPod.token,
      );
      cursor = event.seq;
      return event.data;
    }
    const listed = JSON.parse((await call("listAgents", {}, "list")).text);
    assert.deepEqual(
      listed.agents.map(({ id, name, harness }) => ({ id, name, harness })),
      [
        { id: "alpha", name: "project-albatross", harness: "pi" },
        { id: "beta", name: "project-bee", harness: "pi" },
      ],
    );
    const codeMode = await call("listAgents", {}, "list-code", true);
    assert.equal(codeMode.isError, false);
    assert.match(codeMode.text, /project-bee/);

    // An agent waiting for a slot shows its estimated place in line (ADM-203).
    workspaces.push({
      id: "gamma",
      name: "project-cat",
      role: "coding",
      phase: "queued",
      runtime_status: {
        ready: false,
        activity: { status: "queued", place: 2, waiting: 5 },
      },
    });
    const queued = JSON.parse(
      (await call("listAgents", {}, "list-queued")).text,
    ).agents.find((agent) => agent.id === "gamma");
    workspaces.pop();
    assert.equal(queued.status, "queued");
    assert.equal(queued.estimatedPlaceInLine, 2);
    assert.equal(queued.waiting, 5);

    const target = targetRunner("alpha");
    const remoteInput = await authRequest(
      target,
      targets.get("alpha").token,
      "/v1/workspaces/alpha/input",
      "POST",
      {
        message:
          "/faux " +
          JSON.stringify({
            calls: [
              {
                tool: "write",
                args: { path: join(directory, "tool.txt"), content: "done" },
              },
            ],
            answer: "written",
          }),
        requestId: "history-with-tool",
      },
    );
    assert.equal(remoteInput.status, 202);
    await nextEvent(
      target,
      "alpha",
      (event) => event.kind === "tool" && event.data.name === "write",
      0,
      true,
      0,
      targets.get("alpha").token,
    );
    const monitored = JSON.parse(
      (
        await call(
          "monitorAgent",
          { agentId: "alpha", after: 0, limit: 2 },
          "monitor",
        )
      ).text,
    );
    assert.equal(monitored.id, "alpha");
    let historyEvents = monitored.history.events;
    let nextAfter = monitored.history.nextAfter;
    while (monitored.history.hasMore) {
      const page = JSON.parse(
        (
          await call(
            "monitorAgent",
            { agentId: "alpha", after: nextAfter, limit: 100 },
            `monitor-${nextAfter}`,
          )
        ).text,
      ).history;
      historyEvents = [...historyEvents, ...page.events];
      nextAfter = page.nextAfter;
      if (!page.hasMore) break;
    }
    assert.ok(
      historyEvents.some(
        (event) => event.kind === "tool" && event.data.name === "write",
      ),
    );

    const prompt = JSON.parse(
      (
        await call(
          "promptAgent",
          { agentId: "alpha", message: "Report your status." },
          "prompt",
        )
      ).text,
    );
    assert.equal(prompt.status, "admitted");
    await nextEvent(
      target,
      "alpha",
      (event) =>
        event.kind === "assistant" &&
        event.data.text.includes("Report your status."),
      0,
      true,
      0,
      targets.get("alpha").token,
    );

    // Catching up reads the newest events, within a character budget.
    const monitor = async (args, requestId) =>
      JSON.parse((await call("monitorAgent", args, requestId)).text);
    const newest = await monitor({ agentId: "alpha", last: 2 }, "last-2");
    assert.equal(newest.history.events.length, 2);
    assert.equal(newest.history.hasEarlier, true);
    assert.equal(newest.history.events.at(-1).kind, "assistant");
    assert.match(
      newest.history.events.at(-1).data.text,
      /Report your status\./,
    );
    const everything = await monitor(
      { agentId: "alpha", last: 1000, maxChars: 1000000 },
      "last-all",
    );
    const budgeted = await monitor(
      { agentId: "alpha", last: 1000, maxChars: 1500 },
      "budget",
    );
    assert.ok(
      JSON.stringify(budgeted.history.events).length <= 1500,
      JSON.stringify(budgeted.history),
    );
    assert.ok(budgeted.history.events.length >= 1);
    assert.deepEqual(
      budgeted.history.events.at(-1).seq,
      everything.history.events.at(-1).seq,
      "the newest event is kept",
    );
    assert.equal(
      budgeted.history.omittedEvents,
      everything.history.events.length - budgeted.history.events.length,
    );
    assert.match(budgeted.history.note, /maxChars/);
    // One event bigger than the budget is cut, not dropped.
    const tiny = await monitor(
      { agentId: "alpha", last: 1, maxChars: 200 },
      "tiny",
    );
    assert.equal(tiny.history.events.length, 1);
    assert.ok(JSON.stringify(tiny.history.events).length <= 200);
    assert.equal(
      tiny.history.events[0].seq,
      everything.history.events.at(-1).seq,
    );
    assert.equal(tiny.history.events[0].kind, "assistant");
    assert.match(tiny.history.events[0].cut, /…$/);
    // With no cursor, monitorAgent reads the newest events by default.
    const defaults = await monitor({ agentId: "alpha" }, "default");
    assert.equal(
      defaults.history.events.at(-1).seq,
      everything.history.events.at(-1).seq,
    );

    // conversation "clear": the agent starts a new conversation with this
    // prompt as its first; its code and files stay.
    const beforeClear = everything.history.activeConversationId;
    const cleared = JSON.parse(
      (
        await call(
          "promptAgent",
          {
            agentId: "alpha",
            message: "Fresh start: pick up the ticket.",
            conversation: "clear",
          },
          "prompt-clear",
        )
      ).text,
    );
    assert.equal(cleared.status, "admitted");
    await nextEvent(
      target,
      "alpha",
      (event) =>
        event.kind === "assistant" &&
        event.data.text.includes("Fresh start: pick up the ticket."),
      0,
      true,
      0,
      targets.get("alpha").token,
    );
    const afterClear = await monitor(
      { agentId: "alpha", last: 1000 },
      "after-clear",
    );
    assert.notEqual(afterClear.history.activeConversationId, beforeClear);
    assert.equal(afterClear.history.hasEarlier, false);
    const userTexts = afterClear.history.events
      .filter((event) => event.kind === "user")
      .map((event) => event.data.text);
    assert.deepEqual(userTexts, ["Fresh start: pick up the ticket."]);
    await access(join(directory, "tool.txt"));

    assert.equal(
      JSON.parse(
        (
          await call(
            "saveAgentGoal",
            { agentId: "alpha", goal: { description: "Ship it" } },
            "goal",
          )
        ).text,
      ).description,
      "Ship it",
    );
    assert.equal(
      JSON.parse(
        (
          await call(
            "saveAgentLoop",
            {
              agentId: "beta",
              loop: {
                prompt: "Check progress",
                intervalMs: 60000,
                nextAt: 2000000000000,
              },
            },
            "loop",
          )
        ).text,
      ).prompt,
      "Check progress",
    );
    assert.equal(
      (
        await call(
          "configureAgentModel",
          { agentId: "beta", provider: "faux", modelId: "faux-1" },
          "model",
        )
      ).isError,
      false,
    );

    // TASK-161: a Pi bot adopts an agent whose manager bot was deleted.
    workspaces.push({
      id: "deleted-boss",
      name: "deleted-boss",
      role: "bot",
      phase: "deleted",
      namespace: "fixture-deleted-boss",
    });
    workspaces.find((workspace) => workspace.id === "beta").manager =
      "deleted-boss";
    assert.deepEqual(
      JSON.parse((await call("adoptAgent", { agentId: "beta" }, "adopt")).text),
      {
        id: "beta",
        name: workspaces.find((workspace) => workspace.id === "beta").name,
        manager: botId,
        previousManagers: ["deleted-boss"],
      },
    );

    const created = JSON.parse(
      (
        await call(
          "createAgent",
          {
            name: "new-agent",
            storageClass: "fast",
            storageSize: "10Gi",
            cpu: "2",
            memory: "4Gi",
            model: { provider: "faux", id: "faux-1" },
            repository: "owner/project",
            branch: "feature/bot-work",
            base: "origin/release",
          },
          "create",
        )
      ).text,
    );
    assert.equal(created.status, "accepted");
    const createSpec = lifecycle.operations.get(created.operationId).request
      .spec;
    assert.equal(createSpec.repository, "owner/project");
    assert.equal(createSpec.branch, "feature/bot-work");
    assert.equal(createSpec.base, "origin/release");
    assert.equal(createSpec.cwd, "/repos/owner/project");
    // --repo checks out one repository; the lazy /repos catalog is off.
    assert.equal(createSpec.repositories, false);
    // The lifecycle fills the image from the cluster's release.
    assert.equal("image" in createSpec, false);
    assert.equal(
      "harness" in createSpec,
      false,
      "no harness: the lifecycle applies the installation's default-harness (TASK-255)",
    );
    // A Claude Code agent (TASK-141) starts on its task.
    const claudeCreated = JSON.parse(
      (
        await call(
          "createAgent",
          {
            name: "claude-agent",
            harness: "claude",
            prompt: "Fix issue #131 and open a PR.",
            model: { provider: "claude", id: "sonnet" },
            effort: "xhigh",
          },
          "create-claude",
        )
      ).text,
    );
    const claudeSpec = lifecycle.operations.get(claudeCreated.operationId)
      .request.spec;
    assert.equal(claudeSpec.harness, "claude");
    assert.equal(claudeSpec.prompt, "Fix issue #131 and open a PR.");
    assert.deepEqual(claudeSpec.model, { provider: "claude", id: "sonnet" });
    // Claude's effort level goes as given (TASK-312); omitted, the lifecycle
    // fills default-claude-effort.
    assert.equal(claudeSpec.effort, "xhigh");
    assert.equal("effort" in createSpec, false);
    // A named pi is sent, so the default-harness setting cannot override it;
    // a task without a harness goes as is, for a claude default (TASK-255).
    const specOf = async (args, taskId) =>
      lifecycle.operations.get(
        JSON.parse((await call("createAgent", args, taskId)).text).operationId,
      ).request.spec;
    assert.equal(
      (await specOf({ name: "pi-agent", harness: "pi" }, "create-pi")).harness,
      "pi",
    );
    const defaultSpec = await specOf(
      { name: "default-agent", prompt: "Fix the build." },
      "create-default",
    );
    assert.equal("harness" in defaultSpec, false);
    assert.equal(defaultSpec.prompt, "Fix the build.");
    // Connectors go as asked (ADM-218); left out, the lifecycle gives the defaults.
    assert.equal("connectors" in defaultSpec, false);
    assert.equal("with_connectors" in defaultSpec, false);
    assert.deepEqual(
      (await specOf({ name: "exact-mcp", mcp: ["github"] }, "create-mcp"))
        .connectors,
      ["github"],
    );
    assert.deepEqual(
      (
        await specOf(
          { name: "with-mcp", withMcp: ["cloudflare"] },
          "create-with-mcp",
        )
      ).with_connectors,
      ["cloudflare"],
    );
    // A template's options are the lifecycle's to fill in (ADM-84): only what
    // the bot named goes with it, no default size either.
    const templated = await specOf(
      { name: "from-template", template: "coding", memory: "8Gi" },
      "create-template",
    );
    assert.equal(templated.template, "coding");
    assert.equal(templated.memory, "8Gi");
    for (const left of ["cpu", "image", "harness", "model", "effort"])
      assert.equal(left in templated, false, left);
    // Without a repository the agent sees every registered repository in
    // /repos, like `adm create` (2026-12-08: a bot-created agent found /repos
    // empty and cloned both repos by hand).
    assert.equal(claudeSpec.repositories, true);
    assert.equal(claudeSpec.cwd, "/repos");
    // Resources the bot leaves out get the agent defaults (2026-11-18): a
    // bot that had to guess picked 16Gi disks, which filled Longhorn after
    // four agents, and 2Gi of memory, which a dev build ran out of.
    assert.deepEqual(
      {
        storage_class: claudeSpec.storage_class,
        storage_size: claudeSpec.storage_size,
        cpu: claudeSpec.cpu,
        memory: claudeSpec.memory,
      },
      {
        storage_class: "adm-replicated",
        storage_size: "8Gi",
        cpu: "2",
        memory: "4Gi",
      },
    );
    const operation = JSON.parse(
      (
        await call(
          "monitorAgentOperation",
          { operationId: created.operationId },
          "create-status",
        )
      ).text,
    );
    assert.equal(operation.operationId, created.operationId);
    const destroyed = JSON.parse(
      (await call("destroyAgent", { agentId: "beta" }, "destroy")).text,
    );
    assert.equal(destroyed.kind, "delete");
    assert.equal(destroyed.workspaceId, "beta");
    assert.equal(
      JSON.parse(
        (
          await call(
            "monitorAgentOperation",
            { operationId: destroyed.operationId },
            "delete-status",
          )
        ).text,
      ).operationId,
      destroyed.operationId,
    );

    await bot.stop();
    const restarted = await startPodRunner(directory, lifecycle, {
      ...botWorkspace,
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
    });
    t.after(() => restarted.runner.stop());
    const persisted = await authRequest(
      restarted.runner,
      restarted.token,
      `/v1/workspaces/${botId}`,
    );
    assert.equal(persisted.status, 200);
    const afterRestart = await authRequest(
      restarted.runner,
      restarted.token,
      `/v1/workspaces/${botId}/input`,
      "POST",
      {
        message:
          "/faux " +
          JSON.stringify({
            calls: [{ tool: "listAgents", args: {} }],
            answer: "Private.",
          }),
        requestId: "restart-list",
      },
    );
    assert.equal(afterRestart.status, 202);
    const afterEvent = await nextEvent(
      restarted.runner,
      botId,
      (event) => event.kind === "tool" && event.data.name === "listAgents",
      0,
      true,
      0,
      restarted.token,
    );
    assert.match(afterEvent.data.text, /project-albatross/);
  },
);

test(
  "aborting a bot turn cancels its in-flight lifecycle request",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-bot-cancel-"));
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      { holdDirectory: true },
      t,
    );
    const pod = await startPodRunner(directory, lifecycle, {
      id: "cancel-bot",
      name: "bot",
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
    });
    t.after(async () => {
      await pod.runner.stop();
      await lifecycle.close();
    });
    const call = await pod.runner.request(
      "/v1/workspaces/cancel-bot/input",
      "POST",
      {
        message: `/faux ${JSON.stringify({ calls: [{ tool: "listAgents", args: {} }] })}`,
        requestId: "cancel-management-request",
      },
      undefined,
      pod.token,
    );
    assert.equal(call.status, 202);
    await lifecycle.directoryRequest;
    assert.equal(
      (
        await pod.runner.request(
          "/v1/workspaces/cancel-bot/abort",
          "POST",
          {},
          undefined,
          pod.token,
        )
      ).status,
      200,
    );
    await lifecycle.directoryAbort;
  },
);

test(
  "a pod bot discovers coding agents created later through direct tools and Code Mode",
  { timeout: 30000 },
  async (t) => {
    const directory = await mkdtemp(
      join(tmpdir(), "adm-runner-bot-late-agent-"),
    );
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      {},
      t,
    );
    const bot = await startPodRunner(directory, lifecycle, {
      id: "late-agent-bot",
      name: "bot",
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
    });
    const target = await startPodRunner(directory, lifecycle, {
      id: "created-after-bot",
      name: "new-project",
      role: "coding",
      host: "127.0.0.2",
      port,
      podUid: "22222222-2222-4222-8222-222222222222",
    });
    t.after(async () => {
      await bot.runner.stop();
      await target.runner.stop();
      await lifecycle.close();
    });
    let cursor = 0;
    async function call(tool, args, requestId, code = false) {
      const calls = code
        ? [
            {
              tool: "codemode",
              args: {
                code: `return await tools.${tool}(${JSON.stringify(args)})`,
              },
            },
          ]
        : [{ tool, args }];
      assert.equal(
        (
          await bot.runner.request(
            "/v1/workspaces/late-agent-bot/input",
            "POST",
            {
              message:
                "/faux " +
                JSON.stringify({ calls, answer: "Private lifecycle result." }),
              requestId,
            },
            undefined,
            bot.token,
          )
        ).status,
        202,
      );
      const event = await nextEvent(
        bot.runner,
        "late-agent-bot",
        (value) =>
          value.kind === "tool" &&
          value.data.name === (code ? "codemode" : tool),
        cursor,
        true,
        0,
        bot.token,
      );
      cursor = event.seq;
      return event.data;
    }
    const direct = JSON.parse((await call("listAgents", {}, "late-list")).text);
    assert.deepEqual(direct.agents, [
      {
        id: "created-after-bot",
        name: "new-project",
        harness: "pi",
        status: "idle",
        phase: "ready",
        ready: true,
        manager: null,
      },
    ]);
    const throughCodeMode = await call(
      "listAgents",
      {},
      "late-list-codemode",
      true,
    );
    assert.equal(throughCodeMode.isError, false);
    assert.match(throughCodeMode.text, /created-after-bot/);
    assert.equal(
      (
        await target.runner.request(
          "/v1/workspaces/created-after-bot",
          "GET",
          undefined,
          undefined,
          bot.token,
        )
      ).status,
      200,
    );
  },
);

test(
  "a bot-owned goal and scheduled loop recover without a client and deletion cancels future work",
  { timeout: 20000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-loop-"));
    let runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "scheduled-bot",
      path = `/v1/workspaces/${id}`;
    const config = {
      id,
      name: "scheduled",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-660"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    };
    await runner.request(path, "PUT", config);
    const goal = await runner.request(path + "/goals", "POST", {
      description: "Watch for useful agent progress",
    });
    assert.equal(goal.status, 200);
    const prompt =
      "/faux " +
      JSON.stringify({
        calls: [
          { tool: "sendMessage", args: { text: "Scheduled check completed." } },
        ],
        answer: "Private loop result.",
      });
    const loop = await runner.request(path + "/loops", "POST", {
      prompt,
      intervalMs: 60000,
      nextAt: Date.now() + 1500,
    });
    assert.equal(loop.status, 200);
    await runner.stop("SIGKILL");
    runner = await startRunner(directory);
    const restored = await runner.request(path);
    assert.ok(
      restored.body.goals.some(
        (entry) =>
          entry.id === goal.body.id &&
          entry.description === "Watch for useful agent progress",
      ),
    );
    assert.ok(
      restored.body.loops.some(
        (entry) => entry.id === loop.body.id && entry.status === "active",
      ),
    );
    const notification = await nextEvent(
      runner,
      id,
      (event) =>
        event.kind === "message" &&
        event.data.text === "Scheduled check completed.",
    );
    const afterRun = await runner.request(path);
    assert.ok(
      afterRun.body.loops.find((entry) => entry.id === loop.body.id).nextAt >
        Date.now(),
    );
    await runner.request(path, "DELETE");
    await runner.stop("SIGKILL");
    runner = await startRunner(directory);
    const history = await runner.request(path + "/history?after=0&limit=1000");
    assert.equal(history.status, 200);
    assert.equal(
      history.body.events.filter((event) => event.kind === "message").length,
      2,
    );
    assert.equal(
      history.body.events.find((event) => event.seq === notification.seq).seq,
      notification.seq,
    );
    assert.equal(
      (
        await runner.request(path + "/loops", "POST", {
          prompt,
          intervalMs: 1000,
        })
      ).status,
      410,
    );
    const renamed = { ...config, id: "fresh-scheduled-bot" };
    assert.equal(
      (
        await runner.request(
          "/v1/workspaces/fresh-scheduled-bot",
          "PUT",
          renamed,
        )
      ).status,
      200,
    );
    assert.deepEqual(
      (await runner.request("/v1/workspaces/fresh-scheduled-bot")).body.loops,
      [],
    );
  },
);

test(
  "reactivating a loop after its canceled task settles schedules it again",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(
      join(tmpdir(), "adm-runner-loop-reactivate-"),
    );
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "reactivated-loop",
      path = `/v1/workspaces/${id}`;
    await runner.request(path, "PUT", {
      id,
      name: "reactivated-loop",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-764"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    });
    const prompt = "reactivation occurrence";
    const loop = await runner.request(path + "/loops", "POST", {
      prompt,
      intervalMs: 1000,
      nextAt: Date.now() + 1000,
    });
    assert.equal(loop.status, 200);
    const first = await nextEvent(
      runner,
      id,
      (event) => event.kind === "user" && event.data.text === prompt,
      0,
      false,
      5000,
    );
    assert.equal(
      (
        await runner.request(path + "/loops", "POST", {
          id: loop.body.id,
          status: "cancelled",
        })
      ).status,
      200,
    );
    const cancelledState = await runner.request(path);
    const cancelledLoop = cancelledState.body.loops.find(
      (entry) => entry.id === loop.body.id,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, cancelledLoop.nextAt - Date.now() + 100)),
    );
    assert.equal(
      (
        await runner.request(path + "/loops", "POST", {
          id: loop.body.id,
          status: "active",
        })
      ).status,
      200,
    );
    const second = await nextEvent(
      runner,
      id,
      (event) => event.kind === "user" && event.data.text === prompt,
      first.seq,
      false,
      5000,
    );
    assert.ok(second.seq > first.seq);
  },
);

test(
  "reactivating before cancellation settles reuses the scheduled loop task",
  { timeout: 10000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-loop-reuse-"));
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "reused-loop-task",
      path = `/v1/workspaces/${id}`;
    await runner.request(path, "PUT", {
      id,
      name: "reused-loop-task",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-832"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    });
    const loop = await runner.request(path + "/loops", "POST", {
      prompt: "one active schedule task",
      intervalMs: 1000,
      nextAt: Date.now() + 1000,
    });
    for (const status of ["cancelled", "active"]) {
      assert.equal(
        (
          await runner.request(path + "/loops", "POST", {
            id: loop.body.id,
            status,
          })
        ).status,
        200,
      );
    }
    await nextEvent(
      runner,
      id,
      (event) =>
        event.kind === "user" && event.data.text === "one active schedule task",
      0,
      false,
      5000,
    );
    const status = await runner.request(path);
    const loopTasks = status.body.tasks.filter(
      (task) =>
        task.record.kind === "adm.loop" &&
        task.record.input.loopId === loop.body.id &&
        task.record.state.status !== "terminal",
    );
    assert.equal(loopTasks.length, 1);
  },
);

test(
  "a due loop cannot add input after its workspace is deleted",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(
      join(tmpdir(), "adm-runner-loop-delete-race-"),
    );
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "deleted-due-loop",
      path = `/v1/workspaces/${id}`;
    await runner.request(path, "PUT", {
      id,
      name: "deleted-due-loop",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-886"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    });
    const loop = await runner.request(path + "/loops", "POST", {
      prompt: "must not be admitted after deletion",
      intervalMs: 1000,
      nextAt: Date.now(),
    });
    assert.equal(loop.status, 200);
    assert.equal((await runner.request(path, "DELETE")).status, 200);
    const deletedHistory = await runner.request(path + "/history?limit=1000");
    const cursorAfterDelete = deletedHistory.body.nextAfter;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const laterHistory = await runner.request(
      `${path}/history?after=${cursorAfterDelete}&limit=1000`,
    );
    assert.deepEqual(laterHistory.body.events, []);
  },
);

test(
  "HTTP and model-created loops enforce the same interval and safe timestamp bounds",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-loop-bounds-"));
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "loop-bounds",
      path = `/v1/workspaces/${id}`;
    await runner.request(path, "PUT", {
      id,
      name: "loop-bounds",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-919"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    });
    for (const invalid of [
      { prompt: "too short", intervalMs: 999 },
      { prompt: "too long", intervalMs: 366 * 24 * 60 * 60 * 1000 + 1 },
      {
        prompt: "unsafe timestamp",
        intervalMs: 1000,
        nextAt: Number.MAX_SAFE_INTEGER + 1,
      },
    ]) {
      assert.equal(
        (await runner.request(path + "/loops", "POST", invalid)).status,
        400,
      );
    }
    const invalidTool =
      "/faux " +
      JSON.stringify({
        calls: [
          {
            tool: "saveLoop",
            args: {
              prompt: "outside the HTTP bounds",
              intervalMs: 366 * 24 * 60 * 60 * 1000 + 1,
              nextAt: Number.MAX_SAFE_INTEGER + 1,
            },
          },
        ],
        answer: "The invalid loop was rejected.",
      });
    await runner.request(path + "/input", "POST", {
      message: invalidTool,
      requestId: "invalid-model-loop",
    });
    const rejectedTool = await nextEvent(
      runner,
      id,
      (event) => event.kind === "tool" && event.data.name === "saveLoop",
      0,
      true,
      5000,
    );
    assert.equal(rejectedTool.data.isError, true);
    const status = await runner.request(path);
    assert.deepEqual(status.body.loops, []);
  },
);

// Live 2026-11-17: emails-dev could not stop its own loop. saveLoop only
// created loops, so each "cancel" made one more and the bot was woken every
// few seconds until an operator aborted its background work.
test(
  "a model cancels its own loop with saveLoop by id instead of creating another",
  { timeout: 20000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-loop-cancel-"));
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const id = "loop-cancel",
      path = `/v1/workspaces/${id}`;
    await runner.request(path, "PUT", {
      id,
      name: "loop-cancel",
      role: "bot",
      localRoot: join(tmpdir(), "adm-test-bot-http-bots-985"),
      environment: "local",
      model: { provider: "faux", id: "faux-1" },
    });
    const callTool = async (requestId, args) => {
      await runner.request(path + "/input", "POST", {
        message:
          "/faux " +
          JSON.stringify({ calls: [{ tool: "saveLoop", args }], answer: "ok" }),
        requestId,
      });
      return nextEvent(
        runner,
        id,
        (event) =>
          event.kind === "tool" &&
          event.data.name === "saveLoop" &&
          JSON.stringify(event.data).includes(
            requestId === "create" ? "check the agent" : "cancelled",
          ),
        0,
        true,
        5000,
      );
    };
    const created = await callTool("create", {
      prompt: "check the agent",
      intervalMs: 60000,
      nextAt: Date.now() + 60000,
    });
    assert.notEqual(created.data.isError, true, JSON.stringify(created.data));
    const [loop] = (await runner.request(path)).body.loops;
    assert.equal(loop.status, "active");

    const cancelled = await callTool("cancel", {
      id: loop.id,
      status: "cancelled",
    });
    assert.notEqual(
      cancelled.data.isError,
      true,
      JSON.stringify(cancelled.data),
    );
    const loops = (await runner.request(path)).body.loops;
    assert.deepEqual(
      loops.map(({ id, status }) => ({ id, status })),
      [{ id: loop.id, status: "cancelled" }],
      "the loop is cancelled and no new loop was created",
    );
  },
);

test(
  "a coding agent messages the bot that manages it, which runs a follow-up turn; a replayed request delivers once",
  { timeout: 45000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-manager-"));
    const workspaces = [];
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      workspaces,
      {},
    );
    const pods = [];
    t.after(async () => {
      await Promise.all(pods.map(({ runner }) => runner.stop()));
      await lifecycle.close();
    });
    const botId = "manager-bot";
    const bot = await startPodRunner(directory, lifecycle, {
      id: botId,
      name: "boss",
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "44444444-4444-4444-8444-444444444444",
    });
    pods.push(bot);
    const coder = await startPodRunner(directory, lifecycle, {
      id: "managed-coder",
      name: "emails-131",
      role: "coding",
      host: "127.0.0.2",
      port,
      podUid: "55555555-5555-4555-8555-555555555555",
      manager: botId,
    });
    pods.push(coder);
    const loner = await startPodRunner(directory, lifecycle, {
      id: "unmanaged-coder",
      name: "loner",
      role: "coding",
      host: "127.0.0.3",
      port,
      podUid: "66666666-6666-4666-8666-666666666666",
    });
    pods.push(loner);
    const authRequest = async (pod, path, method = "GET", body) => {
      const response = await fetch(pod.runner.url + path, {
        method,
        headers: {
          authorization: `Bearer ${pod.token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const toolNames = async (pod) =>
      (
        await authRequest(pod, `/v1/workspaces/${pod.workspace.id}/tools`)
      ).body.tools.map((tool) => tool.name);
    assert.ok((await toolNames(coder)).includes("messageManager"));
    assert.ok(
      !(await toolNames(loner)).includes("messageManager"),
      "a coding agent without a manager is not offered messageManager",
    );

    const botEntry = (predicate, after = 0) =>
      nextEvent(bot.runner, botId, predicate, after, true, 20000, bot.token);
    const fromAgent = "[agent emails-131 managed-coder] done, PR #12";
    const input = await authRequest(
      coder,
      "/v1/workspaces/managed-coder/input",
      "POST",
      {
        message:
          "/faux " +
          JSON.stringify({
            calls: [{ tool: "messageManager", args: { text: "done, PR #12" } }],
            answer: "Reported to my manager.",
          }),
        requestId: "report-done",
      },
    );
    assert.equal(input.status, 202);
    const sent = await nextEvent(
      coder.runner,
      "managed-coder",
      (event) => event.kind === "tool" && event.data.name === "messageManager",
      0,
      true,
      20000,
      coder.token,
    );
    assert.equal(sent.data.isError, false, sent.data.text);
    const received = await botEntry(
      (event) => event.kind === "user" && event.data.text === fromAgent,
    );
    const turn = await botEntry(
      (event) => event.kind === "assistant",
      received.seq,
    );
    assert.ok(turn.seq > received.seq, "the agent's message woke the bot");

    // A lost acknowledgement: the same request delivered twice lands once.
    const replay = () =>
      fetch(`${lifecycle.url}/v1/workspaces/${botId}/runtime/message`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${coder.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "blocked", requestId: "lost-ack" }),
      });
    const first = await replay();
    assert.equal(first.status, 202, await first.text());
    const second = await replay();
    assert.equal(second.status, 202, await second.text());
    await botEntry(
      (event) =>
        event.kind === "user" &&
        event.data.text === "[agent emails-131 managed-coder] blocked",
    );
    const history = await authRequest(
      bot,
      `/v1/workspaces/${botId}/history?limit=1000&diagnostics=true`,
    );
    assert.equal(
      history.body.events.filter(
        (event) =>
          event.kind === "user" &&
          event.data.text === "[agent emails-131 managed-coder] blocked",
      ).length,
      1,
    );

    // The bot's own token cannot post an agent message to itself.
    const forged = await authRequest(
      bot,
      `/v1/workspaces/${botId}/agent-messages`,
      "POST",
      { text: "forged", requestId: "forged" },
    );
    assert.equal(forged.status, 403);

    // The bot's system section says agent messages are not from the user.
    await authRequest(bot, `/v1/workspaces/${botId}/input`, "POST", {
      message: "/faux-inspect-system-prompt",
      requestId: "inspect-bot-sections",
    });
    const inspected = await botEntry(
      (event) =>
        event.kind === "assistant" && event.data.text.includes('"sections"'),
    );
    const sections = JSON.parse(inspected.data.text).at(-1).content;
    assert.match(sections["bot-profile"], /\[agent NAME ID\]/);
    assert.match(sections["bot-profile"], /not from the user/);
    assert.ok(sections["bot-profile"].includes(GUIDE_AGENTS_BOT_NOTE));

    // Only an agent with a manager is told how to work for one (ADM-206, ADM-207).
    const agentSections = async (pod) => {
      const id = pod.workspace.id;
      await authRequest(pod, `/v1/workspaces/${id}/input`, "POST", {
        message: "/faux-inspect-system-prompt",
        requestId: "inspect-agent-sections",
      });
      const event = await nextEvent(
        pod.runner,
        id,
        (event) =>
          event.kind === "assistant" && event.data.text.includes('"sections"'),
        0,
        true,
        20000,
        pod.token,
      );
      return JSON.parse(event.data.text).at(-1).content;
    };
    assert.ok(
      (await agentSections(coder))["managed-agent"].includes(
        MANAGED_AGENT_NOTE,
      ),
    );
    assert.equal((await agentSections(loner))["managed-agent"], undefined);

    // A stopped bot fails the tool loudly.
    await bot.runner.stop();
    await authRequest(coder, "/v1/workspaces/managed-coder/input", "POST", {
      message:
        "/faux " +
        JSON.stringify({
          calls: [{ tool: "messageManager", args: { text: "anyone there?" } }],
          answer: "My manager is unreachable.",
        }),
      requestId: "report-stopped",
    });
    const failed = await nextEvent(
      coder.runner,
      "managed-coder",
      (event) => event.kind === "tool" && event.data.name === "messageManager",
      sent.seq,
      true,
      20000,
      coder.token,
    );
    assert.equal(failed.data.isError, true);
    assert.match(failed.data.text, /not running/);
  },
);
