// A bot schedules its own next check-in (TASK-225): the model calls
// scheduleWakeup at the end of a turn with a delay it picks, the runner keeps
// one durable wakeup per bot and delivers its prompt once, as a follow-up turn.
// Not re-arming ends the loop. Modelled on Claude Code's dynamic /loop
// (ScheduleWakeup). Runs the real runner with the faux model.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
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
  // model null: no --model either, as in a Pod (ADM-192).
  const runner = await startRunner(
    directory,
    // Its own tmux: inside an ADM Pod the default server's session `claude` is
    // the agent running the tests.
    { TMUX_TMPDIR: directory },
    { defaultModel: extra.model !== null },
  );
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
      delaySeconds: 3600,
      reason: "test",
      prompt: fauxTurn("done", [{ tool: "sendMessage", args: { text } }]),
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));
    await bot.runner.stop("SIGKILL");
    // An hour away, the wakeup can't fire before this runner reports it.
    const waiting = await startRunner(bot.directory);
    t.after(() => waiting.stop());
    assert.equal(
      (await waiting.request(bot.path)).body.wakeup?.status,
      "pending",
    );
    await waiting.stop("SIGKILL");
    // This runner's clock is an hour ahead, so the wakeup is due.
    const clock = join(bot.directory, "clock-an-hour-ahead.mjs");
    await writeFile(
      clock,
      "const now = Date.now; Date.now = () => now() + 3_600_000;\n",
    );
    const runner = await startRunner(bot.directory, {
      NODE_OPTIONS: `--import=${clock}`,
    });
    t.after(() => runner.stop());
    const restarted = { ...bot, runner };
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

// What adm loops stop sends (ADM-131).
test(
  "a loop and a wakeup stopped over HTTP never fire, and the ones left still do",
  { timeout: 30000 },
  async (t) => {
    const bot = await startBot(t, "loops-stop");
    const say = (text) =>
      fauxTurn("done", [{ tool: "sendMessage", args: { text } }]);
    const at = Date.now() + 5000;
    const loop = async (text, nextAt) =>
      (
        await bot.runner.request(bot.path + "/loops", "POST", {
          prompt: say(text),
          intervalMs: 3_600_000,
          nextAt,
        })
      ).body;
    const stopped = await loop("The stopped loop fired.", at);
    await loop("The other loop fired.", at + 500);
    const armed = await bot.runner.request(bot.path + "/wakeup", "POST", {
      delaySeconds: 60,
      at,
      reason: "test",
      prompt: say("The stopped wakeup fired."),
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));

    for (const [route, body] of [
      ["/loops", { id: stopped.id, status: "cancelled" }],
      ["/wakeup", { stop: true }],
    ]) {
      const answer = await bot.runner.request(bot.path + route, "POST", body);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
    }
    const status = (await bot.runner.request(bot.path)).body;
    assert.equal(status.wakeup, null);
    assert.deepEqual(
      status.loops.map((item) => item.status),
      ["cancelled", "active"],
    );
    // Due after both stopped ones.
    await nextEvent(
      bot.runner,
      bot.id,
      (event) =>
        event.kind === "message" && event.data.text === "The other loop fired.",
      0,
      false,
      15000,
    );
    assert.equal(await published(bot, "The stopped loop fired."), 0);
    assert.equal(await published(bot, "The stopped wakeup fired."), 0);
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
    const bot = await startBot(t, "wakeup-claude-down", {
      harness: "claude",
      model: null,
    });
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
    // adm status shows the failure (ADM-192).
    const reported = (await bot.runner.request(bot.path + "/runtime-status"))
      .body.wakeup;
    assert.equal(reported.status, "failed", JSON.stringify(reported));
    assert.equal(reported.error, wakeup.error);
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

const until = (check, what, ms) =>
  within(
    (async () => {
      for (;;) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })(),
    what,
    ms,
  );

// Two hours pass for Claude's transcripts: its prompt cache is cold.
async function twoHoursPassFor(state) {
  const projects = join(state, "config", "projects");
  for (const project of await readdir(projects))
    for (const name of await readdir(join(projects, project))) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(projects, project, name);
      const text = await readFile(file, "utf8");
      await writeFile(
        file,
        text.replace(
          /"timestamp":"([^"]+)"/g,
          (_, at) =>
            `"timestamp":"${new Date(Date.parse(at) - 2 * 3600_000).toISOString()}"`,
        ),
      );
    }
}

