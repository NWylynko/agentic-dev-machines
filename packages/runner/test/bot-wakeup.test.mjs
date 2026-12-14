// A bot schedules its own next check-in (TASK-225): the model calls
// scheduleWakeup at the end of a turn with a delay it picks, the runner keeps
// one durable wakeup per bot and delivers its prompt once, as a follow-up turn.
// Not re-arming ends the loop. Modelled on Claude Code's dynamic /loop
// (ScheduleWakeup). Runs the real runner with the faux model.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  nextEvent,
  startBotLifecycle,
  startPodRunner,
  startRunner,
} from "./http-fixture.mjs";
import {
  claudeSessionRecords,
  claudeUnderTest,
} from "../../../image/claude-under-test.mjs";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

async function startBot(t, name, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), `adm-runner-${name}-`));
  const runner = await startRunner(directory);
  t.after(() => runner.stop());
  const path = `/v1/workspaces/${name}`;
  const config = {
    id: name,
    name,
    role: "bot",
    localRoot: join(directory, "bot"),
    environment: "local",
    model: { provider: "faux", id: "faux-1" },
    ...extra,
  };
  assert.equal((await runner.request(path, "PUT", config)).status, 200);
  return { directory, runner, path, id: name, config };
}

// Runs one faux turn that calls scheduleWakeup and returns its tool event.
async function callScheduleWakeup(bot, requestId, args) {
  const { events } = (
    await bot.runner.request(
      bot.path + "/history?after=0&limit=1000&diagnostics=true",
    )
  ).body;
  const after = events.at(-1)?.seq ?? 0;
  await bot.runner.request(bot.path + "/input", "POST", {
    message: fauxTurn("ok", [{ tool: "scheduleWakeup", args }]),
    requestId,
  });
  return nextEvent(
    bot.runner,
    bot.id,
    (event) => event.kind === "tool" && event.data.name === "scheduleWakeup",
    after,
    true,
    5000,
  );
}

const published = async (bot, text) =>
  (
    await bot.runner.request(bot.path + "/history?after=0&limit=1000")
  ).body.events.filter(
    (event) => event.kind === "message" && event.data.text === text,
  ).length;

test(
  "a bot's model arms its own wakeup with a delay it picks, re-arming replaces it and stop clears it",
  { timeout: 20000 },
  async (t) => {
    const bot = await startBot(t, "wakeup-model");
    const before = Date.now();
    const armed = await callScheduleWakeup(bot, "arm-first", {
      delaySeconds: 600,
      reason: "arm-first: waiting on the agent's CI",
      prompt: "check the agent's CI",
    });
    assert.notEqual(armed.data.isError, true, JSON.stringify(armed.data));
    const first = (await bot.runner.request(bot.path)).body.wakeup;
    assert.equal(first.prompt, "check the agent's CI");
    assert.equal(first.reason, "arm-first: waiting on the agent's CI");
    assert.equal(first.status, "pending");
    assert.ok(
      first.at >= before + 600_000 && first.at <= Date.now() + 600_000,
      `at ${first.at} is 600 s from the call`,
    );

    await callScheduleWakeup(bot, "arm-second", {
      delaySeconds: 1800,
      reason: "arm-second: quiet, nothing in flight",
      prompt: "look for new Todo tickets",
    });
    const second = (await bot.runner.request(bot.path)).body.wakeup;
    assert.equal(second.prompt, "look for new Todo tickets");
    assert.notEqual(
      second.id,
      first.id,
      "the second wakeup replaced the first",
    );

    const stopped = await callScheduleWakeup(bot, "stop", { stop: true });
    assert.notEqual(stopped.data.isError, true, JSON.stringify(stopped.data));
    assert.equal((await bot.runner.request(bot.path)).body.wakeup, null);
  },
);

test(
  "a wakeup delivers its prompt once as a follow-up turn and clears, and a replaced one never fires",
  { timeout: 20000 },
  async (t) => {
    const bot = await startBot(t, "wakeup-fire");
    const replacedText = "The replaced wakeup fired.";
    const firedText = "The wakeup fired.";
    const arm = (text, at) =>
      bot.runner.request(bot.path + "/wakeup", "POST", {
        delaySeconds: 60,
        at,
        reason: "test",
        prompt: fauxTurn("done", [{ tool: "sendMessage", args: { text } }]),
      });
    assert.equal((await arm(replacedText, Date.now() + 1500)).status, 200);
    const replacement = await arm(firedText, Date.now() + 2500);
    assert.equal(replacement.status, 200, JSON.stringify(replacement.body));
    await nextEvent(
      bot.runner,
      bot.id,
      (event) => event.kind === "message" && event.data.text === firedText,
      0,
      false,
      10000,
    );
    // Past the replaced wakeup's time too.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await published(bot, firedText), 1);
    assert.equal(await published(bot, replacedText), 0);
    assert.equal((await bot.runner.request(bot.path)).body.wakeup, null);
  },
);

