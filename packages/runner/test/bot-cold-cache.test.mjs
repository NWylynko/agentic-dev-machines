// A Pi bot whose prompt cache has expired starts its next turn in a new
// conversation instead of resending the whole history uncached (TASK-149).
// Its goals, loops and pending wakeup move with it. Runs the real runner with
// the faux model. A faux turn plan sets its answer's timestamp and provider,
// so a test makes the last model call old, on any provider, without sleeping
// through a cache lifetime.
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

// The attach stream ends when the bot switches conversations: follow the
// new one from its start.
async function nextEventAcrossSwitch(agent, predicate) {
  for (;;) {
    try {
      return await nextEvent(agent.runner, agent.id, predicate, 0, true, 10000);
    } catch (error) {
      if (!/Event stream ended/.test(error.message)) throw error;
    }
  }
}

const nextUserText = (agent, text) =>
  nextEventAcrossSwitch(
    agent,
    (event) => event.kind === "user" && event.data.text === text,
  );

// One finished turn whose model call happened `idleMs` ago on `provider`.
async function oldTurn(agent, idleMs, provider = "anthropic", answer) {
  answer ??= `${provider} answered ${idleMs} ms ago`;
  await agent.runner.request(agent.path + "/input", "POST", {
    message:
      "/faux " +
      JSON.stringify({ answer, provider, timestamp: Date.now() - idleMs }),
  });
  await nextEventAcrossSwitch(
    agent,
    (event) => event.kind === "assistant" && event.data.text === answer,
  );
  return (await agent.runner.request(agent.path)).body.conversationId;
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

// openai has no end-to-end case: it is timed like anthropic.
test("openai's prompt cache lives 5 min, like anthropic's", () => {
  const at = (idle) =>
    promptCacheDecision("openai", Date.now() - idle, Date.now()).fresh;
  assert.equal(at(minutes(6)), true);
  assert.equal(at(minutes(4)), false);
});

test(
  "a bot prompted past its cache lifetime starts a new conversation that takes its goals, loops and wakeup",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "cold-prompt");
    const old = await oldTurn(bot, minutes(6));
    // For adm list, a bot's too (ADM-263): since its last answer.
    const { idleSeconds } = (
      await bot.runner.request(bot.path + "/runtime-status")
    ).body;
    assert.ok(idleSeconds >= 360 && idleSeconds < 400, String(idleSeconds));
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
    // With the wakeup, because the next scheduleWakeup replaces it (ADM-185).
    const [first, ...others] = await userTexts(bot);
    assert.ok(
      first.startsWith(
        `${freshConversationNotice}\n\nreport from an agent\n\n[ADM] You set a wakeup before`,
      ) && first.endsWith("\n\nlook again"),
      first,
    );
    assert.deepEqual(others, []);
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
      /adm runner: bot cold-prompt started a new conversation after 6 min idle \(cache lifetime 5 min for anthropic\)/,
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
    // The schedule is the bot's: it comes along to the old chat too (ADM-202).
    assert.deepEqual(previous.goals, fresh.goals);
    assert.deepEqual(
      previous.loops.map((item) => item.id),
      fresh.loops.map((item) => item.id),
    );
    assert.equal(previous.wakeup.id, fresh.wakeup.id);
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

test(
  "an xai bot keeps its conversation at 19 min idle and starts a new one at 21 min",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "xai-bot");
    const first = await oldTurn(bot, minutes(19), "xai");
    const kept = await oldTurn(bot, minutes(21), "xai", "second answer");
    assert.equal(kept, first, "19 min idle: the same conversation");
    assert.doesNotMatch(bot.runner.errors, /new conversation/);
    await bot.runner.request(bot.path + "/input", "POST", {
      message: "after 21 min",
    });
    await nextUserText(bot, `${freshConversationNotice}\n\nafter 21 min`);
    assert.notEqual(
      (await bot.runner.request(bot.path)).body.conversationId,
      first,
      "21 min idle: a new conversation",
    );
    assert.match(
      bot.runner.errors,
      /adm runner: bot xai-bot started a new conversation after 21 min idle \(cache lifetime 20 min for xai\)/,
    );
  },
);

test(
  "a bot on a provider with no known cache lifetime keeps its conversation and says so once",
  { timeout: 30000 },
  async (t) => {
    const bot = await startAgent(t, "unknown-cache");
    const first = await oldTurn(bot, minutes(120), "someone-else");
    // Two more turns, each after the last answer was 2 h old.
    await oldTurn(bot, minutes(120), "someone-else", "second answer");
    const last = await oldTurn(bot, minutes(120), "someone-else", "third");
    assert.equal(last, first);
    assert.equal((await branches(bot)).length, 1);
    assert.equal(
      bot.runner.errors.match(/no prompt-cache lifetime known/g)?.length,
      1,
      bot.runner.errors,
    );
    assert.match(
      bot.runner.errors,
      /adm runner: bot unknown-cache keeps its conversation after 120 min idle: no prompt-cache lifetime known for someone-else/,
    );
  },
);
