import "./host-environment.ts";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
    // Bound cleanup so a failing pre-fix test with an ignored SIGTERM can't hang the file.
    for (const session of sessions)
      await Promise.race([
        session.close(),
        new Promise((resolve) => setTimeout(resolve, 400).unref()),
      ]);
    for (const name of await readdir(store).catch(() => [])) {
      if (name.startsWith("alive-")) {
        try {
          process.kill(Number(name.slice("alive-".length)), "SIGKILL");
        } catch {
          // already dead
        }
      }
    }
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
      .slice(0, -1) // a line still being written has no newline yet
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
  assert.deepEqual(spawns1[0].argv, [
    "acp",
    "--dangerously-skip-permissions",
    "--add-dir",
    join(fx.stateDirectory, "instructions"),
  ]);
  assert.equal(spawns1[0].cwd, fx.cwd);

  const expectedBrowser = [
    {
      name: "browser",
      command: process.env.ADM_BROWSER_MCP ?? "/usr/local/bin/adm-browser-mcp",
      args: [join(fx.stateDirectory, "browser")],
      env: [],
    },
  ];
  const rpcs1 = log1.filter((e) => e.event === "rpc");
  assert.deepEqual(
    rpcs1.map((r) => r.method),
    ["initialize", "session/new", "session/set_model"],
  );
  assert.deepEqual(rpcs1[0].params, {
    protocolVersion: 1,
    clientCapabilities: {},
  });
  assert.deepEqual(rpcs1[1].params, {
    cwd: fx.cwd,
    mcpServers: expectedBrowser,
  });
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
    mcpServers: expectedBrowser,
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
  const admitted1 = await session.input("hello", "req-1", "steer");
  assert.equal(admitted1.status, "admitted");
  assert.equal(admitted1.queued, false);
  assert.equal(typeof admitted1.turnId, "number");
  const turn1 = await session.waitForTurn(admitted1.turnId, 5000);
  assert.deepEqual(turn1, {
    status: "completed",
    seq: 2,
    reply: "echo: hello",
  });

  // Same requestId again: not sent twice.
  const dup1 = await session.input("hello", "req-1", "steer");
  assert.deepEqual(dup1, admitted1);
  assert.equal(await session.historyLength(), 2);

  // Steering: hold prompt 1, refuse with whenBusy=reject, then steer with prompt 2.
  const held = await session.input("hold", "req-hold", "steer");
  assert.equal(held.status, "admitted");
  assert.equal(held.queued, false);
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
  assert.equal(steered.status, "admitted");
  assert.equal(steered.queued, true);
  assert.equal(steered.turnId, held.turnId);

  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "steered_first_answered"),
  );
  // Prompt 1 has answered end_turn, yet prompt 2 is still open: stay running.
  const stillRunning = await session.waitForTurn(held.turnId, 30);
  assert.deepEqual(stillRunning, { status: "running" });
  assert.equal((await session.status()).status, "running");

  // Release prompt 2 via SIGUSR1 and confirm waitForTurn finishes with the steered reply.
  process.kill(await fx.fakePid(), "SIGUSR1");
  const turnSteered = await session.waitForTurn(held.turnId, 5000);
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
  assert.equal(dupAfterRestart.status, "admitted");
  assert.equal(dupAfterRestart.queued, false);
  assert.deepEqual(await restarted.waitForTurn(dupAfterRestart.turnId, 5000), {
    status: "completed",
    seq: 2,
    reply: "echo: hello",
  });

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
  const askInput = await session.input("ask", "req-ask", "steer");
  const askOutcome = await session.waitForTurn(askInput.turnId, 5000);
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
  const ansInput = await session.input("A", "req-ans", "steer");
  const ansOutcome = await session.waitForTurn(ansInput.turnId, 5000);
  assert.equal(ansOutcome.status, "completed");
  assert.equal((await session.status()).status, "idle");

  // Failed turn reports error with reason.
  const failInput = await session.input("fail", "req-fail", "steer");
  const failOutcome = await session.waitForTurn(failInput.turnId, 5000);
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

  const held = await session.input("hold", "req-abort-hold", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );
  assert.equal((await session.status()).status, "running");

  const waitPromise = session.waitForTurn(held.turnId, 5000);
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

  const first = await session.input("first", "req-h1", "steer");
  await session.waitForTurn(first.turnId, 5000);

  const second = await session.input("multi-step: done!", "req-h2", "steer");
  await session.waitForTurn(second.turnId, 5000);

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

  // State directory has only session.json, inputs.json, and instructions/ — no second copy of history!
  const stateFiles = (await readdir(fx.stateDirectory)).sort();
  assert.deepEqual(stateFiles, ["inputs.json", "instructions", "session.json"]);
  for (const name of [
    "inputs.json",
    "session.json",
    join("instructions", "AGENTS.md"),
  ]) {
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
  const held = await session.input("hold", "req-w1", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );
  assert.deepEqual(await session.waitForTurn(held.turnId, 20), {
    status: "running",
  });

  const waiting = session.waitForTurn(held.turnId, 5000);
  process.kill(await fx.fakePid(), "SIGUSR1");
  assert.deepEqual(await waiting, {
    status: "completed",
    seq: 2,
    reply: "done: hold",
  });

  // Failed turn returns the error.
  const failInput = await session.input("fail", "req-w2", "steer");
  const failed = await session.waitForTurn(failInput.turnId, 5000);
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /model quota exceeded/);
});