test(
  "a pending wakeup survives the runner being killed and fires once after the restart",
  { timeout: 30000 },
  async (t) => {
    const bot = await startBot(t, "wakeup-restart");
    const text = "Woke after the restart.";
    const armed = await bot.runner.request(bot.path + "/wakeup", "POST", {
      delaySeconds: 60,
      at: Date.now() + 2000,
      reason: "test",
      prompt: fauxTurn("done", [{ tool: "sendMessage", args: { text } }]),
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));
    await bot.runner.stop("SIGKILL");
    const runner = await startRunner(bot.directory);
    t.after(() => runner.stop());
    const restarted = { ...bot, runner };
    assert.equal(
      (await runner.request(bot.path)).body.wakeup?.status,
      "pending",
    );
    await nextEvent(
      runner,
      bot.id,
      (event) => event.kind === "message" && event.data.text === text,
      0,
      false,
      15000,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await published(restarted, text), 1);
  },
);

test(
  "a wakeup's delay is refused outside 60 to 3600 seconds, over HTTP and from the model",
  { timeout: 20000 },
  async (t) => {
    const bot = await startBot(t, "wakeup-bounds");
    for (const delaySeconds of [59, 3601, 1.5]) {
      const refused = await bot.runner.request(bot.path + "/wakeup", "POST", {
        delaySeconds,
        reason: "out of bounds",
        prompt: "never",
      });
      assert.equal(refused.status, 400, `${delaySeconds} s`);
      assert.match(refused.body.error.message, /60.*3600/);
    }
    const tool = await callScheduleWakeup(bot, "too-soon", {
      delaySeconds: 30,
      reason: "too-soon",
      prompt: "never",
    });
    assert.equal(tool.data.isError, true);
    assert.equal((await bot.runner.request(bot.path)).body.wakeup, null);
  },
);

