// A Pi bot whose prompt cache has expired starts its next turn in a new
// conversation instead of resending the whole history uncached (TASK-149).
// Its goals, loops and pending wakeup move with it. Runs the real runner with
// the faux model; the idle gap is the last assistant message's timestamp,
// set by the faux turn plan, so nothing sleeps through a cache lifetime.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { nextEvent, startRunner } from "./http-fixture.mjs";
import {
  freshConversationNotice,
  promptCacheDecision,
} from "../src/fresh-conversation.ts";

const minutes = (n) => n * 60_000;

async function startAgent(t, name, role = "bot") {
  const directory = await mkdtemp(join(tmpdir(), `adm-runner-${name}-`));
  const runner = await startRunner(directory);
  t.after(() => runner.stop());
  const path = `/v1/workspaces/${name}`;
  const response = await runner.request(path, "PUT", {
    id: name,
    name,
    role,
    localRoot: join(directory, "root"),
    environment: "local",
    model: { provider: "faux", id: "faux-1" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { runner, path, id: name };
}

// One finished turn whose model call happened `idleMs` ago.
async function oldTurn(agent, idleMs) {
  const answer = `answered ${idleMs} ms ago`;
  await agent.runner.request(agent.path + "/input", "POST", {
    message:
      "/faux " + JSON.stringify({ answer, timestamp: Date.now() - idleMs }),
  });
  await nextEvent(
    agent.runner,
    agent.id,
    (event) => event.kind === "assistant" && event.data.text === answer,
    0,
    true,
    10000,
  );
  return (await agent.runner.request(agent.path)).body.conversationId;
}

// The attach stream ends when the bot switches conversations: follow the
// new one from its start.
async function nextUserText(agent, text) {
  for (;;) {
    try {
      return await nextEvent(
        agent.runner,
        agent.id,
        (event) => event.kind === "user" && event.data.text === text,
        0,
        true,
        10000,
      );
    } catch (error) {
      if (!/Event stream ended/.test(error.message)) throw error;
    }
  }
}

const userTexts = async (agent, after = 0) =>
  (
    await agent.runner.request(
      agent.path + `/history?after=${after}&limit=1000&diagnostics=true`,
    )
  ).body.events
    .filter((event) => event.kind === "user")
    .map((event) => event.data.text);

const branches = async (agent) =>
  (await agent.runner.request(agent.path + "/branches")).body.branches;

const occurrences = (text, part) => text.split(part).length - 1;

test("the cache lifetimes: anthropic and openai 5 min, xai 20 min, others unknown", () => {
  const at = (provider, idle) =>
    promptCacheDecision(provider, Date.now() - idle, Date.now());
  assert.equal(at("anthropic", minutes(6)).fresh, true);
  assert.equal(at("anthropic", minutes(4)).fresh, false);
  assert.equal(at("openai", minutes(6)).fresh, true);
  assert.equal(at("openai", minutes(4)).fresh, false);
  assert.equal(at("xai", minutes(19)).fresh, false);
  const xai = at("xai", minutes(21));
  assert.equal(xai.fresh, true);
  assert.equal(xai.lifetimeMs, minutes(20));
  const unknown = at("mystery", minutes(120));
  assert.equal(unknown.fresh, false);
  assert.equal(unknown.lifetimeMs, undefined);
});

test(
  "a bot prompted past its cache lifetime starts a new conversation that takes its goals, loops and wakeup",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "cold-prompt");
    const old = await oldTurn(bot, minutes(6));
    const goal = (
      await bot.runner.request(bot.path + "/goals", "POST", {
        description: "keep the queue empty",
      })
    ).body;
    const loop = (
      await bot.runner.request(bot.path + "/loops", "POST", {
        prompt: "hourly check",
        intervalMs: minutes(60),
      })
    ).body;
    const wakeup = (
      await bot.runner.request(bot.path + "/wakeup", "POST", {
        delaySeconds: 1800,
        reason: "later",
        prompt: "look again",
      })
    ).body;

    const admitted = await bot.runner.request(bot.path + "/input", "POST", {
      message: "report from an agent",
    });
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    const fresh = (await bot.runner.request(bot.path)).body;
    assert.notEqual(fresh.conversationId, old, "a new conversation");
    assert.deepEqual(await userTexts(bot), [
      `${freshConversationNotice}\n\nreport from an agent`,
    ]);
    assert.deepEqual(
      fresh.goals.map((item) => item.id),
      [goal.id],
    );
    assert.deepEqual(
      fresh.loops.map((item) => [item.id, item.status, item.nextAt]),
      [[loop.id, "active", loop.nextAt]],
    );
    assert.equal(fresh.wakeup?.id, wakeup.id);
    assert.equal(fresh.wakeup.at, wakeup.at);
    assert.match(
      bot.runner.errors,
      /adm runner: bot cold-prompt started a new conversation after 6 min idle \(cache lifetime 5 min for faux\)/,
    );

    // The old conversation is in /resume and kept nothing. Switching back
    // waits for the new conversation's turn to end.
    await nextEvent(
      bot.runner,
      bot.id,
      (event) =>
        event.kind === "assistant" && event.data.text.startsWith("Echo:"),
      0,
      true,
      10000,
    );
    const listed = await branches(bot);
    assert.ok(listed.some((branch) => branch.conversationId === old));
    assert.equal(
      (
        await bot.runner.request(bot.path + "/branch", "PUT", {
          conversationId: old,
        })
      ).status,
      200,
    );
    const previous = (await bot.runner.request(bot.path)).body;
    assert.equal(previous.conversationId, old);
    assert.deepEqual(previous.goals, []);
    assert.deepEqual(previous.loops, []);
    assert.equal(previous.wakeup, null);
  },
);

test(
  "a bot's wakeup past the cache lifetime runs in a new conversation, notice first, and its loop moves along",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "cold-wakeup");
    const old = await oldTurn(bot, minutes(6));
    const loop = (
      await bot.runner.request(bot.path + "/loops", "POST", {
        prompt: "hourly check",
        intervalMs: minutes(60),
      })
    ).body;
    const armed = await bot.runner.request(bot.path + "/wakeup", "POST", {
      delaySeconds: 60,
      at: Date.now() + 500,
      reason: "test",
      prompt: "wake prompt",
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));
    const notice = `${freshConversationNotice}\n\nwake prompt`;
    await nextUserText(bot, notice);
    const fresh = (await bot.runner.request(bot.path)).body;
    assert.notEqual(fresh.conversationId, old);
    assert.deepEqual(await userTexts(bot), [notice]);
    assert.deepEqual(
      fresh.loops.map((item) => item.id),
      [loop.id],
    );
    assert.equal(fresh.wakeup, null, "delivered once, then cleared");
    const previous = (await branches(bot)).find(
      (branch) => branch.conversationId === old,
    );
    assert.equal(
      occurrences(previous.sessionInfo.allMessagesText, "wake prompt"),
      0,
    );
  },
);