/**
 * A Claude bot as a Pod runs it: the runner with the workspace.json the
 * lifecycle writes for a Claude bot created with no model (`model: null`, no
 * --model: ADM-192), its Claude Code started by adm-claude in a private tmux
 * server, and its bot MCP server, all against the fake Anthropic API.
 */
async function startClaudeBot(t, botId) {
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
    model: null,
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
      model: null,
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
  await until(
    async () =>
      (await claudeSessionRecords(join(state, "config", "sessions"))).some(
        (record) => record.status === "idle",
      ),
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
  const request = async (path, method = "GET", value) => {
    const response = await fetch(`${bot.runner.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bot.token}`,
        "content-type": "application/json",
      },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const status = async () => (await request(`/v1/workspaces/${botId}`)).body;
  return {
    api,
    state,
    mcp,
    request,
    status,
    // What adm status reads (through the lifecycle): unauthenticated.
    runtimeStatus: async () =>
      (
        await fetch(`${bot.runner.url}/v1/workspaces/${botId}/runtime-status`)
      ).json(),
    idle: () =>
      until(
        async () => (await status()).status === "idle",
        "the bot's Claude is idle",
      ),
    // A wakeup due in half a second, as the MCP server arms it but sooner.
    armDue: (prompt) =>
      request(`/v1/workspaces/${botId}/wakeup`, "POST", {
        value: {
          delaySeconds: 60,
          at: Date.now() + 500,
          reason: "test",
          prompt,
          target: "claude",
        },
        requestId: randomUUID(),
      }),
    delivered: async (prompt) => {
      const line = await within(
        // After /clear Claude sends its command's output blocks too.
        api.waitFor((entry) => entry.text?.endsWith(prompt)),
        "the bot's Claude reads the wakeup",
      );
      await until(
        async () => (await status()).wakeup === null,
        "the delivered wakeup clears",
      );
      return line;
    },
  };
}

test(
  "a Claude bot's Claude Code arms its own wakeup through the bot MCP server and the prompt is typed into that Claude",
  { timeout: 90000, skip: noClaude },
  async (t) => {
    const botId = "claude-wakeup-bot";
    const bot = await startClaudeBot(t, botId);
    const listed = await bot.mcp("tools/list", {});
    const tool = listed.result.tools.find(
      (entry) => entry.name === "scheduleWakeup",
    );
    assert.ok(tool, "the bot MCP server offers scheduleWakeup");
    assert.match(tool.description, /1200-1800 s/);
    assert.match(tool.description, /new conversation/);

    const before = Date.now();
    const armed = await bot.mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: {
        delaySeconds: 900,
        reason: "waiting on the release agent",
        prompt: "Check on the release agent.",
      },
    });
    assert.equal(armed.result.isError, false, JSON.stringify(armed));
    const pending = (await bot.status()).wakeup;
    assert.equal(pending.target, "claude");
    assert.equal(pending.reason, "waiting on the release agent");
    assert.ok(pending.at >= before + 900_000, JSON.stringify(pending));
    // adm status shows it (ADM-192), without the prompt.
    assert.deepEqual((await bot.runtimeStatus()).wakeup, {
      status: "pending",
      at: pending.at,
      target: "claude",
      reason: "waiting on the release agent",
    });

    // The same wakeup, due now: as the MCP server arms it, but sooner.
    const prompt = "Check the Linear Todo queue.";
    const due = await bot.armDue(prompt);
    assert.equal(due.status, 200, JSON.stringify(due.body));
    await bot.delivered(prompt);
    assert.equal((await bot.runtimeStatus()).wakeup, undefined);
    // A Claude bot has no Pi agent (TASK-255): its history is Claude's.
    const history = await bot.request(
      `/v1/workspaces/${botId}/history?limit=1000`,
    );
    assert.ok(
      JSON.stringify(history.body).includes(prompt),
      JSON.stringify(history.body),
    );

    const stopped = await bot.mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: { stop: true },
    });
    assert.equal(stopped.result.isError, false, JSON.stringify(stopped));
  },
);