test("7. agy exit reports exit code and stderr, never loops, and next input restarts on same session", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();
  const initialSessionId = (await session.status()).sessionId;

  const first = await session.input("hello", "req-e1", "steer");
  await session.waitForTurn(first.turnId, 5000);

  // Trigger crash.
  const crashInput = await session.input("crash", "req-crash", "steer");
  const crashOutcome = await session.waitForTurn(crashInput.turnId, 5000);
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
  const admitted = await session.input("back again", "req-e2", "steer");
  assert.equal(admitted.status, "admitted");
  assert.equal(admitted.queued, false);
  const resumedOutcome = await session.waitForTurn(admitted.turnId, 5000);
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

  const unk = await session.input("unknown-request", "req-unk", "steer");
  const outcome = await session.waitForTurn(unk.turnId, 5000);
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

// --- Regression tests for review faults 1..7 ---

test("fault 1: start() during slow close() and after failed start() waits for the old agy to exit", async (t) => {
  // 1a: start() called while close() is waiting on a slow SIGTERM exit.
  const fx1 = await makeFixture(t, { env: { FAKE_AGY_HOLD_SIGTERM: "1" } });
  const s1 = fx1.createSession();
  await s1.start();
  const pid1 = await fx1.fakePid();

  const closing = s1.close();
  await waitForFile(fx1.store, async () =>
    (await readdir(fx1.store)).includes(`sigterm-received-${pid1}`),
  );

  // Start a new agy while pid1 is still shutting down.
  const restarting = s1.start();
  // Give a brief event-loop turn, then release pid1.
  await new Promise((resolve) => setTimeout(resolve, 50));
  process.kill(pid1, "SIGUSR2");
  await closing;
  await restarting;

  const spawns1 = (await fx1.readLog()).filter((e) => e.event === "spawn");
  assert.equal(spawns1.length, 2);
  assert.deepEqual(spawns1[1].concurrentAlive, []);
  const pid2 = await fx1.fakePid();
  const close2 = s1.close();
  await waitForFile(fx1.store, async () =>
    (await readdir(fx1.store)).includes(`sigterm-received-${pid2}`),
  );
  process.kill(pid2, "SIGUSR2");
  await close2;

  // 1b: failed start() followed immediately by input().
  const fx2 = await makeFixture(t, {
    env: { FAKE_AGY_HOLD_SIGTERM: "1", FAKE_AGY_FAIL_MODEL_ONCE: "1" },
  });
  const s2 = fx2.createSession();
  await assert.rejects(() => s2.start(), /Unknown model ID/);
  const failedPid = await fx2.fakePid();
  await waitForFile(fx2.store, async () =>
    (await readdir(fx2.store)).includes(`sigterm-received-${failedPid}`),
  );

  const retrying = s2.input("hello after failed start", "req-f1b", "steer");
  await new Promise((resolve) => setTimeout(resolve, 50));
  process.kill(failedPid, "SIGUSR2");
  const admitted = await retrying;
  assert.equal(admitted.status, "admitted");

  const spawns2 = (await fx2.readLog()).filter((e) => e.event === "spawn");
  assert.equal(spawns2.length, 2);
  assert.deepEqual(spawns2[1].concurrentAlive, []);
  const livePid = await fx2.fakePid();
  const closeLive = s2.close();
  await waitForFile(fx2.store, async () =>
    (await readdir(fx2.store)).includes(`sigterm-received-${livePid}`),
  );
  process.kill(livePid, "SIGUSR2");
  await closeLive;
});

test("fault 2: close() called right after start() stops the in-flight start and leaves no agy running", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();

  // Call close() in the same tick as start(), before spawnProcess() has even run.
  const starting = session.start();
  await session.close();
  await starting.catch(() => {});

  // Wait briefly in case a rogue start() was still progressing past mkdir.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const alive = (await readdir(fx.store)).filter((name) =>
    name.startsWith("alive-"),
  );
  assert.deepEqual(alive, []);
});

