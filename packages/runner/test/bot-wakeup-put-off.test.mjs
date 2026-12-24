// The wakeup that keeps a bot going is never lost to drafts that a person left
// in Claude's input box (ADM-201): with two, which can't both be put aside, it
// waits, and is delivered once.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  noClaude,
  startClaudeBot,
  twoHoursPassFor,
  until,
} from "./claude-bot.mjs";

const run = promisify(execFile);

test(
  "a wakeup due on a cold chat waits for a person's two drafts, over a runner restart, and is delivered once",
  { timeout: 120000, skip: noClaude },
  async (t) => {
    const botId = "claude-wakeup-draft";
    const bot = await startClaudeBot(t, botId);
    const tmux = (...args) => run("tmux", args, { env: bot.env });
    const draft = async () =>
      (await tmux("capture-pane", "-p", "-t", "=claude:")).stdout;
    const warmUp = await bot.request(`/v1/workspaces/${botId}/input`, "POST", {
      message: "warm up BIGCONTEXT",
      requestId: randomUUID(),
    });
    assert.equal(warmUp.status, 202, JSON.stringify(warmUp.body));
    await until(
      async () => (await bot.status()).promptCache?.state === "warm",
      "the cache is warm",
    );
    await bot.idle();
    const { sessionId } = await bot.status();
    await twoHoursPassFor(bot.state);
    await tmux("send-keys", "-t", "=claude:", "-l", "older thought");
    await tmux("send-keys", "-t", "=claude:", "C-s");
    await until(
      async () => /draft stashed/.test(await draft()),
      "the older draft is stashed",
    );
    await tmux("send-keys", "-t", "=claude:", "-l", "half a thought");
    await until(
      async () => /❯\shalf a thought/.test(await draft()),
      "the draft shows",
    );

    const putOff = async (reason) => {
      const wakeup = await until(async () => {
        const { wakeup } = await bot.runtimeStatus();
        return wakeup?.waitingFor && wakeup;
      }, "the wakeup is put off");
      assert.equal(wakeup.status, "pending", reason);
      assert.match(wakeup.waitingFor, /unsent text/);
      assert.match(await draft(), /❯\shalf a thought/, reason);
      assert.match(await draft(), /draft stashed/, reason);
      assert.equal((await bot.status()).sessionId, sessionId, reason);
    };
    // One that is replaced, and one that is stopped, while they wait.
    assert.equal((await bot.armDue("never: replaced")).status, 200);
    await putOff("the first");
    assert.equal((await bot.armDue("never: stopped")).status, 200);
    await putOff("its replacement");
    const stopped = await bot.request(
      `/v1/workspaces/${botId}/wakeup`,
      "POST",
      { value: { stop: true } },
    );
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.equal((await bot.runtimeStatus()).wakeup, undefined);

    const prompt = "Wake once one draft is gone.";
    assert.equal((await bot.armDue(prompt)).status, 200);
    await putOff("the third");
    await bot.restartRunner();
    await putOff("after the runner's restart");

    await tmux("send-keys", "-t", "=claude:", "C-u");
    const line = await bot.delivered(prompt);
    assert.equal(line.roles.replace(/s/g, ""), "u", JSON.stringify(line));
    assert.notEqual((await bot.status()).sessionId, sessionId);
    // Two more looks: no second delivery, and the others stay away.
    const { renewal } = bot.lifecycle;
    const seen = renewal.count;
    await until(() => renewal.count >= seen + 2, "two renewals", 30000);
    await bot.idle();
    const prompts = JSON.stringify(
      (await bot.request(`/v1/workspaces/${botId}/history?limit=1000`)).body,
    );
    assert.equal(prompts.split(`"text":"${prompt}"`).length, 2, prompts);
    assert.doesNotMatch(prompts, /never: /);
  },
);
