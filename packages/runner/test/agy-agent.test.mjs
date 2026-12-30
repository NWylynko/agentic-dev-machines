import "./host-environment.ts";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgySession } from "../src/agy-agent.ts";
import { ApiError } from "../src/types.ts";

const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);

async function makeFixture(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), "adm-agy-test-"));
  const cwd = join(root, "work");
  const stateDirectory = join(root, "state");
  const store = join(root, "fake-store");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(cwd, { recursive: true });
  await mkdir(store, { recursive: true });
  /** @type {AgySession[]} */
  const sessions = [];
  t.after(async () => {
    for (const session of sessions) await session.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    id: "ws-agy-1",
    name: "agy-test",
    role: "coding",
    environment: "pod",
    cwd,
    localRoot: root,
    model: { provider: "agy", id: "gemini-4-neon-high" },
    ...extra.config,
  };
  const createSession = (options = {}) => {
    const session = new AgySession(config, {
      command: fakeAgy,
      stateDirectory,
      env: { FAKE_AGY_STORE: store, ...extra.env, ...options.env },
      ...options,
    });
    sessions.push(session);
    return session;
  };
  const readLog = async () => {
    const text = await readFile(join(store, "log.jsonl"), "utf8").catch(
      () => "",
    );
    return text
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  };
  const fakePid = async () =>
    Number((await readFile(join(store, "pid"), "utf8")).trim());
  return {
    root,
    cwd,
    stateDirectory,
    store,
    config,
    createSession,
    readLog,
    fakePid,
  };
}

/** Event-driven wait on a directory until `check()` returns a truthy value. */
async function waitForFile(dir, check, timeoutMs = 5000) {
  const initial = await check();
  if (initial) return initial;
  return new Promise((resolve, reject) => {
    let done = false;
    const watcher = watch(dir, async () => {
      try {
        const value = await check();
        if (value && !done) {
          done = true;
          clearTimeout(timer);
          watcher.close();
          resolve(value);
        }
      } catch (error) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          watcher.close();
          reject(error);
        }
      }
    });
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        watcher.close();
        reject(new Error(`Timed out after ${timeoutMs} ms`));
      }
    }, timeoutMs);
    check().then(
      (value) => {
        if (value && !done) {
          done = true;
          clearTimeout(timer);
          watcher.close();
          resolve(value);
        }
      },
      () => {},
    );
  });
}