test("fault 3: prompt is not lost when agy dies during save or runner crashes before send (including duplicate text)", async (t) => {
  // 3a: agy dies while requestId is being saved to inputs.json.
  const fx1 = await makeFixture(t);
  const s1 = fx1.createSession();
  await s1.start();
  const pid1 = await fx1.fakePid();

  // agy dies inside the save, and the session has seen it before the save ends.
  // Killing it just before input() left that to chance: a fast disk finished
  // first, and the prompt went to a dead agy as a failed turn.
  const { proc } = s1;
  const save = s1.noteInput.bind(s1);
  s1.noteInput = async (entry) => {
    s1.noteInput = save;
    await save(entry);
    process.kill(pid1, "SIGKILL");
    await proc.closedPromise;
  };
  await assert.rejects(
    s1.input("must-not-be-lost", "req-lost", "steer"),
    ApiError,
  );
  // Saved ID must have been removed so a retry actually sends the prompt!
  const saved = JSON.parse(
    await readFile(join(fx1.stateDirectory, "inputs.json"), "utf8"),
  );
  assert.equal(
    saved.some((item) => item.requestId === "req-lost"),
    false,
  );
  const admitted = await s1.input("must-not-be-lost", "req-lost", "steer");
  const outcome = await s1.waitForTurn(admitted.turnId, 5000);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.reply, "echo: must-not-be-lost");

  // 3b: runner crashes between saving inputs.json and sending to agy, with two prompts of identical text.
  const fx2 = await makeFixture(t);
  const s2 = fx2.createSession();
  await s2.start();
  const r1 = await s2.input("same-text", "req-same-1", "steer");
  const o1 = await s2.waitForTurn(r1.turnId, 5000);
  assert.equal(o1.status, "completed");
  await s2.close();

  // Simulate runner dying right after writing req-same-2 (same text as req-same-1) to inputs.json,
  // BEFORE sending session/prompt to agy.
  const inputsPath = join(fx2.stateDirectory, "inputs.json");
  const existing = JSON.parse(await readFile(inputsPath, "utf8"));
  assert.equal(existing.length, 1);
  existing.push({
    ...existing[0],
    requestId: "req-same-2",
    userOffset: 1,
  });
  await writeFile(inputsPath, JSON.stringify(existing));

  const promptsBefore = (await fx2.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;

  const s2Restarted = fx2.createSession();
  await s2Restarted.start();

  // Retrying req-same-1 must NOT send again (it IS in the replay at offset 0).
  await s2Restarted.input("same-text", "req-same-1", "steer");
  const promptsAfter1 = (await fx2.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;
  assert.equal(promptsAfter1, promptsBefore);

  // Retrying req-same-2 MUST send (it is NOT in the replay at offset 1, despite identical text).
  const r2 = await s2Restarted.input("same-text", "req-same-2", "steer");
  const o2 = await s2Restarted.waitForTurn(r2.turnId, 5000);
  assert.equal(o2.status, "completed");
  assert.equal(o2.reply, "echo: same-text");
  const promptsAfter2 = (await fx2.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;
  assert.equal(promptsAfter2, promptsBefore + 1);
});

test("fault 4: waitForTurn does not miss a finished turn when replay after restart drops interruptions", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();

  // Turn 1: length 2.
  const r1 = await session.input("first", "req-f4-1", "steer");
  await session.waitForTurn(r1.turnId, 5000);

  // Turn 2: interrupted -> in-memory length 4 (fake agy does NOT replay interruptions).
  const r2 = await session.input("hold", "req-f4-2", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );
  await session.abort();
  await session.waitForTurn(r2.turnId, 5000);

  // Turn 3: crash -> in-memory length 5 (crash prompt not saved in fake agy).
  const r3 = await session.input("crash", "req-f4-3", "steer");
  await session.waitForTurn(r3.turnId, 5000);
  const lengthBeforeRestart = await session.historyLength();
  assert.equal(lengthBeforeRestart, 5);

  // Next prompt restarts agy: session/load replays only [first, echo: first, hold] (3),
  // then adds [after, echo: after] -> length 5 (would have been <= 5 before the fix).
  const r4 = await session.input("after", "req-f4-4", "steer");
  const outcome = await session.waitForTurn(r4.turnId, 1000);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.reply, "echo: after");
});

