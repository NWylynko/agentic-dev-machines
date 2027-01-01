// `adm clear BOT` (ADM-201): empties an idle bot's chat, for a Claude and a Pi
// bot. What it must never do: cut off work, or send or lose text someone left
// unsent in Claude's input box (more in bot-draft-and-clear.test.mjs). The idle clear is in bot-idle-clear.test.mjs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { noClaude, startClaudeBot, until, within } from "./claude-bot.mjs";
import { fauxTurn, nextEvent, startRunner } from "./http-fixture.mjs";

const run = promisify(execFile);

/** Keys and screens of the bot's Claude, as someone at its terminal. */
function terminal(bot) {
  const tmux = async (...args) =>
    (await run("tmux", args, { env: bot.env })).stdout;
  const screen = () => tmux("capture-pane", "-p", "-t", "=claude:");
  return {
    tmux,
    screen,
    type: (text) => tmux("send-keys", "-t", "=claude:", "-l", text),
    press: (...keys) => tmux("send-keys", "-t", "=claude:", ...keys),
    shows: (pattern) =>
      until(
        async () => pattern.test(await screen()),
        `Claude's screen shows ${pattern}`,
      ),
  };
}

const aSecond = () => new Promise((resolve) => setTimeout(resolve, 1100));

/** For adm list (ADM-263): since the old chat's answer, not since the clear. */
function idleSinceTheAnswer({ idleSeconds }, askedAt) {
  assert.ok(
    idleSeconds >= 1 && idleSeconds <= (Date.now() - askedAt) / 1000,
    `${idleSeconds} s, asked ${Date.now() - askedAt} ms ago`,
  );
}

const say = async (bot, id, message, extra = {}) => {
  const sent = await bot.request(`/v1/workspaces/${id}/input`, "POST", {
    message,
    ...extra,
  });
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
};

test(
  "adm clear empties a Claude bot's chat, keeps its wakeup and tells the new chat about it",
  { skip: noClaude, timeout: 90_000 },
  async (t) => {
    const id = "c1ea0000000000000000000000000001";
    const bot = await startClaudeBot(t, id);
    const clear = () => bot.request(`/v1/workspaces/${id}/clear`, "POST", {});
    const nothing = await clear();
    assert.equal(nothing.status, 200, JSON.stringify(nothing.body));
    assert.equal(
      nothing.body.cleared,
      false,
      "a new chat has nothing to clear",
    );

    await aSecond();
    const askedAt = Date.now();
    await say(bot, id, "remember the old topic");
    await within(
      bot.api.waitFor((entry) => entry.text?.includes("the old topic")),
      "Claude reads the first prompt",
    );
    await bot.idle();
    await until(
      async () => (await bot.status()).promptCache.state === "warm",
      "the reply is in the transcript",
    );
    const before = await bot.status();
    const armed = await bot.request(`/v1/workspaces/${id}/wakeup`, "POST", {
      value: {
        delaySeconds: 3600,
        reason: "waiting on CI",
        prompt: "look at the pull request again",
        target: "claude",
      },
    });
    assert.equal(armed.status, 200, JSON.stringify(armed.body));

    await aSecond();
    const cleared = await clear();
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.cleared, true);
    idleSinceTheAnswer(await bot.runtimeStatus(), askedAt);
    const after = await bot.status();
    assert.notEqual(after.sessionId, before.sessionId);
    assert.equal(after.promptCache.state, "empty");
    assert.equal(after.wakeup.status, "pending");
    const { clears } = await bot.runtimeStatus();
    assert.equal(clears.length, 1, JSON.stringify(clears));
    assert.equal(clears[0].by, "person");

    // Typed by a person, not through ADM: the hook tells Claude.
    const { type, press } = terminal(bot);
    await type("a new topic");
    await press("Enter");
    const asked = await within(
      // Not Claude's own request for a title.
      bot.api.waitFor((entry) => entry.text?.endsWith("a new topic")),
      "Claude reads the prompt in the new chat",
    );
    const sent = JSON.stringify(asked.body.messages);
    assert.doesNotMatch(sent, /the old topic/);
    assert.match(sent, /look at the pull request again/);
    await bot.idle();
    await until(
      async () => (await bot.status()).promptCache.state === "warm",
      "the new chat has a reply",
    );
    await say(bot, id, "second prompt");
    const second = await within(
      bot.api.waitFor((entry) => entry.text?.includes("second prompt")),
      "Claude reads the second prompt",
    );
    assert.equal(
      JSON.stringify(second.body.messages).split("look at the pull request")
        .length - 1,
      1,
      "told once",
    );
    assert.doesNotMatch(
      JSON.stringify(second.body.messages),
      /no longer applies/,
    );
  },
);

