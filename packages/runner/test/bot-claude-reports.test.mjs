// A Claude bot (harness claude, TASK-255) runs no Pi agent: every coding
// agent it manages reports back to its Claude, typed into Claude's session,
// whether the bot's Claude created it or `adm create --manager` named the
// bot, and with no per-agent marker file. Pi-only routes answer 409. Runs the real bot
// and coding runners against the bot lifecycle fixture, the real bot MCP
// server, and the real `adm-claude` and `claude` in a private tmux server
// against the fake Anthropic API.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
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
const { skip } = await claudeUnderTest({ tmux: true });

// Fails loudly instead of hanging; only in the test.
const within = (promise, what, ms = 20000) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);

test(
  "every agent a Claude bot manages reports to its Claude, and the bot refuses Pi-only routes",
  { timeout: 90000, skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-bot-claude-reports-"));
    const api = startTuiFake();
    await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));
    const workspaces = [];
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      workspaces,
      {},
      t,
    );
    const botId = "claude-bot";
    const home = join(directory, botId, "home");
    const state = join(directory, botId, ".adm", "claude");
    await mkdir(join(directory, "tmux"));
    // One tmux server for the bot runner and adm-claude, like the Pod's.
    const podEnv = {
      TMUX_TMPDIR: join(directory, "tmux"),
      ADM_CLAUDE_STATE: state,
    };
    const bot = await startPodRunner(directory, lifecycle, {
      id: botId,
      name: "claude-bot",
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111111",
      harness: "claude",
      env: podEnv,
    });
    const botToken = join(directory, "management", `${botId}-token`);
    const workspaceFile = join(directory, "bot-workspace.json");
    await mkdir(home, { recursive: true });
    await writeFile(
      workspaceFile,
      JSON.stringify({
        id: botId,
        name: "claude-bot",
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
      ADM_LIFECYCLE_TOKEN_FILE: botToken,
      ADM_RUNTIME_PORT: String(port),
      ADM_WORKSPACE_CONFIG: workspaceFile,
      ADM_BOT_MCP: botMcp,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    const targets = [];
    t.after(async () => {
      await Promise.all([
        bot.runner.stop(),
        ...targets.map((target) => target.runner.stop()),
      ]);
      await run("tmux", ["kill-server"], { env }).catch(() => {});
      api.server.closeAllConnections();
      await new Promise((resolve) => api.server.close(resolve));
    });

    // Nick opened the bot's Claude with adm claude and trusted ~ already.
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
    // Ready once Claude records its session as idle.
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

    // The bot's Claude creates an agent through its bot MCP server.
    const server = spawn(process.execPath, [botMcp], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    t.after(() => server.kill());
    const replies = new Map();
    createInterface({ input: server.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      replies.get(message.id)?.(message);
    });
    const created = await within(
      new Promise((resolve) => {
        replies.set(1, resolve);
        server.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "createAgent", arguments: { name: "claude-made" } } })}\n`,
        );
      }),
      "createAgent",
    );
    assert.equal(created.result.isError, false, JSON.stringify(created));
    const claudeMade = JSON.parse(created.result.content[0].text).workspaceId;

    // Both agents run with the bot as their manager: one its Claude created,
    // one named the bot with adm create --manager.
    for (const [id, name, host, podUid] of [
      [
        claudeMade,
        "claude-made",
        "127.0.0.2",
        "22222222-2222-4222-8222-222222222222",
      ],
      [
        "named-bot",
        "named-bot",
        "127.0.0.3",
        "33333333-3333-4333-8333-333333333333",
      ],
    ])
      targets.push(
        await startPodRunner(directory, lifecycle, {
          id,
          name,
          role: "coding",
          host,
          port,
          podUid,
          manager: botId,
        }),
      );
    const report = (id, text) =>
      fetch(`${lifecycle.url}/v1/workspaces/${botId}/runtime/message`, {
        method: "POST",
        headers: {
          authorization: `Bearer token-${id}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text, requestId: `${id}-1` }),
      }).then(async (response) => ({
        status: response.status,
        body: await response.text(),
      }));
    const bot409 = async (path, payload) => {
      const response = await fetch(
        `${bot.runner.url}/v1/workspaces/${botId}/${path}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${bot.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        },
      );
      return { status: response.status, body: await response.json() };
    };

    const toClaude = await report(claudeMade, "Release notes shipped.");
    assert.equal(toClaude.status, 202, toClaude.body);
    const expected = `[agent claude-made ${claudeMade}] Release notes shipped.`;
    await within(
      api.waitFor((line) => line.text === expected),
      "the bot's Claude reads the report",
    );

    const named = await report("named-bot", "Tests are green.");
    assert.equal(named.status, 202, named.body);
    await within(
      api.waitFor(
        (line) => line.text === "[agent named-bot named-bot] Tests are green.",
      ),
      "the bot's Claude reads the report of an agent it did not create",
    );
    await assert.rejects(
      access(join(state, "agents")),
      "no per-agent marker files",
    );

    // The bot's status and history are its Claude's.
    const status = await fetch(`${bot.runner.url}/v1/workspaces/${botId}`, {
      headers: { authorization: `Bearer ${bot.token}` },
    }).then((response) => response.json());
    assert.equal(status.harness, "claude", JSON.stringify(status));

    // Pi-only routes refuse; a Pi wakeup too (Claude's own, target claude,
    // is test/bot-wakeup.test.mjs).
    for (const [path, payload] of [
      ["goals", { value: { objective: "x" } }],
      ["loops", { value: { prompt: "x", intervalMs: 60000 } }],
      ["model", { provider: "faux", modelId: "faux-1" }],
      ["wakeup", { delaySeconds: 60, reason: "x", prompt: "x" }],
    ]) {
      const refused = await bot409(path, payload);
      assert.equal(refused.status, 409, `${path}: ${JSON.stringify(refused)}`);
      assert.equal(refused.body.error.code, "CLAUDE_CODE_AGENT", path);
    }
  },
);