test("1. start launches one agy with flags/cwd/model, saves sessionId, and loads it on restart", async (t) => {
  const fx = await makeFixture(t);
  const first = fx.createSession();

  await first.start();
  await first.start(); // idempotent: still one process

  const status1 = await first.status();
  assert.equal(status1.status, "idle");
  assert.ok(status1.sessionId);

  const log1 = await fx.readLog();
  const spawns1 = log1.filter((e) => e.event === "spawn");
  assert.equal(spawns1.length, 1);
  assert.deepEqual(spawns1[0].argv, ["acp", "--dangerously-skip-permissions"]);
  assert.equal(spawns1[0].cwd, fx.cwd);

  const rpcs1 = log1.filter((e) => e.event === "rpc");
  assert.deepEqual(
    rpcs1.map((r) => r.method),
    ["initialize", "session/new", "session/set_model"],
  );
  assert.deepEqual(rpcs1[0].params, {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  assert.deepEqual(rpcs1[1].params, { cwd: fx.cwd, mcpServers: [] });
  assert.deepEqual(rpcs1[2].params, {
    sessionId: status1.sessionId,
    modelId: "gemini-4-neon-high",
  });

  await first.close();

  // A later start loads the saved sessionId instead of calling session/new.
  const second = fx.createSession();
  await second.start();
  const status2 = await second.status();
  assert.equal(status2.status, "idle");
  assert.equal(status2.sessionId, status1.sessionId);

  const log2 = await fx.readLog();
  const rpcs2 = log2.filter((e) => e.event === "rpc").slice(rpcs1.length);
  assert.deepEqual(
    rpcs2.map((r) => r.method),
    ["initialize", "session/load", "session/set_model"],
  );
  assert.deepEqual(rpcs2[1].params, {
    sessionId: status1.sessionId,
    cwd: fx.cwd,
    mcpServers: [],
  });
  assert.deepEqual(rpcs2[2].params, {
    sessionId: status1.sessionId,
    modelId: "gemini-4-neon-high",
  });
});

test("2. input sends prompts, steers while running, and dedupes requestIds across restarts", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  // Simple prompt with requestId deduplication in memory.
  const before1 = await session.historyLength();
  const admitted1 = await session.input("hello", "req-1", "steer");
  assert.deepEqual(admitted1, { status: "admitted", queued: false });
  const turn1 = await session.waitForTurn(before1, 5000);
  assert.deepEqual(turn1, {
    status: "completed",
    seq: 2,
    reply: "echo: hello",
  });

  // Same requestId again: not sent twice.
  const dup1 = await session.input("hello", "req-1", "steer");
  assert.deepEqual(dup1, { status: "admitted", queued: false });
  assert.equal(await session.historyLength(), 2);

  // Steering: hold prompt 1, refuse with whenBusy=reject, then steer with prompt 2.
  const beforeHold = await session.historyLength();
  const held = await session.input("hold", "req-hold", "steer");
  assert.deepEqual(held, { status: "admitted", queued: false });
  assert.equal((await session.status()).status, "running");

  await assert.rejects(
    () => session.input("nope", "req-rejected", "reject"),
    (err) =>
      err instanceof ApiError &&
      err.status === 409 &&
      err.code === "AGENT_BUSY",
  );

  // Steer with a second prompt that itself stays held: prompt 1 answers end_turn
  // at once, yet status MUST remain running until prompt 2 also answers!
  const steered = await session.input("steer-hold", "req-steer", "steer");
  assert.deepEqual(steered, { status: "admitted", queued: true });

  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "steered_first_answered"),
  );
  // Prompt 1 has answered end_turn, yet prompt 2 is still open: stay running.
  const stillRunning = await session.waitForTurn(beforeHold, 30);
  assert.deepEqual(stillRunning, { status: "running" });
  assert.equal((await session.status()).status, "running");

  // Release prompt 2 via SIGUSR1 and confirm waitForTurn finishes with the steered reply.
  process.kill(await fx.fakePid(), "SIGUSR1");
  const turnSteered = await session.waitForTurn(beforeHold, 5000);
  assert.deepEqual(turnSteered, {
    status: "completed",
    seq: 5,
    reply: "steered-done",
  });
  assert.equal((await session.status()).status, "idle");

  await session.close();

  // Runner restart: req-1 was already taken before restart and must NOT be sent again.
  const promptCountBefore = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;

  const restarted = fx.createSession();
  await restarted.start();
  const dupAfterRestart = await restarted.input("hello", "req-1", "steer");
  assert.deepEqual(dupAfterRestart, { status: "admitted", queued: false });

  const promptCountAfter = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;
  assert.equal(promptCountAfter, promptCountBefore);
});

