// A Claude bot for the tests: its real runner, `adm-claude` and `claude` in a
// private tmux server, and its bot MCP server, against the fake lifecycle and
// Anthropic API.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import { startBotLifecycle, startPodRunner } from "./http-fixture.mjs";
import {
  claudeSessionRecords,
  claudeUnderTest,
} from "../../../image/claude-under-test.mjs";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const botMcp = new URL("../src/bot-mcp.ts", import.meta.url).pathname;
export const { skip: noClaude } = await claudeUnderTest({ tmux: true });

// Fails loudly instead of hanging; only in the test.
export const within = (promise, what, ms = 20000) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);

export const until = (check, what, ms) =>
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
export async function twoHoursPassFor(state) {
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
export async function startClaudeBot(t, botId, runnerEnv = {}, nodeArgs) {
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
  const startPod = () =>
    startPodRunner(directory, lifecycle, {
      id: botId,
      name: botId,
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
      harness: "claude",
      env: { ...podEnv, ...runnerEnv },
      model: null,
      nodeArgs,
    });
  const bot = await startPod();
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
    lifecycle,
    state,
    env,
    logs: () => bot.runner.errors,
    runnerPid: () => bot.runner.child.pid,
    // The runner alone, as after a crash of its process; Claude goes on.
    restartRunner: async () => {
      await bot.runner.stop();
      bot.runner = (await startPod()).runner;
    },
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
    // Claude writes a turn to its transcript a moment after it is idle.
    turnWritten: (text) =>
      until(async () => {
        const projects = join(state, "config", "projects");
        for (const project of await readdir(projects))
          for (const name of await readdir(join(projects, project))) {
            if (!name.endsWith(".jsonl")) continue;
            const lines = (
              await readFile(join(projects, project, name), "utf8")
            ).split("\n");
            const prompt = lines.findLastIndex(
              (line) => line.includes('"type":"user"') && line.includes(text),
            );
            if (
              prompt >= 0 &&
              lines.slice(prompt).some((line) => line.includes("turn_duration"))
            )
              return true;
          }
      }, `the turn of ${text} is in the transcript`),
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

/** The bot, with the hands of someone at its Claude's terminal. */
export async function botWithTerminal(t, id) {
  const bot = await startClaudeBot(t, id);
  const tmux = async (...args) =>
    (await run("tmux", args, { env: bot.env })).stdout;
  const screen = () => tmux("capture-pane", "-p", "-t", "=claude:");
  const input = (message, extra = {}) =>
    bot.request(`/v1/workspaces/${id}/input`, "POST", { message, ...extra });
  const press = (...keys) => tmux("send-keys", "-t", "=claude:", ...keys);
  const type = (text) => tmux("send-keys", "-t", "=claude:", "-l", text);
  const shows = (pattern) =>
    until(
      async () => pattern.test(await screen()),
      `Claude's screen shows ${pattern}`,
    );
  const drafted = async (text) => {
    await type(text);
    await shows(new RegExp(`\\n[❯!]\\s${text}`));
  };
  return {
    ...bot,
    tmux,
    screen,
    press,
    type,
    shows,
    drafted,
    resize: (x, y) =>
      tmux("resize-window", "-t", "=claude:", "-x", `${x}`, "-y", `${y}`),
    input,
    say: async (message, extra) => {
      const sent = await input(message, extra);
      assert.ok(sent.status < 300, `${message}: ${JSON.stringify(sent.body)}`);
      return sent.body;
    },
    /** 409, at once, with nothing typed. */
    refused: async (message, what, extra) => {
      const sent = await input(message, extra);
      assert.equal(sent.status, 409, `${what}: ${JSON.stringify(sent.body)}`);
      assert.equal(sent.body.error.code, "CLAUDE_CODE_UNSENT_TEXT", what);
      assert.match(sent.body.error.message, /[Nn]othing was typed/, what);
      assert.match(sent.body.error.message, /again later/, what);
      assert.doesNotMatch(await screen(), new RegExp(message), what);
    },
    /** The model got exactly this as a prompt of its own. */
    read: (text) =>
      within(
        bot.api.waitFor((entry) => entry.text === text),
        `Claude reads "${text}" and nothing else; it read ${JSON.stringify(bot.api.requests.map((entry) => entry.text))}`,
      ),
    neverSent: (text) =>
      assert.doesNotMatch(
        bot.api.requests.map((entry) => entry.text).join("\n"),
        new RegExp(text),
        "the draft was sent",
      ),
  };
}

/** A bot whose Claude the test starts again, and holds before its first word. */
export async function botWithSlowClaude(t, id) {
  const bot = await botWithTerminal(t, id);
  t.after(() => {
    if (!t.passed) console.log("The runner's log:", bot.logs());
  });
  const directory = await mkdtemp(join(tmpdir(), "adm-slow-claude-"));
  const held = join(directory, "held");
  const claude = (
    await run("sh", ["-c", "command -v claude"], { env: bot.env })
  ).stdout.trim();
  await writeFile(
    join(directory, "claude"),
    `#!/bin/sh\nwhile [ -e '${held}' ]; do sleep 0.1; done\nexec '${claude}' "$@"\n`,
  );
  await chmod(join(directory, "claude"), 0o755);
  const env = { ...bot.env, PATH: `${directory}${delimiter}${bot.env.PATH}` };
  t.after(() => rm(held, { force: true }));
  return {
    ...bot,
    /** As in a new Pod: Claude and its tmux server are gone. */
    holdNewClaude: async () => {
      await bot.idle();
      await writeFile(held, "");
      await bot.tmux("kill-server");
      const started = spawn(join(imageDir, "adm-claude"), ["start"], {
        env,
        stdio: ["ignore", "ignore", "inherit"],
      });
      assert.equal((await once(started, "close"))[0], 0);
      assert.equal((await bot.status()).status, "starting");
    },
    letClaudeStart: () => rm(held),
    /** How often the model was given exactly this text as a prompt. */
    timesRead: async (text) => {
      const { body } = await bot.request(
        `/v1/workspaces/${id}/history?limit=1000`,
      );
      return body.events.filter((event) => event.text === text).length;
    },
  };
}