test(
  "a Claude bot's wakeup still reaches its Claude after the conversation was cleared",
  { timeout: 90000, skip: noClaude },
  async (t) => {
    const botId = "claude-wakeup-clear";
    const bot = await startClaudeBot(t, botId);
    const input = (message, extra = {}) =>
      bot.request(`/v1/workspaces/${botId}/input`, "POST", {
        message,
        requestId: randomUUID(),
        ...extra,
      });
    assert.equal((await input("first conversation")).status, 202);
    await within(
      bot.api.waitFor((line) => line.text === "first conversation"),
      "the first prompt",
    );
    await bot.idle();
    const armed = await bot.mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: {
        delaySeconds: 900,
        reason: "armed before the clear",
        prompt: "never: replaced below",
      },
    });
    assert.equal(armed.result.isError, false, JSON.stringify(armed));
    const firstSession = (await bot.status()).sessionId;
    // /clear, as a person types it or a bot's promptAgent sends it.
    const cleared = await input("second conversation", {
      conversation: "clear",
    });
    assert.equal(cleared.status, 202, JSON.stringify(cleared.body));
    await within(
      bot.api.waitFor((line) => line.text?.endsWith("second conversation")),
      "the prompt in the new conversation",
    );
    await bot.idle();
    assert.notEqual((await bot.status()).sessionId, firstSession);
    // The wakeup is the bot's, not the conversation's: still armed.
    assert.equal((await bot.status()).wakeup?.reason, "armed before the clear");

    const prompt = "Wake after the clear.";
    assert.equal((await bot.armDue(prompt)).status, 200);
    await bot.delivered(prompt);
  },
);

test(
  "a Claude bot's wakeup that lands on a cold prompt cache starts a new conversation with it, never reloading the old one",
  { timeout: 90000, skip: noClaude },
  async (t) => {
    const botId = "claude-wakeup-cold";
    const bot = await startClaudeBot(t, botId);
    // A big conversation (150k cached tokens), then its cache expires.
    const warmUp = await bot.request(`/v1/workspaces/${botId}/input`, "POST", {
      message: "warm up BIGCONTEXT",
      requestId: randomUUID(),
    });
    assert.equal(warmUp.status, 202, JSON.stringify(warmUp.body));
    await within(
      bot.api.waitFor((line) => line.text === "warm up BIGCONTEXT"),
      "the big prompt",
    );
    await until(
      async () => (await bot.status()).promptCache?.state === "warm",
      "the cache is warm",
    );
    await bot.idle();
    const oldSession = (await bot.status()).sessionId;
    await twoHoursPassFor(bot.state);
    const cold = (await bot.status()).promptCache;
    assert.equal(cold.state, "cold", JSON.stringify(cold));
    assert.ok(cold.contextTokens >= 150000, JSON.stringify(cold));

    const prompt = "Wake on a cold cache: check the release agent.";
    assert.equal((await bot.armDue(prompt)).status, 200);
    const line = await bot.delivered(prompt);
    // A new conversation: the wakeup is its first message, alone.
    assert.equal(line.roles.replace(/s/g, ""), "u", JSON.stringify(line));
    assert.notEqual((await bot.status()).sessionId, oldSession);
  },
);