test("3. status reports starting, idle, running, waiting, and error", async (t) => {
  const fx = await makeFixture(t, { env: { FAKE_AGY_HOLD_INIT: "1" } });
  const session = fx.createSession();

  const starting = session.start();
  await waitForFile(fx.store, async () => {
    try {
      return await readFile(join(fx.store, "init-held"), "utf8");
    } catch {
      return undefined;
    }
  });
  assert.equal((await session.status()).status, "starting");

  process.kill(await fx.fakePid(), "SIGUSR1");
  await starting;
  assert.equal((await session.status()).status, "idle");

  // Waiting via ask_question.
  const beforeAsk = await session.historyLength();
  await session.input("ask", "req-ask", "steer");
  const askOutcome = await session.waitForTurn(beforeAsk, 5000);
  assert.equal(askOutcome.status, "waiting");
  assert.deepEqual(askOutcome.pendingQuestions, [
    {
      question: "Pick A or B",
      multiSelect: false,
      options: [{ label: "A" }, { label: "B" }],
    },
  ]);
  const waitingStatus = await session.status();
  assert.equal(waitingStatus.status, "waiting");
  assert.equal(waitingStatus.waitingFor, "ask_question");

  // Answering the question clears waiting and runs a normal turn.
  const beforeAns = await session.historyLength();
  await session.input("A", "req-ans", "steer");
  const ansOutcome = await session.waitForTurn(beforeAns, 5000);
  assert.equal(ansOutcome.status, "completed");
  assert.equal((await session.status()).status, "idle");

  // Failed turn reports error with reason.
  const beforeFail = await session.historyLength();
  await session.input("fail", "req-fail", "steer");
  const failOutcome = await session.waitForTurn(beforeFail, 5000);
  assert.equal(failOutcome.status, "failed");
  assert.match(failOutcome.error, /model quota exceeded/);
  const errStatus = await session.status();
  assert.equal(errStatus.status, "error");
  assert.match(errStatus.error, /model quota exceeded/);
});

test("4. abort sends session/cancel notification, returns when idle, and records interruption", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  const before = await session.historyLength();
  await session.input("hold", "req-abort-hold", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );
  assert.equal((await session.status()).status, "running");

  const waitPromise = session.waitForTurn(before, 5000);
  const afterAbort = await session.abort();
  assert.equal(afterAbort.status, "idle");

  const outcome = await waitPromise;
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /interrupted/i);

  // Verify session/cancel was sent as a JSON-RPC notification (no id).
  const cancels = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/cancel",
  );
  assert.equal(cancels.length, 1);
  assert.equal(cancels[0].hasId, false);

  const hist = await session.history({ after: 0, limit: 20 });
  assert.deepEqual(hist.events, [
    { seq: 1, kind: "user", text: "hold" },
    { seq: 2, kind: "interrupted" },
  ]);

  // Aborting while already idle sends no extra session/cancel and stays idle.
  const idleAbort = await session.abort();
  assert.equal(idleAbort.status, "idle");
  const cancelsAfter = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/cancel",
  );
  assert.equal(cancelsAfter.length, 1);
});

test("5. history shapes, pagination, chunk coalescing, and session/load replay without a second copy", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  let before = await session.historyLength();
  await session.input("first", "req-h1", "steer");
  await session.waitForTurn(before, 5000);

  before = await session.historyLength();
  await session.input("multi-step: done!", "req-h2", "steer");
  await session.waitForTurn(before, 5000);

  const full = await session.history({ after: 0, limit: 10 });
  assert.deepEqual(full, {
    harness: "agy",
    events: [
      { seq: 1, kind: "user", text: "first" },
      { seq: 2, kind: "assistant", text: "echo: first" },
      { seq: 3, kind: "user", text: "multi-step: done!" },
      { seq: 4, kind: "assistant", text: "final: done!" },
    ],
    nextAfter: 4,
    hasMore: false,
  });

  const page1 = await session.history({ after: 0, limit: 2 });
  assert.deepEqual(page1, {
    harness: "agy",
    events: [
      { seq: 1, kind: "user", text: "first" },
      { seq: 2, kind: "assistant", text: "echo: first" },
    ],
    nextAfter: 2,
    hasMore: true,
  });

  const last2 = await session.history({ last: 2 });
  assert.deepEqual(last2, {
    harness: "agy",
    events: [
      { seq: 3, kind: "user", text: "multi-step: done!" },
      { seq: 4, kind: "assistant", text: "final: done!" },
    ],
    nextAfter: 4,
    hasMore: false,
    hasEarlier: true,
  });

  // State directory has only session.json and inputs.json — no second copy of history!
  const stateFiles = (await readdir(fx.stateDirectory)).sort();
  assert.deepEqual(stateFiles, ["inputs.json", "session.json"]);
  for (const name of stateFiles) {
    const raw = await readFile(join(fx.stateDirectory, name), "utf8");
    assert.doesNotMatch(raw, /echo: first/);
    assert.doesNotMatch(raw, /final: done!/);
  }

  await session.close();

  // Reopen: session/load replays the conversation into history with identical seqs.
  const reopened = fx.createSession();
  await reopened.start();
  assert.equal(await reopened.historyLength(), 4);
  assert.deepEqual(await reopened.history({ after: 0, limit: 10 }), full);
});

