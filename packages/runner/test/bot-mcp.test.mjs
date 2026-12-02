// A bot's Claude Code drives coding agents with the same tools as its Pi
// agent: `bot-mcp.ts` serves them over stdio MCP (adm-claude-mcp bot), on the
// bot Pod's identity, against the lifecycle and the agents' runners.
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

test(
  "a bot's Claude lists and prompts coding agents through the bot MCP server",
  { timeout: 45000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-bot-mcp-"));
    const workspaces = [];
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      workspaces,
      {},
      t,
    );
    const bot = {
      id: "claude-bot",
      name: "claude-bot",
      role: "bot",
      phase: "ready",
      namespace: "fixture-claude-bot",
    };
    const botToken = await lifecycle.addWorkspace(bot, "token-claude-bot");
    const botConfig = join(directory, "bot.json");
    await writeFile(
      botConfig,
      JSON.stringify({
        ...bot,
        environment: "pod",
        localRoot: join(directory, "bot-home"),
      }),
    );
    const target = await startPodRunner(directory, lifecycle, {
      id: "alpha",
      name: "project-albatross",
      role: "coding",
      host: "127.0.0.2",
      port,
      podUid: "22222222-2222-4222-8222-222222222222",
    });
    const child = spawn(process.execPath, [server], {
      env: {
        PATH: process.env.PATH,
        ADM_LIFECYCLE_URL: lifecycle.url,
        ADM_LIFECYCLE_TOKEN_FILE: botToken,
        ADM_RUNTIME_PORT: String(port),
        ADM_WORKSPACE_CONFIG: botConfig,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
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
    const exited = new Promise((_, reject) =>
      child.on("exit", (code) =>
        reject(new Error(`bot MCP server exited ${code}: ${stderr}`)),
      ),
    );
    exited.catch(() => {});
    const rpc = (method, params) => {
      const id = ++next;
      const reply = Promise.race([
        new Promise((resolve) => replies.set(id, resolve)),
        exited,
      ]);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      return reply;
    };

    const initialized = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.ok(initialized.result?.capabilities?.tools, stderr);
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );

    const listed = await rpc("tools/list", {});
    const names = listed.result.tools.map((tool) => tool.name);
    for (const name of [
      "listAgents",
      "monitorAgent",
      "promptAgent",
      "abortAgent",
      "createAgent",
      "destroyAgent",
    ])
      assert.ok(names.includes(name), `${name} in ${names}`);
    // Claude talks to the user itself: no Pi-only message or profile tools.
    for (const name of ["sendMessage", "saveProfile"])
      assert.ok(!names.includes(name), name);
    const prompt = listed.result.tools.find(
      (tool) => tool.name === "promptAgent",
    );
    assert.equal(prompt.inputSchema.type, "object");
    assert.deepEqual(prompt.inputSchema.required, ["agentId", "message"]);

    const agents = await rpc("tools/call", {
      name: "listAgents",
      arguments: {},
    });
    assert.equal(agents.result.isError, false, JSON.stringify(agents));
    assert.match(agents.result.content[0].text, /project-albatross/);

    const prompted = await rpc("tools/call", {
      name: "promptAgent",
      arguments: { agentId: "alpha", message: "Ship the release notes." },
    });
    assert.equal(prompted.result.isError, false, JSON.stringify(prompted));
    const history = await fetch(
      `${target.runner.url}/v1/workspaces/alpha/history?limit=100`,
      { headers: { authorization: `Bearer ${target.token}` } },
    ).then((response) => response.json());
    assert.ok(
      JSON.stringify(history).includes("Ship the release notes."),
      JSON.stringify(history),
    );

    const unknown = await rpc("tools/call", {
      name: "sendMessage",
      arguments: { text: "hi" },
    });
    assert.ok(
      unknown.error || unknown.result?.isError,
      JSON.stringify(unknown),
    );
  },
);