test(
  "adm clear refuses a Claude bot that works or asks, and sends or loses none of the text left in its input box",
  { skip: noClaude, timeout: 120_000 },
  async (t) => {
    const id = "c1ea0000000000000000000000000002";
    const bot = await startClaudeBot(t, id);
    const { tmux, type, press, shows, screen } = terminal(bot);
    const clear = () => bot.request(`/v1/workspaces/${id}/clear`, "POST", {});
    const refused = async (code, what) => {
      const { sessionId } = await bot.status();
      const answer = await clear();
      assert.equal(answer.status, 409, `${what}: ${JSON.stringify(answer)}`);
      assert.equal(answer.body.error.code, code, what);
      assert.equal((await bot.status()).sessionId, sessionId, what);
    };

    await say(bot, id, "HOLD on");
    await within(
      bot.api.waitFor((entry) => entry.text?.includes("HOLD on")),
      "the turn runs",
    );
    await refused("AGENT_BUSY", "a running turn");
    bot.api.release();
    await bot.idle();
    await say(bot, id, "ASK me");
    await until(
      async () => (await bot.status()).status === "waiting",
      "Claude asks its question",
    );
    await refused("AGENT_BUSY", "an open question");
    await press("Escape");
    await bot.idle();

    const unsent = async (what, pattern, write, undo, check) => {
      await write();
      await shows(pattern);
      await check(what);
      assert.match(await screen(), pattern, `${what}: still there`);
      await undo();
      await until(
        async () => !pattern.test(await screen()),
        `${what} is gone again`,
      );
    };
    const goesPast = (...draft) =>
      unsent(...draft, async (what) => {
        const { sessionId } = await bot.status();
        const cleared = await clear();
        assert.equal(cleared.body.cleared, true, JSON.stringify(cleared.body));
        assert.notEqual((await bot.status()).sessionId, sessionId, what);
        // An empty chat has nothing to clear: the next one needs a turn, which
        // also goes past the draft.
        await say(bot, id, `after ${what}`);
        await within(
          bot.api.waitFor((entry) => entry.text?.endsWith(`| after ${what}`)),
          `Claude reads the prompt after ${what}, and nothing else`,
        );
        await bot.idle();
        await until(
          async () => (await bot.status()).promptCache.state === "warm",
          "the reply is in the transcript",
        );
      });
    const inTheWay = (...screens) =>
      unsent(...screens, (what) => refused("CLAUDE_CODE_UNSENT_TEXT", what));
    const erase = () => press("C-u", "C-u", "C-u", "C-u");
    await goesPast("a draft", /❯\smy draft/, () => type("my draft"), erase);
    await goesPast(
      "a draft with the cursor at its start",
      /❯\sother draft/,
      async () => {
        await type("other draft");
        await press("Home");
      },
      erase, // Claude puts it back with the cursor at its end
    );
    await goesPast(
      "two lines",
      /❯\sone line\n\s+another line/,
      async () => {
        await type("one line");
        await press("M-Enter");
        await type("another line");
      },
      erase,
    );
    await goesPast(
      "a paste",
      /Pasted text #1/,
      async () => {
        await tmux("set-buffer", "x\n".repeat(20));
        await tmux("paste-buffer", "-p", "-t", "=claude:");
      },
      erase,
    );
    const asked = bot.api.requests.length;
    await inTheWay(
      "shell mode",
      /! for shell mode/,
      () => type("!"),
      () => press("BSpace"),
    );
    await inTheWay(
      "the transcript view",
      /Showing detailed transcript/,
      () => press("C-o"),
      () => press("C-o"),
    );
    await tmux("copy-mode", "-t", "=claude:");
    await refused("CLAUDE_CODE_UNSENT_TEXT", "tmux's copy mode");
    await press("q");
    assert.equal(bot.api.requests.length, asked, "nothing was sent to Claude");

    const cleared = await clear();
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.cleared, true);
  },
);

