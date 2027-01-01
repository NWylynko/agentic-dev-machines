// A bot's schedule (ADM-202): a loop runs its prompt daily or every so often,
// in a clean chat if wanted, for Pi and Claude bots alike. A run waits while
// the bot can't take it, is never dropped, and several missed ones are one.
// The real runners, Claude Code and bot MCP server; the CLI is tested in
// packages/external-mcp/test/external-mcp.test.mjs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { nextDaily } from "../src/clock.ts";
import { noClaude, startClaudeBot, until, within } from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

const run = promisify(execFile);
const HOUR = 3_600_000;

test("a daily run happens once a day at its time on the user's clock, also when the clock changes", () => {
  const runs = (time, from, zone, count = 3) => {
    const found = [];
    for (let at = Date.parse(from); found.length < count; found.push(at))
      at = nextDaily(time, at, zone);
    return found.map((at) => new Date(at).toISOString().slice(0, 16));
  };
  const toronto = "America/Toronto";
  // Spring: 02:30 does not exist on 14 March 2027, so it runs at 03:00.
  assert.deepEqual(runs("02:30", "2027-03-13T00:00Z", toronto), [
    "2027-03-13T07:30",
    "2027-03-14T07:00",
    "2027-03-15T06:30",
  ]);
  // Autumn: 01:30 comes twice on 7 November 2027 and runs the first time.
  assert.deepEqual(runs("01:30", "2027-11-06T00:00Z", toronto), [
    "2027-11-06T05:30",
    "2027-11-07T05:30",
    "2027-11-08T06:30",
  ]);
  // The same clock time on both sides of a change.
  assert.deepEqual(runs("07:00", "2027-03-13T00:00Z", toronto), [
    "2027-03-13T12:00",
    "2027-03-14T11:00",
    "2027-03-15T11:00",
  ]);
  assert.deepEqual(runs("00:00", "2027-01-01T00:00Z", "Asia/Kolkata", 2), [
    "2027-01-01T18:30",
    "2027-01-02T18:30",
  ]);
  // Half an hour's change, on the other side of the world.
  assert.deepEqual(runs("02:15", "2027-10-02T00:00Z", "Australia/Lord_Howe"), [
    "2027-10-02T15:30",
    "2027-10-03T15:15",
    "2027-10-04T15:15",
  ]);
});