test(
  "a bot's wakeup within the cache lifetime continues its conversation",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "warm-wakeup");
    const old = await oldTurn(bot, minutes(4));
    const loop = (
      await bot.runner.request(bot.path + "/loops", "POST", {
        prompt: "hourly check",
        intervalMs: minutes(60),
      })
    ).body;
    await bot.runner.request(bot.path + "/wakeup", "POST", {
      delaySeconds: 60,
      at: Date.now() + 500,
      reason: "test",
      prompt: "wake prompt",
    });
    await nextEvent(
      bot.runner,
      bot.id,
      (event) => event.kind === "user" && event.data.text === "wake prompt",
      0,
      true,
      10000,
    );
    const status = (await bot.runner.request(bot.path)).body;
    assert.equal(status.conversationId, old);
    assert.deepEqual(
      status.loops.map((item) => item.id),
      [loop.id],
    );
    assert.equal((await branches(bot)).length, 1);
    assert.doesNotMatch(bot.runner.errors, /new conversation/);
  },
);

test(
  "a carried loop fires once per interval in the new conversation and never in the old one",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "cold-loop");
    const old = await oldTurn(bot, minutes(6));
    await bot.runner.request(bot.path + "/loops", "POST", {
      prompt: "loop tick",
      intervalMs: 1000,
      nextAt: Date.now() + 300,
    });
    const started = Date.now();
    await nextUserText(bot, "loop tick");
    const elapsed = Date.now() - started;
    const texts = await userTexts(bot);
    assert.equal(texts[0], `${freshConversationNotice}\n\nloop tick`);
    assert.equal(texts[1], "loop tick");
    assert.ok(
      texts.length <= Math.ceil(elapsed / 1000) + 1,
      `${texts.length} ticks in ${elapsed} ms`,
    );
    const status = (await bot.runner.request(bot.path)).body;
    assert.notEqual(status.conversationId, old);
    assert.equal(
      (await branches(bot)).length,
      2,
      "one switch, not one per tick",
    );
    const previous = (await branches(bot)).find(
      (branch) => branch.conversationId === old,
    );
    assert.equal(
      occurrences(previous.sessionInfo.allMessagesText, "loop tick"),
      0,
    );
  },
);

test(
  "a coding agent never switches conversations, however old its cache",
  { timeout: 30000 },
  async (t) => {
    const agent = await startAgent(t, "cold-coding", "coding");
    const old = await oldTurn(agent, minutes(120));
    await agent.runner.request(agent.path + "/input", "POST", {
      message: "next task",
    });
    await nextEvent(
      agent.runner,
      agent.id,
      (event) => event.kind === "user" && event.data.text === "next task",
      0,
      true,
      10000,
    );
    assert.equal(
      (await agent.runner.request(agent.path)).body.conversationId,
      old,
    );
  },
);