test(
  "a prompt Claude only suggests in its empty input box doesn't keep adm clear from clearing",
  { skip: noClaude, timeout: 90_000 },
  async (t) => {
    const id = "c1ea0000000000000000000000000003";
    const bot = await startClaudeBot(t, id);
    const { tmux, type, press, shows } = terminal(bot);
    const first = (await bot.status()).sessionId;
    // The fixture turns suggestions off with the other background traffic.
    await tmux(
      ...["respawn-pane", "-k", "-t", "=claude:"],
      ...["-e", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="],
      ...["-e", "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=1"],
      // Without styling a suggestion looks like a draft, so ADM keeps these
      // from Claude, and forces no colours on the commands Claude runs.
      ...["-e", "CI=true", "-e", "NO_COLOR=1", "-e", "FORCE_COLOR=0"],
    );
    await until(async () => {
      const { status, sessionId } = await bot.status();
      return status === "idle" && sessionId !== first;
    }, "Claude is back with suggestions");
    for (const message of ["one", "two", "three"]) {
      await type(message);
      await press("Enter");
      await within(
        bot.api.waitFor((entry) => entry.text === message),
        `Claude reads ${message}`,
      );
      await bot.idle();
    }
    await shows(/❯\srun the tests/);
    const cleared = await bot.request(`/v1/workspaces/${id}/clear`, "POST", {});
    assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
    assert.equal(cleared.body.cleared, true);
    await bot.request(`/v1/workspaces/${id}/input`, "POST", {
      message: `TOOL:printf 'forced=%s.' "$FORCE_COLOR" | cat`,
    });
    const ran = await within(
      bot.api.waitFor((entry) => entry.afterTool),
      "Claude's command ran",
    );
    assert.match(JSON.stringify(ran.body.messages.at(-1)), /forced=\./);
  },
);

test(
  "adm clear gives a Pi bot a new chat with its goals, loops and wakeup, and refuses a busy bot and a coding agent",
  { timeout: 40_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-clear-pi-"));
    const runner = await startRunner(directory);
    t.after(() => runner.stop());
    const start = async (name, role) => {
      const path = `/v1/workspaces/${name}`;
      const made = await runner.request(path, "PUT", {
        id: name,
        name,
        role,
        localRoot: join(directory, name),
        environment: "local",
        model: { provider: "faux", id: "faux-1" },
      });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      return path;
    };
    const path = await start("pi-clear", "bot");
    const post = (route, body) => runner.request(path + route, "POST", body);

    const fifo = join(directory, "turn");
    await run("mkfifo", [fifo]);
    await aSecond();
    const askedAt = Date.now();
    await post("/input", {
      message: fauxTurn("old answer", [
        { tool: "bash", args: { command: `cat ${fifo}` } },
      ]),
    });
    const busy = await post("/clear", {});
    assert.equal(busy.status, 409, JSON.stringify(busy.body));
    await run("sh", ["-c", `echo go > ${fifo}`]);
    await nextEvent(
      runner,
      "pi-clear",
      (event) => event.kind === "assistant" && event.data.text === "old answer",
      0,
      true,
      10_000,
    );
    const goal = (await post("/goals", { description: "queue empty" })).body;
    const loop = (
      await post("/loops", { prompt: "hourly", intervalMs: 3_600_000 })
    ).body;
    await post("/wakeup", {
      delaySeconds: 1800,
      reason: "later",
      prompt: "look again",
    });
    const old = (await runner.request(path)).body.conversationId;
    await aSecond();
    const cleared = await until(async () => {
      const answer = await post("/clear", {});
      return answer.status === 200 && answer;
    }, "the turn is over");
    assert.equal(cleared.body.cleared, true);
    const now = (await runner.request(path)).body;
    assert.notEqual(now.conversationId, old);
    const report = await runner.request(`${path}/runtime-status`);
    idleSinceTheAnswer(report.body, askedAt);
    const again = await post("/clear", {});
    assert.equal(again.body.cleared, false, "nothing left to clear");
    assert.equal(now.goals[0].id, goal.id);
    assert.equal(now.loops[0].id, loop.id);
    assert.equal(now.wakeup.prompt, "look again");
    await post("/input", { message: "new topic" });
    const first = await nextEvent(
      runner,
      "pi-clear",
      (event) => event.kind === "user",
      0,
      true,
      10_000,
    );
    assert.match(first.data.text, /new topic/);
    assert.match(first.data.text, /look again/);

    const coding = await start("pi-coder", "coding");
    const refused = await runner.request(`${coding}/clear`, "POST", {});
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "NOT_A_BOT");
    // Nor the way a bot asks for it itself (ADM-211), done after its turn.
    const asked = await runner.request(`${coding}/clear`, "POST", {
      value: { reason: "a new job", continueWith: "nothing" },
    });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.equal(asked.body.error.code, "NOT_A_BOT");
    assert.deepEqual((await runner.request(coding)).body.loops, []);
  },
);