test(
  "a Claude wakeup that cannot be typed into Claude is kept as failed with the reason, not dropped",
  { timeout: 20000 },
  async (t) => {
    // A Claude bot whose Claude is not running: typing the wakeup in fails.
    const bot = await startBot(t, "wakeup-claude-down", { harness: "claude" });
    const armed = await bot.runner.request(bot.path + "/wakeup", "POST", {
      delaySeconds: 60,
      at: Date.now() + 1000,
      reason: "test",
      prompt: "check the agent",
      target: "claude",
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));
    let wakeup;
    for (const started = Date.now(); Date.now() - started < 10000; ) {
      wakeup = (await bot.runner.request(bot.path)).body.wakeup;
      if (wakeup?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(wakeup?.status, "failed", JSON.stringify(wakeup));
    assert.match(wakeup.error, /Claude Code/);
    assert.equal(wakeup.target, "claude");
  },
);

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const botMcp = new URL("../src/bot-mcp.ts", import.meta.url).pathname;
const { skip: noClaude } = await claudeUnderTest({ tmux: true });

// Fails loudly instead of hanging; only in the test.
const within = (promise, what, ms = 20000) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);

test(
  "a Claude bot's Claude Code arms its own wakeup through the bot MCP server and the prompt is typed into that Claude",
  { timeout: 90000, skip: noClaude },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-bot-claude-wakeup-"));
    const api = startTuiFake();
    await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      {},
      t,
    );
    const botId = "claude-wakeup-bot";
    const home = join(directory, botId, "home");
    const state = join(directory, botId, ".adm", "claude");
    await mkdir(join(directory, "tmux"));
    const podEnv = {
      TMUX_TMPDIR: join(directory, "tmux"),
      ADM_CLAUDE_STATE: state,
    };
    const bot = await startPodRunner(directory, lifecycle, {
      id: botId,
      name: botId,
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
      harness: "claude",
      env: podEnv,
    });
    const workspaceFile = join(directory, "bot-workspace.json");
    await mkdir(home, { recursive: true });
    await writeFile(
      workspaceFile,
      JSON.stringify({
        id: botId,
        name: botId,
        role: "bot",
        harness: "claude",
        environment: "pod",
        localRoot: join(directory, botId),
        cwd: home,
      }),
    );
    const env = {
      ...withoutHostAdmEnvironment(),
      ...podEnv,
      PATH: `${imageDir}:${process.env.PATH}`,
      HOME: home,
      ADM_LIFECYCLE_URL: lifecycle.url,
      ADM_LIFECYCLE_TOKEN_FILE: join(directory, "management", `${botId}-token`),
      ADM_RUNTIME_PORT: String(port),
      ADM_WORKSPACE_CONFIG: workspaceFile,
      ADM_BOT_MCP: botMcp,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    t.after(async () => {
      await bot.runner.stop();
      await run("tmux", ["kill-server"], { env }).catch(() => {});
      api.server.closeAllConnections();
      await new Promise((resolve) => api.server.close(resolve));
    });

    await mkdir(join(state, "config"), { recursive: true });
    await writeFile(
      join(state, "config", ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [home]: { hasTrustDialogAccepted: true } },
      }),
    );
    const started = spawn(join(imageDir, "adm-claude"), ["start"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let startOutput = "";
    started.stdout.on("data", (chunk) => (startOutput += chunk));
    started.stderr.on("data", (chunk) => (startOutput += chunk));
    assert.equal((await once(started, "close"))[0], 0, startOutput);
    await within(
      (async () => {
        for (;;) {
          const sessions = join(state, "config", "sessions");
          const records = await claudeSessionRecords(sessions);
          if (records.some((record) => record.status === "idle")) return;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      })(),
      "the bot's Claude is ready",
    );

    const server = spawn(process.execPath, [botMcp], {
      env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => server.kill());
    const replies = new Map();
    createInterface({ input: server.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      replies.get(message.id)?.(message);
    });
    let nextId = 1;
    const mcp = (method, params) =>
      within(
        new Promise((resolve) => {
          const id = nextId++;
          replies.set(id, resolve);
          server.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
          );
        }),
        method,
      );
    const listed = await mcp("tools/list", {});
    const tool = listed.result.tools.find(
      (entry) => entry.name === "scheduleWakeup",
    );
    assert.ok(tool, "the bot MCP server offers scheduleWakeup");
    assert.match(tool.description, /1200-1800 s/);

    const botStatus = async () =>
      (
        await fetch(`${bot.runner.url}/v1/workspaces/${botId}`, {
          headers: { authorization: `Bearer ${bot.token}` },
        })
      ).json();
    const before = Date.now();
    const armed = await mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: {
        delaySeconds: 900,
        reason: "waiting on the release agent",
        prompt: "Check on the release agent.",
      },
    });
    assert.equal(armed.result.isError, false, JSON.stringify(armed));
    const pending = (await botStatus()).wakeup;
    assert.equal(pending.target, "claude");
    assert.equal(pending.reason, "waiting on the release agent");
    assert.ok(pending.at >= before + 900_000, JSON.stringify(pending));

    // The same wakeup, due now: as the MCP server arms it, but sooner.
    const prompt = "Check the Linear Todo queue.";
    const due = await fetch(`${bot.runner.url}/v1/workspaces/${botId}/wakeup`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        delaySeconds: 60,
        at: Date.now() + 500,
        reason: "test",
        prompt,
        target: "claude",
      }),
    });
    assert.equal(due.status, 200, await due.text());
    await within(
      api.waitFor((line) => line.text === prompt),
      "the bot's Claude reads the wakeup",
    );
    await within(
      (async () => {
        while ((await botStatus()).wakeup !== null)
          await new Promise((resolve) => setTimeout(resolve, 100));
      })(),
      "the delivered wakeup clears",
    );
    // A Claude bot has no Pi agent (TASK-255): its history is Claude's.
    const history = await fetch(
      `${bot.runner.url}/v1/workspaces/${botId}/history?limit=1000`,
      { headers: { authorization: `Bearer ${bot.token}` } },
    ).then((response) => response.text());
    assert.ok(history.includes(prompt), history);

    const stopped = await mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: { stop: true },
    });
    assert.equal(stopped.result.isError, false, JSON.stringify(stopped));
  },
);