test("6. waitForTurn returns completed reply, running on timeout, waiting, or failed error", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  // Held turn: running before release, completed after release.
  const before = await session.historyLength();
  await session.input("hold", "req-w1", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );
  assert.deepEqual(await session.waitForTurn(before, 20), {
    status: "running",
  });

  const waiting = session.waitForTurn(before, 5000);
  process.kill(await fx.fakePid(), "SIGUSR1");
  assert.deepEqual(await waiting, {
    status: "completed",
    seq: 2,
    reply: "done: hold",
  });

  // Failed turn returns the error.
  const beforeFail = await session.historyLength();
  await session.input("fail", "req-w2", "steer");
  const failed = await session.waitForTurn(beforeFail, 5000);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /model quota exceeded/);
});

test("7. agy exit reports exit code and stderr, never loops, and next input restarts on same session", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();
  const initialSessionId = (await session.status()).sessionId;

  const before1 = await session.historyLength();
  await session.input("hello", "req-e1", "steer");
  await session.waitForTurn(before1, 5000);

  // Trigger crash.
  const beforeCrash = await session.historyLength();
  await session.input("crash", "req-crash", "steer");
  const crashOutcome = await session.waitForTurn(beforeCrash, 5000);
  assert.equal(crashOutcome.status, "failed");
  assert.match(crashOutcome.error, /42/);
  assert.match(crashOutcome.error, /fatal: fake agy crashed/);

  const statusAfterCrash = await session.status();
  assert.equal(statusAfterCrash.status, "error");
  assert.match(statusAfterCrash.error, /42/);
  assert.match(statusAfterCrash.error, /fatal: fake agy crashed/);

  // Confirm no restart loop happened.
  const spawnsAfterCrash = (await fx.readLog()).filter(
    (e) => e.event === "spawn",
  );
  assert.equal(spawnsAfterCrash.length, 1);

  // Next input restarts agy on the SAME conversation via session/load.
  const beforeResume = await session.historyLength();
  const admitted = await session.input("back again", "req-e2", "steer");
  assert.deepEqual(admitted, { status: "admitted", queued: false });
  const resumedOutcome = await session.waitForTurn(beforeResume, 5000);
  assert.equal(resumedOutcome.status, "completed");
  assert.equal(resumedOutcome.reply, "echo: back again");

  const statusAfterResume = await session.status();
  assert.equal(statusAfterResume.status, "idle");
  assert.equal(statusAfterResume.sessionId, initialSessionId);

  const spawnsAfterResume = (await fx.readLog()).filter(
    (e) => e.event === "spawn",
  );
  assert.equal(spawnsAfterResume.length, 2);
});

test("8. unknown request from agy gets JSON-RPC method not found error so agy never hangs", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  const before = await session.historyLength();
  await session.input("unknown-request", "req-unk", "steer");
  const outcome = await session.waitForTurn(before, 5000);
  assert.deepEqual(outcome, {
    status: "completed",
    seq: 2,
    reply: "got-error:-32601",
  });

  const replies = (await fx.readLog()).filter(
    (e) => e.event === "client_reply",
  );
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, "srv-1");
  assert.equal(replies[0].error.code, -32601);
});
