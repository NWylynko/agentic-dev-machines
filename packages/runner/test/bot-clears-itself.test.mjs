// A bot empties its own chat on a change of topic (ADM-211): clearChat asks
// for it during a turn, ADM does it once the turn and what is queued behind it
// are over, and the message that changed the topic is the first in the new
// chat, word for word. Real runners, Claude Code and bot MCP server.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { noClaude, startClaudeBot, until, within } from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

describe("clearChat", { concurrency: true }, () => {
  test(
    "a Pi bot's new topic is answered in a new chat, after its turn, what was queued and a killed runner",
    { timeout: 100_000 },
    async (t) => {
      const id = "clears-itself-pi";
      const directory = await mkdtemp(join(tmpdir(), "adm-clears-itself-"));
      const lifecycle = await startBotLifecycle(
        join(directory, "management"),
        [],
        {},
        t,
      );
      const port = await unusedFixedPort();
      const start = () =>
        startPodRunner(directory, lifecycle, {
          id,
          name: id,
          role: "bot",
          host: "127.0.0.1",
          port,
          podUid: "11111111-1111-4111-8111-111111111114",
        });
      let bot = await start();
      t.after(() => bot.runner.stop());
      const request = async (route = "", body) => {
        const answer = await bot.runner.request(
          `/v1/workspaces/${id}${route}`,
          body ? "POST" : "GET",
          body,
          undefined,
          bot.token,
        );
        assert.ok(answer.status < 300, JSON.stringify(answer.body));
        return answer.body;
      };
      const say = (message) =>
        request("/input", { message, requestId: randomUUID() });
      const events = async (kind) =>
        (
          await request("/history?after=0&limit=1000&diagnostics=true")
        ).events.filter((event) => event.kind === kind);
      const idle = () =>
        until(async () => (await request()).status === "idle", "idle", 30_000);
      const clearChat = (args) => ({
        tool: "clearChat",
        args: { reason: "backlog triage\nafter the review", ...args },
      });

      // The bot's setup comes first in its first chat, so this one moves to a
      // new chat, where it asks again: refused, or it would go in a circle.
      await say(fauxTurn("one", [clearChat({ continueWith: "message" })]));
      await until(
        async () =>
          (await events("assistant")).at(-1)?.data.text === "one" &&
          (await request("/runtime-status")).clears?.length === 1,
        "the first message has a chat of its own",
      );
      await idle();
      assert.match(
        JSON.stringify((await events("tool")).map(({ data }) => data)),
        /already the first in this chat/,
      );
      const old = (await request()).conversationId;
      await request("/loops", { prompt: "hourly", intervalMs: 3_600_000 });

      // The new topic: its turn goes on after the call, with a message queued.
      const goOn = join(directory, "go-on");
      const topic = fauxTurn("two", [
        clearChat({ continueWith: "message" }),
        {
          tool: "bash",
          args: { command: `until [ -e ${goOn} ]; do sleep 0.1; done` },
        },
      ]);
      await say(topic);
      await until(async () => {
        const { loops } = await request();
        return loops.some((loop) => loop.once && loop.waitingFor);
      }, "the clear waits for the turn");
      await say("queued behind it");
      assert.equal((await request()).conversationId, old);
      await bot.runner.stop("SIGKILL");
      bot = await start();
      await writeFile(goOn, "");
      await until(
        async () => (await request()).conversationId !== old,
        "a new chat",
        30_000,
      );
      const [first, ...more] = await until(async () => {
        const found = await events("user");
        return found.length && found;
      }, "the message is there");
      assert.ok(first.data.text.startsWith(topic), first.data.text);
      assert.match(
        first.data.text.slice(topic.length),
        /You started this chat yourself, .*: backlog triage after the review/,
      );
      assert.deepEqual(more, []);
      await idle();
      const { conversationId, loops } = await request();
      assert.notEqual(conversationId, old);
      assert.deepEqual(
        loops.map((loop) => loop.prompt),
        ["hourly"],
      );
      const { clears } = await request("/runtime-status");
      assert.deepEqual(
        clears.map(({ by, reason }) => [by, reason]),
        Array(2).fill(["bot", "backlog triage after the review"]),
      );
      // Nothing was lost: the queued message had its turn in the old chat.
      const { branches } = await request("/branches");
      assert.equal(branches.length, 3);
      await bot.runner.request(
        `/v1/workspaces/${id}/branch`,
        "PUT",
        { conversationId: old },
        undefined,
        bot.token,
      );
      assert.ok(
        (await events("user")).some(
          ({ data }) => data.text === "queued behind it",
        ),
      );
    },
  );

  test(
    "a Claude bot's new topic is answered in a new chat, and a finished job leaves an empty one",
    { timeout: 100_000, skip: noClaude },
    async (t) => {
      const id = "c1ea0000000000000000000000000211";
      const bot = await startClaudeBot(t, id);
      const say = async (message) => {
        const answer = await bot.request(`/v1/workspaces/${id}/input`, "POST", {
          message,
        });
        assert.equal(answer.status, 202, JSON.stringify(answer.body));
      };
      const reads = (test, what) => within(bot.api.waitFor(test), what, 30_000);
      const call = (args) =>
        `CALL:mcp__bot__clearChat ${JSON.stringify({ reason: "a new job", ...args })}`;

      await say("the old topic");
      await reads((entry) => entry.text === "the old topic", "the old topic");
      await bot.idle();
      await bot.turnWritten("the old topic");
      const { sessionId } = await bot.status();
      const topic = call({ continueWith: "message" });
      await say(topic);
      const fresh = await reads(
        (entry) =>
          entry.text?.includes(topic) && entry.roles.replace(/s/g, "") === "u",
        "the topic comes first in a new chat",
      );
      assert.match(fresh.text, /You started this chat yourself, .*: a new job/);
      // Asked again there, by the same words: refused, and no circle.
      await reads(
        (entry) =>
          JSON.stringify(entry.body?.messages ?? []).includes(
            "already the first in this chat",
          ),
        "the second call is refused",
      );
      await bot.idle();
      const second = await bot.status();
      assert.notEqual(second.sessionId, sessionId);
      assert.deepEqual(second.loops, []);

      await say(call({ reason: "all done", continueWith: "nothing" }));
      await until(
        async () => (await bot.runtimeStatus()).clears?.length === 2,
        "the finished job's chat is emptied",
        30_000,
      );
      assert.equal((await bot.status()).promptCache.state, "empty");
      const { clears } = await bot.runtimeStatus();
      assert.deepEqual(
        clears.map(({ by, reason }) => [by, reason]),
        [
          ["bot", "a new job"],
          ["bot", "all done"],
        ],
      );
      await until(
        async () => !(await bot.status()).loops.length,
        "nothing is left to do",
      );
    },
  );
});
