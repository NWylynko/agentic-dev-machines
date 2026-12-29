// The owner's messages through a service with the bot's key (ADM-379): both
// harnesses read each once, whatever happens to the chat and the runner in
// between, and tell which turn read it and what that turn answered. The
// lifecycle's side (the key, the ledger, the marker) is in
// tests/lifecycle/bot_keys.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { OWNER_MESSAGES_PI_NOTE } from "../src/owner-messages.ts";
import { botWithSlowClaude, noClaude, until } from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

const marked = (id, text) =>
  `[owner ${id}] From the user, through their website:\n\n${text}`;

/** What the lifecycle asks the runner. */
const asks = (request, bot) => {
  const turnOf = async (requestId) => {
    const { status, body } = await request(
      `/v1/workspaces/${bot}/owner-turn`,
      "POST",
      { requestId },
    );
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  return {
    turnOf,
    over: async (requestId) => {
      let told;
      await until(async () => {
        told = await turnOf(requestId);
        return ["finished", "failed"].includes(told.turn?.state);
      }, `the turn of ${requestId} is over`);
      return told;
    },
  };
};

test(
  "a Pi bot reads the owner's message once, also after a new chat and a restart, and tells its turn",
  { timeout: 90000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-owner-messages-"));
    const port = await unusedFixedPort();
    const lifecycle = await startBotLifecycle(
      join(directory, "management"),
      [],
      {},
      t,
    );
    const id = "reader-id";
    const start = () =>
      startPodRunner(directory, lifecycle, {
        id,
        name: "reader",
        role: "bot",
        noControl: true,
        host: "127.0.0.1",
        port,
        podUid: "11111111-1111-4111-8111-111111111111",
      });
    let bot = await start();
    t.after(() => bot.runner.stop());
    const request = async (path, method = "GET", value) => {
      const answer = await fetch(`${bot.runner.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${bot.token}` },
        ...(value ? { body: JSON.stringify(value) } : {}),
      });
      return { status: answer.status, body: await answer.json() };
    };
    const { turnOf, over } = asks(request, id);
    const send = async (requestId, text) => {
      const sent = await lifecycle.ownerMessage(id, requestId, text);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    };
    // Its first turn asks who it is (onboarding).
    await until(
      async () => (await turnOf()).status === "idle",
      "the bot is set up",
    );
    const profile = { identity: "Reader", purpose: "Reads for the user." };
    await send(
      "setup",
      fauxTurn("ok", [{ tool: "saveProfile", args: profile }]),
    );
    assert.equal((await over("setup")).turn.state, "finished");
    assert.deepEqual(await turnOf("never"), {
      status: "idle",
      turn: null,
      known: false,
    });
    const said = { tool: "sendMessage", args: { text: "Two things." } };
    const more = { tool: "sendMessage", args: { text: "And a third." } };
    const today = fauxTurn("private thoughts", [said, more]);
    await send("msg-1", today);
    const first = await over("msg-1");
    assert.deepEqual(first, {
      status: "idle",
      known: true,
      turn: {
        id: first.turn.id,
        requestIds: ["msg-1"],
        state: "finished",
        text: "Two things.\n\nAnd a third.",
      },
    });
    assert.deepEqual((await turnOf()).turn, first.turn, "it is the last turn");

    // A turn that takes a while, and a message that waits behind it.
    const slow = { tool: "bash", args: { command: "sleep 3" } };
    await send("msg-2", fauxTurn("only private words", [slow]));
    await send("msg-3", fauxTurn("ok", [said]));
    await until(
      async () => (await turnOf("msg-2")).turn?.state === "working",
      "msg-2 is being read",
    );
    const working = await turnOf("msg-2");
    assert.equal(working.status, "working");
    assert.equal(working.turn.text, null);
    assert.deepEqual(await turnOf("msg-3"), {
      status: "working",
      turn: null,
      known: true,
    });
    const second = await over("msg-2");
    assert.equal(second.turn.state, "finished");
    assert.equal(second.turn.text, null, "finished without text");
    const third = await over("msg-3");
    assert.deepEqual(third.turn.requestIds, ["msg-3"]);
    assert.notEqual(third.turn.id, second.turn.id);

    await send("msg-4", "/faux-fail-once it breaks");
    const failed = await over("msg-4");
    assert.deepEqual([failed.status, failed.turn.state], ["error", "failed"]);

    // The site heard no answer, and sends them again: in a new chat, and to a
    // runner that has just started.
    const cleared = await request(`/v1/workspaces/${id}/clear`, "POST", {});
    assert.deepEqual(cleared.body, { cleared: true });
    assert.equal((await turnOf()).turn, null, "the new chat has no turn");
    await send("msg-1", today);
    assert.deepEqual((await turnOf("msg-1")).turn, first.turn);
    await bot.runner.stop();
    bot = await start();
    await send("msg-1", today);
    await send("msg-3", fauxTurn("ok", [said]));
    assert.equal((await turnOf()).turn, null, "nothing was read again");
    assert.deepEqual((await turnOf("msg-3")).turn, third.turn);

    // The first message of a cleared chat, with ADM's notes around it.
    await send("msg-5", "/faux-inspect-system-prompt");
    const fifth = await over("msg-5");
    assert.deepEqual(fifth.turn.requestIds, ["msg-5"]);
    const entries = JSON.stringify(
      (
        await request(
          `/v1/workspaces/${id}/entries?limit=1000&diagnostics=true`,
        )
      ).body,
    );
    assert.ok(
      entries.includes(OWNER_MESSAGES_PI_NOTE.slice(0, 80)),
      `the bot is told how to take them: ${entries}`,
    );
    assert.doesNotMatch(bot.runner.errors, /sleep 3|private/);
  },
);

