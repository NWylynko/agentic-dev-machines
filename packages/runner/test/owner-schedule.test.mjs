// A bot's schedule through a service with the bot's key (ADM-387), for both
// harnesses and while the bot works: what it lists, each change, and that a
// request ID never does one twice. Also `adm loops delete`'s route. The
// lifecycle's side (the key, the refusals, what it lets through) is in
// tests/lifecycle/bot_key_schedule.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { nextDaily } from "../src/clock.ts";
import { noClaude, startClaudeBot, until } from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

const run = promisify(execFile);
const HOUR = 3_600_000;
const ZONE = "America/Toronto";

/**
 * The whole of it, on a bot that is working until `release()`, has asked for a
 * new chat itself, and has nothing scheduled otherwise.
 */
async function managesItsSchedule({ id, request, release, restart, target }) {
  const path = `/v1/workspaces/${id}`;
  const ok = async (route, body) => {
    const answer = await request(
      `${path}${route}`,
      body ? "POST" : "GET",
      body,
    );
    assert.equal(answer.status, 200, `${route}: ${JSON.stringify(answer)}`);
    return answer.body;
  };
  const list = () => ok("/owner-schedule", {});
  const change = async (task, requestId, action, more = {}) =>
    (
      await ok("/owner-schedule", {
        id: task.id,
        requestId,
        action,
        ...more,
      })
    ).task;
  const refused = async (body, status, code) => {
    const answer = await request(`${path}/owner-schedule`, "POST", body);
    assert.deepEqual([answer.status, answer.body.error?.code], [status, code]);
  };
  const remove = async (task) =>
    assert.deepEqual(
      await ok("/owner-schedule", { id: task.id, action: "delete" }),
      { deleted: true },
    );
  const loopOf = async (task) =>
    (await ok("")).loops.find((loop) => loop.id === task.id);

  assert.deepEqual(
    await list(),
    { timezone: ZONE, tasks: [] },
    "its own clear of its chat is no task",
  );
  const daily = await ok("/loops", {
    prompt: "the daily job",
    daily: "07:00",
    newChat: true,
  });
  const hourly = await ok("/loops", {
    prompt: "the hourly job",
    intervalMs: HOUR,
    newChat: true,
  });
  const wakeup = await ok("/wakeup", {
    delaySeconds: 3600,
    reason: "private reason",
    prompt: "look again",
    target,
  });
  const listed = await list();
  assert.deepEqual(listed, {
    timezone: ZONE,
    tasks: [
      {
        id: daily.id,
        kind: "loop",
        prompt: "the daily job",
        daily: "07:00",
        everySeconds: null,
        newChat: true,
        state: "active",
        lastRunFailed: false,
        nextAt: daily.nextAt,
        lastAt: null,
      },
      {
        id: hourly.id,
        kind: "loop",
        prompt: "the hourly job",
        daily: null,
        everySeconds: 3600,
        newChat: true,
        state: "active",
        lastRunFailed: false,
        nextAt: hourly.nextAt,
        lastAt: null,
      },
      {
        id: wakeup.id,
        kind: "wakeup",
        prompt: "look again",
        daily: null,
        everySeconds: null,
        newChat: false,
        state: "active",
        lastRunFailed: false,
        nextAt: wakeup.at,
        lastAt: null,
      },
    ],
  });
  const [dailyTask, hourlyTask, wakeupTask] = listed.tasks;

  // Pause and resume; an ID that comes again, later too, does nothing twice.
  const paused = { ...dailyTask, state: "paused", nextAt: null };
  assert.deepEqual(await change(daily, "pause-1", "pause"), paused);
  assert.deepEqual(await change(daily, "pause-1", "pause"), paused);
  await refused(
    { id: daily.id, requestId: "run-0", action: "run" },
    409,
    "LOOP_STOPPED",
  );
  assert.deepEqual(await change(daily, "resume-1", "resume"), dailyTask);
  assert.deepEqual(await change(daily, "pause-1", "pause"), dailyTask);
  for (const other of [
    { id: daily.id, action: "resume" },
    { id: hourly.id, action: "pause" },
  ])
    await refused({ ...other, requestId: "pause-1" }, 409, "REQUEST_ID_REUSED");

  // Another time; a paused one stays paused, and resumes to that time.
  const next = (time) => nextDaily(time, Date.now(), ZONE);
  assert.deepEqual(await change(daily, "at-1", "retime", { daily: "08:15" }), {
    ...dailyTask,
    daily: "08:15",
    nextAt: next("08:15"),
  });
  const every = await change(hourly, "at-2", "retime", { everySeconds: 300 });
  assert.equal(every.everySeconds, 300);
  assert.ok(Math.abs(every.nextAt - Date.now() - 300_000) < 30_000);
  await change(hourly, "pause-2", "pause");
  assert.deepEqual(await change(hourly, "at-3", "retime", { daily: "09:30" }), {
    ...hourlyTask,
    daily: "09:30",
    everySeconds: null,
    state: "paused",
    nextAt: null,
  });
  const resumed = await change(hourly, "resume-2", "resume");
  assert.deepEqual(
    [resumed.state, resumed.nextAt],
    ["active", next("09:30")],
    "it waits for its time",
  );

  // Not its tasks, and a wakeup.
  const unknown = "00000000-0000-4000-8000-000000000001";
  for (const id of [unknown, "clear-chat", "wakeup"])
    await refused(
      { id, requestId: `no-${id}`, action: "run" },
      404,
      "LOOP_NOT_FOUND",
    );
  await refused(
    { id: wakeup.id, requestId: "no-wakeup", action: "pause" },
    409,
    "TASK_IS_WAKEUP",
  );
  await remove({ id: unknown });
  await remove({ id: "clear-chat" });
  assert.ok(await loopOf({ id: "clear-chat" }), "only the bot's own to cancel");
  assert.equal((await list()).tasks.length, 3);

  // A run waits while the bot works. Pausing drops it, so a resume doesn't
  // start it; the other loop's own run does come.
  const waits = (task) =>
    until(async () => (await loopOf(task)).waitingFor, "the run waits", 30_000);
  const due = await change(daily, "run-1", "run");
  assert.equal(due.nextAt, next("08:15"), "the plan stays");
  await waits(daily);
  await change(daily, "pause-3", "pause");
  assert.equal((await change(daily, "resume-3", "resume")).lastAt, null);
  await change(hourly, "run-2", "run");
  await change(hourly, "run-2", "run");
  await waits(hourly);

  // A loop that is due soon is deleted, and so is the wakeup.
  const gone = await ok("/loops", {
    prompt: "the deleted job",
    intervalMs: HOUR,
    nextAt: Date.now() + 2000,
  });
  const ofTheTerminal = await ok("/loops", {
    prompt: "the job deleted with adm loops delete",
    intervalMs: HOUR,
  });
  await remove(gone);
  await remove(gone);
  await remove(wakeupTask);
  const byRoute = (body) => request(`${path}/loops/delete`, "POST", body);
  const deleted = await byRoute({ id: ofTheTerminal.id });
  assert.deepEqual([deleted.status, deleted.body], [200, { deleted: true }]);
  const again = await byRoute({ id: ofTheTerminal.id });
  assert.deepEqual(
    [again.status, again.body.error.code],
    [404, "LOOP_NOT_FOUND"],
  );
  assert.equal((await ok("")).wakeup, null);
  await refused(
    { id: gone.id, requestId: "late", action: "resume" },
    404,
    "LOOP_NOT_FOUND",
  );

  await release();
  const ran = async (task, after = 0) =>
    until(
      async () => {
        const { lastAt } = await loopOf(task);
        return lastAt > after && lastAt;
      },
      "the run is delivered",
      40_000,
    );
  const first = await ran(hourly);
  assert.equal((await loopOf(daily)).lastAt, undefined, "its run was dropped");

  // The chat is another one now, and then the runner too: an ID still counts.
  assert.equal((await change(hourly, "run-2", "run")).lastAt, first);
  await restart();
  assert.equal((await change(hourly, "run-2", "run")).lastAt, first);
  await change(daily, "run-3", "run");
  await ran(daily);
  assert.equal((await loopOf(hourly)).lastAt, first, "it ran once");
  await until(() => Date.now() > gone.nextAt + 1000, "its time has passed");
  assert.deepEqual(
    (await ok("")).loops.map((loop) => loop.id).sort(),
    [daily.id, hourly.id].sort(),
  );

  await remove(hourly);
  await remove(daily);
  assert.deepEqual(await list(), { timezone: ZONE, tasks: [] });
  await refused(
    { id: hourly.id, requestId: "run-2", action: "run" },
    404,
    "LOOP_NOT_FOUND",
  );
}

