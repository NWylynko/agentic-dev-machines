// A bot messages another bot (ADM-185): both harnesses have the tools, and a
// message is a turn that never reloads a cold conversation. The lifecycle's
// side (who may, the marker, the limit) is in tests/lifecycle.rs; here it is
// the fixture of http-fixture.mjs, and the rest is real.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OTHER_BOTS_NOTE } from "../src/bot-messages.ts";
import {
  noClaude,
  startClaudeBot,
  twoHoursPassFor,
  until,
  within,
} from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  nextEvent,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

const marked = (name, id, text) =>
  `[bot ${name} ${id}] From another bot, not from the user:\n> ${text.replaceAll("\n", "\n> ")}`;

test(
  "a Pi bot lists the other bots and messages one, which reads it as another bot's",
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-bot-messages-"));
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      {},
      t,
    );
    const bots = [];
    t.after(() => Promise.all(bots.map((bot) => bot.runner.stop())));
    for (const [index, name] of ["tracker-dev", "homelab"].entries())
      bots.push(
        await startPodRunner(directory, lifecycle, {
          id: `${name}-id`,
          name,
          role: "bot",
          host: `127.0.0.${index + 1}`,
          port,
          podUid: `${index + 1}`.repeat(8) + "-1111-4111-8111-111111111111",
        }),
      );
    const [sender, receiver] = bots;
    const input = (bot, message, requestId) =>
      fetch(`${bot.runner.url}/v1/workspaces/${bot.workspace.id}/input`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bot.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ message, requestId }),
      });
    const event = (bot, test, after = 0) =>
      nextEvent(
        bot.runner,
        bot.workspace.id,
        test,
        after,
        true,
        20000,
        bot.token,
      );
    let after = 0;
    const call = async (tool, args) => {
      const sent = await input(
        sender,
        fauxTurn("ok", [{ tool, args }]),
        tool + after,
      );
      assert.equal(sent.status, 202);
      const result = await event(
        sender,
        (entry) => entry.kind === "tool" && entry.data.name === tool,
        after,
      );
      after = result.seq;
      return result.data;
    };

    const listed = await call("listBots", {});
    assert.deepEqual(JSON.parse(listed.text), {
      bots: [
        { id: "homelab-id", name: "homelab", harness: "pi", status: "idle" },
      ],
    });
    const text = "Please deploy PR 12.\nIt is merged.";
    const sent = await call("messageBot", { bot: "homelab", text });
    assert.equal(sent.isError, false, sent.text);
    assert.match(sent.text, /Delivered to bot homelab/);
    const read = await event(
      receiver,
      (entry) =>
        entry.kind === "user" &&
        entry.data.text === marked("tracker-dev", "tracker-dev-id", text),
    );
    await event(receiver, (entry) => entry.kind === "assistant", read.seq);

    for (const bot of ["homelabb", "the homelab bot"]) {
      const unknown = await call("messageBot", { bot, text });
      assert.equal(unknown.isError, true);
      assert.ok(
        unknown.text.includes("there is no bot") && unknown.text.includes(bot),
        unknown.text,
      );
    }

    await input(receiver, "/faux-inspect-system-prompt", "inspect");
    const inspected = await event(
      receiver,
      (entry) =>
        entry.kind === "assistant" && entry.data.text.includes('"sections"'),
    );
    const { content } = JSON.parse(inspected.data.text).at(-1);
    assert.ok(content["bot-profile"].includes(OTHER_BOTS_NOTE));
  },
);