async function startPiBot(t, id) {
  const directory = await mkdtemp(join(tmpdir(), "adm-runner-loops-"));
  const lifecycle = await startBotLifecycle(
    join(directory, "management"),
    [],
    {},
    t,
  );
  const port = await unusedFixedPort();
  const start = (env = {}) =>
    startPodRunner(directory, lifecycle, {
      id,
      name: id,
      role: "bot",
      host: "127.0.0.1",
      port,
      podUid: "11111111-1111-4111-8111-111111111113",
      env: { TZ: "America/Toronto", ...env },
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
    assert.ok(answer.status < 300, `${route}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  return {
    directory,
    lifecycle,
    request,
    restart: async (env, signal) => {
      await bot.runner.stop(signal);
      bot = await start(env);
    },
    prompts: async () =>
      (
        await request("/history?after=0&limit=1000&diagnostics=true")
      ).events.filter((event) => event.kind === "user"),
  };
}

describe("loops", { concurrency: true }, () => {
  test(
    "a Pi bot makes, changes, stops, resumes and runs its own loop with saveLoop, and the loop follows it into every chat",
    { timeout: 60_000 },
    async (t) => {
      const bot = await startPiBot(t, "loops-pi-tool");
      const saveLoop = async (args) => {
        await bot.request("/input", {
          message: fauxTurn("ok", [{ tool: "saveLoop", args }]),
          requestId: randomUUID(),
        });
        await until(
          async () => (await bot.request()).status === "idle",
          "the turn is over",
        );
        const { events } = await bot.request(
          "/history?after=0&limit=1000&diagnostics=true",
        );
        const { data } = events.findLast(
          (event) => event.kind === "tool" && event.data.name === "saveLoop",
        );
        return JSON.stringify(data);
      };
      const one = async () => {
        const { loops } = await bot.request();
        assert.equal(loops.length, 1, JSON.stringify(loops));
        return loops[0];
      };
      const daily = await saveLoop({
        prompt: "write the report",
        daily: "07:00",
      });
      assert.match(daily, /07:00 America\/Toronto/, "the user's clock");
      const made = await one();
      assert.equal(
        made.nextAt,
        nextDaily("07:00", Date.now(), "America/Toronto"),
      );

      await saveLoop({ id: made.id, daily: "08:15", newChat: true });
      const changed = await one();
      assert.deepEqual(
        [changed.id, changed.daily, changed.newChat, changed.prompt],
        [made.id, "08:15", true, "write the report"],
      );
      assert.match(await saveLoop({}), /write the report.*08:15/s, "the list");
      assert.match(
        await saveLoop({ prompt: "x", daily: "25:00" }),
        /"isError":true.*HH:MM/s,
      );

      await saveLoop({ id: made.id, status: "cancelled" });
      const { conversationId } = await bot.request();
      // Stopped is paused: a new chat must not forget it.
      await bot.request("/new", {});
      assert.notEqual((await bot.request()).conversationId, conversationId);
      assert.equal((await one()).status, "cancelled");
      assert.match(
        await saveLoop({ id: made.id, run: true }),
        /"isError":true.*resume it/s,
      );
      await saveLoop({ id: made.id, status: "active" });
      const resumed = await one();
      assert.equal(resumed.status, "active");
      assert.equal(resumed.nextAt, changed.nextAt);

      // Also into a chat that branches off an earlier message.
      const [first] = await bot.prompts();
      const before = (await bot.request()).conversationId;
      await bot.request("/tree", { entryId: first.seq });
      assert.notEqual((await bot.request()).conversationId, before);
      assert.equal((await one()).id, made.id);
    },
  );

  test(
    "a Pi bot's run due during a turn waits and then has a clean chat, and runs missed over a restart are one",
    { timeout: 110_000 },
    async (t) => {
      const bot = await startPiBot(t, "loops-pi-runs");
      const fifo = join(bot.directory, "hold");
      await run("mkfifo", [fifo]);
      await bot.request("/input", {
        message: fauxTurn("the old topic", [
          { tool: "bash", args: { command: `cat ${fifo}` } },
        ]),
      });
      await until(
        async () => (await bot.request()).status === "running",
        "the turn runs",
      );
      const old = (await bot.request()).conversationId;
      const loop = await bot.request("/loops", {
        prompt: "the scheduled job",
        intervalMs: 24 * HOUR,
        nextAt: Date.now() + 500,
        newChat: true,
      });
      const waiting = await until(async () => {
        const [loop] = (await bot.request()).loops;
        return loop.waitingFor && loop;
      }, "the run waits");
      assert.match(waiting.waitingFor, /current work/);
      assert.equal((await bot.request("/runtime-status")).loops[0].id, loop.id);
      assert.equal((await bot.request()).conversationId, old);
      await writeFile(fifo, "go on\n");
      const delivered = (chat) =>
        until(
          async () => {
            const status = await bot.request();
            return (
              status.conversationId !== chat &&
              status.loops[0]?.lastAt &&
              status
            );
          },
          "the run has its own chat",
          30_000,
        );
      const first = await delivered(old);
      assert.deepEqual(
        (await bot.prompts()).map(({ data }) => data.text),
        ["the scheduled job"],
      );
      assert.equal(first.loops[0].waitingFor, undefined);
      assert.ok(first.loops[0].nextAt > Date.now() + 23 * HOUR);
      assert.equal(
        (await bot.request("/runtime-status")).clears.at(-1).by,
        "schedule",
      );

      // Run by hand: the plan stays. The runner is killed as the prompt goes
      // into its new chat, and that run must not come again after it.
      await bot.request("/loops", { id: loop.id, run: true });
      const second = await until(async () => {
        const status = await bot.request();
        return (
          status.conversationId !== first.conversationId &&
          (await bot.prompts()).length &&
          status
        );
      }, "the run by hand has its own chat");
      assert.equal(second.loops[0].nextAt, first.loops[0].nextAt);

      // Three days pass while the bot is down.
      const clock = join(bot.directory, "clock-three-days-ahead.mjs");
      await writeFile(
        clock,
        `const now = Date.now; Date.now = () => now() + ${72 * HOUR};\n`,
      );
      bot.lifecycle.renewal.aheadMs = 72 * HOUR;
      await bot.restart({ NODE_OPTIONS: `--import=${clock}` }, "SIGKILL");
      const third = await until(
        async () => {
          const status = await bot.request();
          return (
            status.loops[0].nextAt > Date.now() + 72 * HOUR &&
            status.loops[0].lastAt > Date.now() + 71 * HOUR &&
            !status.loops[0].waitingFor &&
            status
          );
        },
        "the missed runs are made up for",
        30_000,
      );
      await new Promise((resolve) => setTimeout(resolve, 2000));
      assert.equal((await bot.request()).conversationId, third.conversationId);
      assert.deepEqual(
        (await bot.prompts()).map(({ data }) => data.text),
        ["the scheduled job"],
        "one run for the missed ones",
      );
      assert.equal(
        (await bot.request("/branches")).branches.length,
        4,
        "the first chat, and one for each of the three runs",
      );
    },
  );

  test(
    "a Claude bot has loops too: its run waits for an open question and unsent text, then comes once in a clean chat",
    { timeout: 110_000, skip: noClaude },
    async (t) => {
      const id = "1005000000000000000000000000c1a0";
      const bot = await startClaudeBot(t, id);
      const tmux = (...args) => run("tmux", args, { env: bot.env });
      const path = `/v1/workspaces/${id}`;
      const saveLoop = async (args) => {
        const { result } = await bot.mcp("tools/call", {
          name: "saveLoop",
          arguments: args,
        });
        assert.equal(result.isError, false, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
      };
      const loop = await saveLoop({
        prompt: "the scheduled job",
        daily: "07:00",
        newChat: true,
      });
      assert.equal(loop.daily, "07:00");
      assert.ok(loop.nextRun, JSON.stringify(loop));
      assert.equal((await saveLoop({}))[0].id, loop.id);

      const asked = await bot.request(`${path}/input`, "POST", {
        message: "ASK about the old topic",
      });
      assert.equal(asked.status, 202, JSON.stringify(asked.body));
      await until(
        async () => (await bot.status()).status === "waiting",
        "Claude asks its question",
      );
      const { sessionId } = await bot.status();
      await saveLoop({ id: loop.id, run: true });
      const waitsFor = (what) =>
        until(
          async () => what.test((await bot.status()).loops[0].waitingFor),
          `the run waits for ${what}`,
          25_000,
        );
      await waitsFor(/an answer to the bot's question|current work/);
      assert.equal((await bot.status()).status, "waiting", "still asking");
      await bot.request(`${path}/abort`, "POST", {});
      // Two drafts: Claude can put only one aside.
      await tmux("send-keys", "-t", "=claude:", "-l", "older thought");
      await tmux("send-keys", "-t", "=claude:", "C-s");
      await until(
        async () =>
          /draft stashed/.test(
            (await tmux("capture-pane", "-p", "-t", "=claude:")).stdout,
          ),
        "the older draft is stashed",
      );
      await tmux("send-keys", "-t", "=claude:", "-l", "half a thought");
      await waitsFor(/unsent text/);
      assert.equal((await bot.status()).sessionId, sessionId);

      await tmux("send-keys", "-t", "=claude:", "C-u");
      const line = await within(
        bot.api.waitFor((entry) => entry.text?.endsWith("the scheduled job")),
        "Claude reads the job",
        30_000,
      );
      assert.equal(line.roles.replace(/s/g, ""), "u", "a chat of its own");
      const done = await until(async () => {
        const status = await bot.status();
        return status.loops[0].lastAt && status;
      }, "the run is noted");
      assert.notEqual(done.sessionId, sessionId);
      assert.equal(done.loops[0].waitingFor, undefined);
      assert.equal((await bot.runtimeStatus()).clears.at(-1).by, "schedule");
      // A bot reaches no other bot's loops: the tool names none, and the
      // lifecycle refuses (tests/lifecycle.rs).
      const stopped = await saveLoop({ id: loop.id, status: "cancelled" });
      assert.equal(stopped.status, "cancelled");
    },
  );
});