describe("a bot's schedule through its key", { concurrency: true }, () => {
  test(
    "a Pi bot's is listed and changed while it works, each change once",
    { timeout: 150_000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "adm-owner-schedule-"));
      const lifecycle = await startBotLifecycle(
        join(directory, "management"),
        [],
        {},
        t,
      );
      const id = "scheduled-pi";
      const port = await unusedFixedPort();
      const start = () =>
        startPodRunner(directory, lifecycle, {
          id,
          name: id,
          role: "bot",
          noControl: true,
          host: "127.0.0.1",
          port,
          podUid: "11111111-1111-4111-8111-111111111114",
          env: { TZ: ZONE },
        });
      let bot = await start();
      t.after(() => bot.runner.stop());
      const request = async (path, method, body) =>
        bot.runner.request(path, method, body, undefined, bot.token);
      const path = `/v1/workspaces/${id}`;
      await until(
        async () => (await request(path, "GET")).body.status === "idle",
        "the bot is set up",
      );
      const fifo = join(directory, "hold");
      await run("mkfifo", [fifo]);
      await request(`${path}/input`, "POST", {
        message: fauxTurn("busy", [
          {
            tool: "clearChat",
            args: { reason: "done", continueWith: "nothing" },
          },
          { tool: "bash", args: { command: `cat ${fifo}` } },
        ]),
      });
      await until(
        async () => (await request(path, "GET")).body.loops.length === 1,
        "it asked for a new chat",
      );
      await managesItsSchedule({
        id,
        request,
        target: "pi",
        release: () => writeFile(fifo, "go on\n"),
        restart: async () => {
          await bot.runner.stop();
          bot = await start();
        },
      });
      assert.doesNotMatch(bot.runner.errors, /the (daily|hourly) job/);
    },
  );

  test(
    "a Claude bot's is listed and changed while it waits for an answer, each change once",
    { timeout: 200_000, skip: noClaude },
    async (t) => {
      const id = "1005000000000000000000000000c387";
      const bot = await startClaudeBot(t, id, { TZ: ZONE });
      const path = `/v1/workspaces/${id}`;
      await bot.request(`${path}/input`, "POST", { message: "ASK me" });
      await until(
        async () => (await bot.status()).status === "waiting",
        "Claude asks its question",
      );
      await bot.mcp("tools/call", {
        name: "clearChat",
        arguments: { reason: "done", continueWith: "nothing" },
      });
      await managesItsSchedule({
        id,
        request: bot.request,
        target: "claude",
        release: () => bot.request(`${path}/abort`, "POST", {}),
        restart: bot.restartRunner,
      });
      assert.doesNotMatch(bot.logs(), /the (daily|hourly) job/);
    },
  );
});