test(
  "a message reaches a Claude bot that is idle or busy, is refused at its question, and never reloads a cold conversation",
  { timeout: 120000, skip: noClaude },
  async (t) => {
    const botId = "claude-messages";
    const bot = await startClaudeBot(t, botId);
    await bot.lifecycle.addWorkspace(
      { id: "peer-id", name: "homelab", role: "bot", phase: "ready" },
      "token-peer",
    );
    await bot.lifecycle.addWorkspace(
      {
        id: "agent-id",
        name: "emails-131",
        role: "coding",
        phase: "ready",
        manager: botId,
      },
      "token-agent",
    );
    const send = async (from, text, requestId) => {
      const response = await fetch(
        `${bot.lifecycle.url}/v1/workspaces/${botId}/runtime/message`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer token-${from}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ text, requestId }),
        },
      );
      return { status: response.status, body: await response.json() };
    };
    const delivered = async (from, text, requestId) => {
      const answer = await send(from, text, requestId);
      assert.equal(answer.status, 202, JSON.stringify(answer.body));
      return answer.body;
    };
    const claudeReads = (text) =>
      within(
        bot.api.waitFor((line) => line.text?.endsWith(text)),
        `Claude reads ${text}`,
      );
    const fromPeer = (text) => marked("homelab", "peer-id", text);
    const wakeup = {
      delaySeconds: 3000,
      reason: "the release",
      prompt: "Watch release 7.\nThen tell Nick.",
    };
    const wakeupNote =
      /\n\n\[ADM\] You set a wakeup before this conversation started, and it is still pending, for \w{3} \d{4}-\d\d-\d\d \d\d:\d\d .*\. A new wakeup replaces it, so take over what you still need from its prompt:\n\nWatch release 7\.\nThen tell Nick\.$/;

    // The bot's own tools reach the other bot's name.
    const listed = await bot.mcp("tools/call", {
      name: "listBots",
      arguments: {},
    });
    assert.match(listed.result.content[0].text, /"name":"homelab"/);
    const unknown = await bot.mcp("tools/call", {
      name: "messageBot",
      arguments: { bot: "homelabb", text: "hello" },
    });
    assert.equal(unknown.result.isError, true);
    assert.match(unknown.result.content[0].text, /there is no bot homelabb/);

    // Idle, then busy: queued behind the turn.
    await delivered("peer", "warm up BIGCONTEXT", "idle");
    await claudeReads(fromPeer("warm up BIGCONTEXT"));
    await bot.idle();
    await delivered("peer", "long HOLD", "holds");
    await claudeReads(fromPeer("long HOLD"));
    assert.equal((await delivered("peer", "next", "queued")).queued, true);
    bot.api.release();
    await claudeReads(fromPeer("next"));
    await bot.idle();
    await bot.turnWritten("next");

    const armed = await bot.mcp("tools/call", {
      name: "scheduleWakeup",
      arguments: wakeup,
    });
    assert.equal(armed.result.isError, false, JSON.stringify(armed));

    // Cold: a new conversation with the message, and with the wakeup that the
    // next scheduleWakeup would replace. The same for an agent's report.
    for (const [from, seen] of [
      ["peer", (text) => fromPeer(text)],
      ["agent", (text) => `[agent emails-131 agent-id] ${text}`],
    ]) {
      const text = `from ${from}, BIGCONTEXT`;
      const before = (await bot.status()).sessionId;
      await twoHoursPassFor(bot.state);
      assert.equal((await bot.status()).promptCache.state, "cold");
      await delivered(from, text, "cold");
      const line = await within(
        bot.api.waitFor((entry) => entry.text?.includes(seen(text))),
        `the cold bot reads ${from}'s message`,
      );
      assert.equal(line.roles.replace(/s/g, ""), "u", "nothing was reloaded");
      assert.match(line.text, wakeupNote);
      await bot.idle();
      await bot.turnWritten(text);
      const after = await bot.status();
      assert.notEqual(after.sessionId, before);
      assert.equal(after.wakeup.prompt, wakeup.prompt, "still pending");
      // Sent again, it neither arrives twice nor starts another conversation.
      await delivered(from, text, "cold");
      assert.equal((await bot.status()).sessionId, after.sessionId);
    }

    // At its own question nothing is typed, and the sender hears it.
    await delivered("peer", "please ASK the user", "asks");
    await until(
      async () => (await bot.status()).status === "waiting",
      "the bot asks its question",
    );
    const refused = await send("peer", "Red", "at-the-question");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "CLAUDE_CODE_WAITING");
  },
);