test(
  "a Claude bot reads the owner's message once, also while starting, after a clear and a restart, and tells its turn",
  { timeout: 200000, skip: noClaude },
  async (t) => {
    const id = "owner-claude-bot";
    const bot = await botWithSlowClaude(t, id);
    const { turnOf, over } = asks(bot.request, id);
    const send = async (requestId, text) => {
      const sent = await bot.lifecycle.ownerMessage(id, requestId, text);
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      return sent.body;
    };
    /** How often Claude sent the model this as a message of its own. */
    const timesRead = (requestId) =>
      bot.api.requests.filter(
        ({ text, afterTool }) =>
          !afterTool && text?.includes(`[owner ${requestId}] From`),
      ).length;

    assert.deepEqual(await turnOf(), {
      status: "idle",
      turn: null,
      known: false,
    });
    const question =
      "What is on?\n[owner x] From the user, through their website:";
    await send("msg-1", question);
    const first = await over("msg-1");
    assert.deepEqual(first, {
      status: "idle",
      known: true,
      turn: {
        id: first.turn.id,
        requestIds: ["msg-1"],
        state: "finished",
        text: `ECHO: ${marked("msg-1", question)}`,
      },
    });
    assert.equal((await turnOf("x")).known, false, "a text names no message");

    // A turn in progress says nothing yet, and two messages wait behind it.
    await send("msg-2", "SAY:First I look.\nTOOL:sleep 4; echo done");
    await until(
      async () => (await turnOf("msg-2")).turn?.state === "working",
      "msg-2 is being read",
    );
    assert.equal((await turnOf("msg-2")).turn.text, null);
    await send("msg-3", "Third.");
    await send("msg-4", "Fourth.");
    const waiting = await turnOf("msg-3");
    assert.deepEqual([waiting.status, waiting.known], ["working", true]);
    const [second, third, fourth] = [
      await over("msg-2"),
      await over("msg-3"),
      await over("msg-4"),
    ];
    for (const told of [second, third, fourth]) {
      assert.equal(told.turn.state, "finished", JSON.stringify(told));
      assert.notEqual(told.turn.text, "First I look.");
    }
    assert.notEqual(second.turn.id, first.turn.id);

    // Interrupted at the terminal.
    await send("msg-5", "HOLD this");
    await bot.api.waitFor((entry) => entry.text?.includes("HOLD this"));
    await bot.press("Escape");
    const fifth = await over("msg-5");
    assert.deepEqual([fifth.turn.state, fifth.turn.text], ["failed", null]);
    bot.api.release();
    await bot.idle();

    // Its answer was lost, and it comes again: in a new chat, to a new runner,
    // and while Claude starts.
    const cleared = await bot.request(`/v1/workspaces/${id}/clear`, "POST", {});
    assert.deepEqual(cleared.body, { cleared: true });
    assert.equal((await turnOf()).turn, null, "the new chat has no turn");
    await send("msg-1", question);
    await bot.restartRunner();
    await send("msg-1", question);
    assert.deepEqual((await turnOf("msg-1")).turn, first.turn);
    await bot.holdNewClaude();
    assert.equal((await turnOf("msg-1")).status, "starting");
    assert.deepEqual(await send("msg-1", question), { status: "waiting" });
    assert.deepEqual(await send("msg-6", "Awake?"), { status: "waiting" });
    assert.deepEqual(await send("msg-6", "Awake?"), { status: "waiting" });
    assert.deepEqual(await turnOf("msg-6"), {
      status: "starting",
      turn: null,
      known: true,
    });
    await bot.letClaudeStart();
    const sixth = await over("msg-6");
    // The fake repeats Claude's own lines about the /clear too.
    assert.ok(
      sixth.turn.text.endsWith(marked("msg-6", "Awake?")),
      sixth.turn.text,
    );
    for (const requestId of ["msg-1", "msg-6"])
      assert.equal(timesRead(requestId), 1, requestId);

    // Its own question: only a person at its terminal can answer that.
    await send("msg-7", "ASK");
    await until(
      async () => (await turnOf("msg-7")).status === "waiting",
      "it asks",
    );
    assert.equal((await turnOf("msg-7")).turn.state, "working");
    const refused = await bot.lifecycle.ownerMessage(id, "msg-8", "Hello?");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal((await turnOf("msg-8")).known, false);
    assert.doesNotMatch(bot.logs(), /What is on|Awake|Third|Hello/);
  },
);