test("fault 5: start() times out when agy hangs on initialize and sets error status", async (t) => {
  const fx = await makeFixture(t, { env: { FAKE_AGY_HANG_INIT: "1" } });
  const session = fx.createSession({ startDeadlineMs: 150, killGraceMs: 100 });

  await assert.rejects(
    () =>
      Promise.race([
        session.start(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("test guard: start hung")), 1000),
        ),
      ]),
    (err) => err instanceof ApiError && err.code === "AGY_START_TIMEOUT",
  );

  const status = await session.status();
  assert.equal(status.status, "error");
  assert.match(status.error, /ready/i);
});

test("fault 6: close() escalates to SIGKILL when agy ignores SIGTERM", async (t) => {
  const fx = await makeFixture(t, { env: { FAKE_AGY_IGNORE_SIGTERM: "1" } });
  const session = fx.createSession({ killGraceMs: 150 });
  await session.start();
  const pid = await fx.fakePid();

  await Promise.race([
    session.close(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("test guard: close hung")), 1500),
    ),
  ]);

  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

test("fault 7: abort() serializes with input() so a prompt during abort neither breaks abort nor is marked interrupted", async (t) => {
  const fx = await makeFixture(t, { env: { FAKE_AGY_HOLD_CANCEL: "1" } });
  const session = fx.createSession({ abortDeadlineMs: 1000 });
  await session.start();

  const r1 = await session.input("hold", "req-f7-1", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).some((e) => e.event === "prompt_held"),
  );

  // Start abort, wait until fake-agy received session/cancel and is holding it.
  const aborting = session.abort();
  await waitForFile(fx.store, async () =>
    (await readdir(fx.store)).includes("cancel-held"),
  );

  // Send a new prompt while abort is still in progress.
  const nextInput = session.input("after-abort", "req-f7-2", "steer");
  // Give a brief tick so an unserialized input() would race ahead into the open turn.
  await new Promise((resolve) => setTimeout(resolve, 40));

  // Now release the cancel response.
  process.kill(await fx.fakePid(), "SIGUSR2");

  const abortStatus = await aborting;
  assert.equal(abortStatus.status, "idle");

  const r2 = await nextInput;
  const o1 = await session.waitForTurn(r1.turnId, 5000);
  assert.equal(o1.status, "failed");
  assert.match(o1.error, /interrupted/i);

  const o2 = await session.waitForTurn(r2.turnId, 5000);
  assert.equal(o2.status, "completed");
  assert.equal(o2.reply, "echo: after-abort");
  assert.equal((await session.status()).status, "idle");
});

