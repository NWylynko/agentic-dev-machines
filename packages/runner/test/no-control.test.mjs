// A bot created with --no-control (ADM-378) isn't shown the tools it can't use
// and isn't told about them; its schedule and chat stay its own. What it may do
// is the lifecycle's to decide: tests/lifecycle/no_control.rs. A Claude bot's
// prompt is in image/claude-diet.test.mjs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RECEIVED_BOT_MESSAGES_NOTE } from "../src/bot-messages.ts";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  nextEvent,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

/** Words that only a bot with control has a use for. */
const control =
  /coding agent|Agents? you manage|listAgents|messageBot|listBots/;

test(
  "a Pi bot without control has its own tools, is told of no others, and still reads a bot's message",
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-no-control-"));
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      {},
      t,
    );
    const bots = [];
    t.after(() => Promise.all(bots.map((bot) => bot.runner.stop())));
    for (const [index, name] of ["boss", "reader"].entries())
      bots.push(
        await startPodRunner(directory, lifecycle, {
          id: `${name}-id`,
          name,
          role: "bot",
          host: `127.0.0.${index + 1}`,
          port,
          podUid: `${index + 1}`.repeat(8) + "-1111-4111-8111-111111111111",
          noControl: name === "reader",
        }),
      );
    const [boss, reader] = bots;
    const input = async (bot, message, requestId) => {
      const sent = await fetch(
        `${bot.runner.url}/v1/workspaces/${bot.workspace.id}/input`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${bot.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ message, requestId }),
        },
      );
      assert.equal(sent.status, 202);
    };
    const event = (bot, wanted) =>
      nextEvent(
        bot.runner,
        bot.workspace.id,
        wanted,
        0,
        true,
        20000,
        bot.token,
      );
    const inspected = async (bot) => {
      await input(bot, "/faux-inspect-system-prompt", "inspect");
      const { data } = await event(
        bot,
        (entry) =>
          entry.kind === "assistant" && entry.data.text.includes('"sections"'),
      );
      return JSON.parse(data.text).at(-1);
    };

    const ordinary = await inspected(boss);
    const limited = await inspected(reader);
    const lost = ordinary.tools.filter((name) => !limited.tools.includes(name));
    assert.deepEqual(lost.sort(), [
      "abortAgent",
      "adoptAgent",
      "configureAgentModel",
      "createAgent",
      "destroyAgent",
      "listAgents",
      "listBots",
      "messageBot",
      "monitorAgent",
      "monitorAgentOperation",
      "promptAgent",
      "resumeAgent",
      "saveAgentGoal",
      "saveAgentLoop",
      "startAgent",
      "stopAgent",
    ]);
    for (const name of [
      "bash",
      "clearChat",
      "saveGoal",
      "saveLoop",
      "saveProfile",
      "scheduleWakeup",
      "sendMessage",
    ])
      assert.ok(limited.tools.includes(name), `${name} in ${limited.tools}`);
    const told = JSON.stringify(limited.content);
    assert.ok(
      limited.content["bot-profile"].includes(RECEIVED_BOT_MESSAGES_NOTE),
    );
    assert.doesNotMatch(told, control);
    assert.match(JSON.stringify(ordinary.content), control);

    await input(
      reader,
      fauxTurn("ok", [
        {
          tool: "scheduleWakeup",
          args: { delaySeconds: 3600, reason: "hourly", prompt: "Look again." },
        },
      ]),
      "wakeup",
    );
    const armed = await event(
      reader,
      (entry) => entry.kind === "tool" && entry.data.name === "scheduleWakeup",
    );
    assert.equal(armed.data.isError, false, armed.data.text);

    await input(
      boss,
      fauxTurn("ok", [
        { tool: "messageBot", args: { bot: "reader", text: "New source." } },
      ]),
      "message",
    );
    const sent = await event(
      boss,
      (entry) => entry.kind === "tool" && entry.data.name === "messageBot",
    );
    assert.match(sent.data.text, /^Delivered to bot reader\. It can't answer/);
    await event(
      reader,
      (entry) =>
        entry.kind === "user" && entry.data.text.includes("> New source."),
    );
  },
);

test(
  "the MCP server of a Claude bot without control has only its schedule and its chat",
  { timeout: 20000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "adm-no-control-mcp-"));
    const config = join(directory, "bot.json");
    await writeFile(
      config,
      JSON.stringify({
        id: "reader-id",
        name: "reader",
        role: "bot",
        harness: "claude",
        environment: "pod",
        localRoot: directory,
        noControl: true,
      }),
    );
    const server = spawn(
      process.execPath,
      [new URL("../src/bot-mcp.ts", import.meta.url).pathname],
      {
        env: {
          PATH: process.env.PATH,
          ADM_LIFECYCLE_URL: "http://127.0.0.1:1",
          ADM_WORKSPACE_CONFIG: config,
        },
        stdio: ["pipe", "pipe", "inherit"],
      },
    );
    let output = "";
    server.stdout.on("data", (chunk) => (output += chunk));
    const closed = once(server, "close");
    for (const [id, method, params] of [
      [1, "tools/list", {}],
      [2, "tools/call", { name: "listAgents", arguments: {} }],
    ])
      server.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    server.stdin.end();
    await closed;
    const answers = output.trim().split("\n").map(JSON.parse);
    const answer = (id) => answers.find((entry) => entry.id === id).result;
    assert.deepEqual(
      answer(1)
        .tools.map((tool) => tool.name)
        .sort(),
      ["clearChat", "saveLoop", "scheduleWakeup"],
    );
    assert.doesNotMatch(JSON.stringify(answer(1)), control);
    assert.equal(answer(2).isError, true);
    assert.match(answer(2).content[0].text, /unknown tool listAgents/);
  },
);