// --- Piece 2 review: hangs on exit, cut-off turns, final shutdown ---

test("a turn ends when agy exits although a command it started keeps stdout open", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession({ exitGraceMs: 50, killGraceMs: 200 });
  await session.start();
  const held = await session.input("hold-stdout", "req-holder", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).find((e) => e.event === "prompt_held"),
  );
  const holder = Number(await readFile(join(fx.store, "holder-pid"), "utf8"));
  t.after(() => {
    try {
      process.kill(holder, "SIGKILL");
    } catch {
      // already gone
    }
  });

  // agy dies; its grandchild still holds the pipe, so "close" never comes.
  process.kill(await fx.fakePid(), "SIGKILL");
  const outcome = await session.waitForTurn(held.turnId, 3000);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /agy exited on signal SIGKILL/);
  const status = await session.status();
  assert.equal(status.status, "error");

  // close() doesn't wait for the grandchild either.
  await Promise.race([
    session.close(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("test guard: close hung")), 3000),
    ),
  ]);
});

test("after a restart, a retried requestId of a turn that was cut off fails as cut off", async (t) => {
  const fx = await makeFixture(t);
  const first = fx.createSession();
  await first.start();
  const done = await first.input("hello", "req-done", "steer");
  await first.waitForTurn(done.turnId, 5000);
  await first.input("hold", "req-cut", "steer");
  await waitForFile(fx.store, async () =>
    (await fx.readLog()).find((e) => e.event === "prompt_held"),
  );
  // The runner stops in the middle of the turn: agy goes with it.
  await first.close();

  const prompts = async () =>
    (await fx.readLog()).filter(
      (e) => e.event === "rpc" && e.method === "session/prompt",
    ).length;
  const sent = await prompts();
  const restarted = fx.createSession();
  await restarted.start();

  // The finished turn still answers with its reply.
  const doneAgain = await restarted.input("hello", "req-done", "steer");
  assert.deepEqual(await restarted.waitForTurn(doneAgain.turnId, 5000), {
    status: "completed",
    seq: 2,
    reply: "echo: hello",
  });

  // The cut-off one is not sent again, and says it was cut off.
  const cutAgain = await restarted.input("hold", "req-cut", "steer");
  const outcome = await restarted.waitForTurn(cutAgain.turnId, 5000);
  assert.equal(outcome.status, "failed");
  assert.match(outcome.error, /cut off/);
  assert.equal(await prompts(), sent);
});

test("lastWorkedAt is in session.json before a waiting caller hears the turn ended", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  await session.start();
  const admitted = await session.input("hello", "req-lw", "steer");
  await session.waitForTurn(admitted.turnId, 5000);
  const saved = JSON.parse(
    await readFile(join(fx.stateDirectory, "session.json"), "utf8"),
  );
  assert.equal(typeof saved.lastWorkedAt, "number");
  assert.equal(saved.lastWorkedAt, await session.lastWorkedAt());
});

test("status is idle before the first start; after shutdown() nothing starts agy again", async (t) => {
  const fx = await makeFixture(t);
  const session = fx.createSession();
  assert.equal((await session.status()).status, "idle");
  await session.start();
  await session.shutdown();
  const closedForGood = (err) => err instanceof ApiError && err.status === 410;
  await assert.rejects(() => session.start(), closedForGood);
  await assert.rejects(() => session.input("again", "req-x"), closedForGood);
  const spawns = (await fx.readLog()).filter((e) => e.event === "spawn");
  assert.equal(spawns.length, 1);
});

// --- Piece 4 review: cut-off resume retries and unsent saved turns ---

test("review 3: cut-off resume retries transient admission failures and leaves starting with error once retries exhaust", async (t) => {
  // 3a: transient failure on attempt 1 succeeds on retry.
  const fx1 = await makeFixture(t);
  const s1 = fx1.createSession();
  await s1.start();
  await s1.input("hold", "req-r3a", "steer");
  await waitForFile(fx1.store, async () =>
    (await fx1.readLog()).some((e) => e.event === "prompt_held"),
  );
  await s1.close();

  const resumed1 = fx1.createSession({ cutOffResumeRetryDelayMs: 10 });
  let attempts1 = 0;
  resumed1.enableCutOffResume(async (resume) => {
    attempts1++;
    if (attempts1 === 1) throw new Error("transient lease check failure");
    await resume();
  });
  resumed1.startBackground();
  await waitForFile(fx1.store, async () =>
    (await fx1.readLog()).some(
      (e) =>
        e.event === "rpc" &&
        e.method === "session/prompt" &&
        e.params?.prompt?.[0]?.text?.startsWith(
          "[ADM] Your workspace restarted",
        ),
    ),
  );
  assert.equal(attempts1, 2);
  const deadline1 = Date.now() + 5_000;
  while (Date.now() < deadline1) {
    if ((await resumed1.status()).status === "idle") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal((await resumed1.status()).status, "idle");

  // 3b: persistent admission failure retries, then exits "starting" and surfaces the error.
  const fx2 = await makeFixture(t);
  const s2 = fx2.createSession();
  await s2.start();
  await s2.input("hold", "req-r3b", "steer");
  await waitForFile(fx2.store, async () =>
    (await fx2.readLog()).some((e) => e.event === "prompt_held"),
  );
  await s2.close();

  const resumed2 = fx2.createSession({ cutOffResumeRetryDelayMs: 10 });
  let attempts2 = 0;
  resumed2.enableCutOffResume(async () => {
    attempts2++;
    throw new Error("lease check unavailable");
  });
  resumed2.startBackground();
  const deadline2 = Date.now() + 5_000;
  let finalStatus;
  while (Date.now() < deadline2) {
    finalStatus = await resumed2.status();
    if (finalStatus.status !== "starting") break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(attempts2 >= 2, `expected retries, got ${attempts2}`);
  assert.equal(finalStatus.status, "idle");
  assert.match(finalStatus.error ?? "", /lease check unavailable/);
});

test("review 5: saved activeTurn whose prompt never reached agy fails instead of carrying on", async (t) => {
  const fx = await makeFixture(t);
  const first = fx.createSession();
  await first.start();
  const done = await first.input("first turn", "req-r5-1", "steer");
  await first.waitForTurn(done.turnId, 5000);
  await first.close();

  // Simulate runner stopping after persisting activeTurn for a second prompt
  // before agy ever received it.
  const sessionPath = join(fx.stateDirectory, "session.json");
  const saved = JSON.parse(await readFile(sessionPath, "utf8"));
  saved.activeTurn = { userOffset: 1, resumed: 0 };
  await writeFile(sessionPath, JSON.stringify(saved));

  const promptsBefore = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;

  const restarted = fx.createSession();
  restarted.enableCutOffResume(async (resume) => {
    await resume();
  });
  await restarted.start();

  const status = await restarted.status();
  assert.equal(status.status, "error", JSON.stringify(status));
  assert.match(status.error ?? "", /before agy received|failed/i);

  const promptsAfter = (await fx.readLog()).filter(
    (e) => e.event === "rpc" && e.method === "session/prompt",
  ).length;
  assert.equal(
    promptsAfter,
    promptsBefore,
    "must not send carry-on prompt when agy never received the turn",
  );

  const savedAfter = JSON.parse(await readFile(sessionPath, "utf8"));
  assert.equal(savedAfter.activeTurn, undefined);
});
