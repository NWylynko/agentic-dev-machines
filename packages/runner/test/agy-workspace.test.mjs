// A workspace whose harness is "agy" (ADM-393, piece 2): the real runner over
// HTTP drives AgySession against fake-agy.mjs (ADM_AGY_BIN), with no network,
// no login, no real agy, and no Pi turns.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { watch } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { askIdle, followDrain } from "./drain-stream.mjs";
import { startRunner } from "./http-fixture.mjs";

const run = promisify(execFile);

const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);

const workspaceId = "a6700000000000000000000000000001";

/** Event-driven wait on a directory until `check()` returns a truthy value. */
async function waitForFile(dir, check, timeoutMs = 10_000) {
  const initial = await check();
  if (initial) return initial;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher.close();
      fn();
    };
    const inspect = () => {
      Promise.resolve(check()).then(
        (value) => {
          if (value) finish(() => resolve(value));
        },
        (error) => finish(() => reject(error)),
      );
    };
    const watcher = watch(dir, inspect);
    const timer = setTimeout(
      () => finish(() => reject(new Error(`Timed out after ${timeoutMs} ms`))),
      timeoutMs,
    );
    inspect();
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function agyWorkspace(t, { config: extraConfig = {}, lifecycle } = {}) {
  const root = await mkdtemp(join(tmpdir(), "adm-runner-agy-"));
  const localRoot = join(root, "workspace");
  const cwd = join(localRoot, "repo");
  const stateDir = join(root, "runner-state");
  const store = join(root, "fake-store");
  await mkdir(cwd, { recursive: true });
  await mkdir(store, { recursive: true });

  const config = {
    id: workspaceId,
    name: "agy-coder",
    role: "coding",
    environment: "local",
    localRoot,
    cwd,
    harness: "agy",
    model: { provider: "agy", id: "gemini-4-neon-high" },
    ...extraConfig,
  };
  const workspaceConfigFile = join(root, "workspace.json");
  await writeFile(workspaceConfigFile, JSON.stringify(config));

  /** @type {Awaited<ReturnType<typeof startRunner>>[]} */
  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });

  const start = async (extraOptions = {}) => {
    const runner = await startRunner(
      stateDir,
      {
        ADM_AGY_BIN: fakeAgy,
        FAKE_AGY_STORE: store,
      },
      {
        useFaux: false,
        workspaceConfigFile,
        ...lifecycle,
        ...extraOptions,
      },
    );
    runners.push(runner);
    return runner;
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

  const waitForLog = (predicate) =>
    waitForFile(store, async () => (await readLog()).find(predicate));

  return {
    root,
    localRoot,
    cwd,
    stateDir,
    store,
    config,
    workspaceConfigFile,
    start,
    readLog,
    fakePid,
    waitForLog,
  };
}

test(
  "lazy start, idle status before first input, prompt + waitMs, requestId dedupe, history and runtime-status",
  { timeout: 30_000 },
  async (t) => {
    const fx = await agyWorkspace(t);
    const runner = await fx.start();
    const base = `/v1/workspaces/${workspaceId}`;

    // Before first input: no agy process yet, status and runtime-status are idle, history is empty.
    const statusBefore = await runner.request(base);
    assert.equal(statusBefore.status, 200);
    const { conversationId: initialConversationId, ...statusFields } =
      statusBefore.body;
    assert.ok(
      Number.isSafeInteger(initialConversationId) && initialConversationId >= 1,
    );
    assert.deepEqual(statusFields, {
      id: workspaceId,
      name: "agy-coder",
      harness: "agy",
      status: "idle",
    });

    const rtBefore = await runner.request(`${base}/runtime-status`);
    assert.equal(rtBefore.status, 200);
    assert.deepEqual(rtBefore.body.activity, { status: "idle" });
    assert.equal(typeof rtBefore.body.idleSeconds, "number");
    assert.equal(rtBefore.body.claudeCode, undefined);
    assert.equal(typeof rtBefore.body.idle?.forSeconds, "number");

    const histBefore = await runner.request(`${base}/history`);
    assert.equal(histBefore.status, 200);
    assert.deepEqual(histBefore.body, {
      harness: "agy",
      events: [],
      nextAfter: 0,
      hasMore: false,
    });

    assert.equal(
      (await fx.readLog()).filter((e) => e.event === "spawn").length,
      0,
      "agy must not start before the first input when there is no saved conversation",
    );

    // First input starts agy and waits for its turn.
    const first = await runner.request(`${base}/input`, "POST", {
      message: "hello",
      requestId: "req-1",
      waitMs: 5000,
    });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, {
      status: "admitted",
      queued: false,
      turn: { status: "completed", seq: 2, reply: "echo: hello" },
    });
    assert.equal(
      (await fx.readLog()).filter((e) => e.event === "spawn").length,
      1,
    );

    // Duplicate requestId is not sent a second time.
    const dup = await runner.request(`${base}/input`, "POST", {
      message: "hello",
      requestId: "req-1",
    });
    assert.equal(dup.status, 202);
    assert.deepEqual(dup.body, { status: "admitted", queued: false });
    assert.equal(
      (await fx.readLog()).filter(
        (e) => e.event === "rpc" && e.method === "session/prompt",
      ).length,
      1,
    );

    // conversation: "continue" is accepted with no cold prompt cache check.
    const second = await runner.request(`${base}/input`, "POST", {
      message: "multi-step: done",
      requestId: "req-2",
      conversation: "continue",
      waitMs: 5000,
    });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, {
      status: "admitted",
      queued: false,
      turn: { status: "completed", seq: 4, reply: "final: done" },
    });

    // History pagination (after/limit and last).
    const full = await runner.request(`${base}/history?after=0&limit=10`);
    assert.equal(full.status, 200);
    assert.deepEqual(full.body, {
      harness: "agy",
      events: [
        { seq: 1, kind: "user", text: "hello" },
        { seq: 2, kind: "assistant", text: "echo: hello" },
        { seq: 3, kind: "user", text: "multi-step: done" },
        { seq: 4, kind: "assistant", text: "final: done" },
      ],
      nextAfter: 4,
      hasMore: false,
    });

    const last2 = await runner.request(`${base}/history?last=2`);
    assert.equal(last2.status, 200);
    assert.deepEqual(last2.body, {
      harness: "agy",
      events: [
        { seq: 3, kind: "user", text: "multi-step: done" },
        { seq: 4, kind: "assistant", text: "final: done" },
      ],
      nextAfter: 4,
      hasMore: false,
      hasEarlier: true,
    });

    const statusAfter = await runner.request(base);
    assert.equal(statusAfter.status, 200);
    assert.equal(statusAfter.body.harness, "agy");
    assert.equal(statusAfter.body.status, "idle");
    assert.ok(statusAfter.body.sessionId);
  },
);

test(
  "steer while running, whenBusy reject, busy drain/idle checks, and runtime-status during a turn",
  { timeout: 30_000 },
  async (t) => {
    const fx = await agyWorkspace(t);
    const runner = await fx.start();
    const base = `/v1/workspaces/${workspaceId}`;

    const held = await runner.request(`${base}/input`, "POST", {
      message: "hold",
      requestId: "req-hold",
    });
    assert.equal(held.status, 202);
    assert.deepEqual(held.body, { status: "admitted", queued: false });
    await fx.waitForLog((e) => e.event === "prompt_held");

    // Workspace status and runtime-status both show running (and no idleSeconds).
    const statusRunning = await runner.request(base);
    assert.equal(statusRunning.status, 200);
    assert.equal(statusRunning.body.status, "running");

    const rtRunning = await runner.request(`${base}/runtime-status`);
    assert.equal(rtRunning.status, 200);
    assert.deepEqual(rtRunning.body.activity, { status: "running" });
    assert.equal(rtRunning.body.idleSeconds, undefined);

    // Busy check for idle stop and drain.
    const idleAnswer = await askIdle(`${runner.url}${base}`, 60);
    assert.deepEqual(idleAnswer, { notIdle: "the current turn" });

    const drain = followDrain(t, `${runner.url}${base}`, false);
    await drain.waitsFor(["the current turn"]);

    // whenBusy: "reject" refuses while running.
    const rejected = await runner.request(`${base}/input`, "POST", {
      message: "no",
      requestId: "req-reject",
      whenBusy: "reject",
    });
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.error.code, "AGENT_BUSY");

    // Steer while running: first prompt answers end_turn, workspace stays busy until second finishes.
    const steered = await runner.request(`${base}/input`, "POST", {
      message: "steer-hold",
      requestId: "req-steer",
      whenBusy: "steer",
    });
    assert.equal(steered.status, 202);
    assert.deepEqual(steered.body, { status: "admitted", queued: true });
    await fx.waitForLog((e) => e.event === "steered_first_answered");

    assert.equal((await runner.request(base)).body.status, "running");

    // Release the steered turn: drain completes immediately on session change.
    process.kill(await fx.fakePid(), "SIGUSR1");
    await drain.drained();

    assert.equal((await runner.request(base)).body.status, "idle");
    const rtAfter = await runner.request(`${base}/runtime-status`);
    assert.deepEqual(rtAfter.body.activity, { status: "idle" });
    assert.equal(typeof rtAfter.body.idleSeconds, "number");

    const last = await runner.request(`${base}/history?last=1`);
    assert.deepEqual(last.body.events, [
      { seq: 3, kind: "assistant", text: "steered-done" },
    ]);
  },
);

test(
  "abort stops a running turn and waiting state shows in status and blocks idle",
  { timeout: 30_000 },
  async (t) => {
    const fx = await agyWorkspace(t);
    const runner = await fx.start();
    const base = `/v1/workspaces/${workspaceId}`;

    await runner.request(`${base}/input`, "POST", {
      message: "hold",
      requestId: "req-abort",
    });
    await fx.waitForLog((e) => e.event === "prompt_held");
    assert.equal((await runner.request(base)).body.status, "running");

    const aborted = await runner.request(`${base}/abort`, "POST", {});
    assert.equal(aborted.status, 200);
    assert.equal(aborted.body.id, workspaceId);
    assert.equal(aborted.body.name, "agy-coder");
    assert.equal(aborted.body.harness, "agy");
    assert.equal(aborted.body.status, "idle");

    const hist = await runner.request(`${base}/history`);
    assert.deepEqual(hist.body.events, [
      { seq: 1, kind: "user", text: "hold" },
      { seq: 2, kind: "interrupted" },
    ]);

    // Waiting on ask_question reports pendingQuestions and counts as busy.
    const ask = await runner.request(`${base}/input`, "POST", {
      message: "ask",
      requestId: "req-ask",
      waitMs: 5000,
    });
    assert.equal(ask.status, 200);
    assert.equal(ask.body.turn.status, "waiting");
    assert.equal(ask.body.turn.pendingQuestions.length, 1);

    const rtWaiting = await runner.request(`${base}/runtime-status`);
    assert.equal(rtWaiting.body.activity.status, "waiting");
    assert.equal(rtWaiting.body.activity.pendingQuestions.length, 1);
    assert.equal(rtWaiting.body.waitsFor?.kind, "answer");
    assert.equal(rtWaiting.body.idleSeconds, undefined);

    const waitingIdle = await askIdle(`${runner.url}${base}`, 60);
    assert.match(waitingIdle.notIdle, /agy's question/);

    // Answering clears waiting and completes.
    const answer = await runner.request(`${base}/input`, "POST", {
      message: "A",
      requestId: "req-answer",
      waitMs: 5000,
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.turn.status, "completed");
    assert.equal((await runner.request(base)).body.status, "idle");
  },
);

test(
  "unsupported actions, conversation clear, images, and agy bots are refused with plain messages naming agy",
  { timeout: 30_000 },
  async (t) => {
    const fx = await agyWorkspace(t);
    const runner = await fx.start();
    const base = `/v1/workspaces/${workspaceId}`;

    for (const [method, path, payload] of [
      ["POST", `${base}/goals`, {}],
      ["POST", `${base}/loops`, {}],
      ["POST", `${base}/wakeup`, {}],
      ["PUT", `${base}/model`, { provider: "agy", modelId: "x" }],
      ["POST", `${base}/resume`, {}],
      ["POST", `${base}/retry`, {}],
      ["POST", `${base}/compact`, {}],
      ["POST", `${base}/new`, {}],
      ["GET", `${base}/notes`, undefined],
      ["GET", `${base}/queue`, undefined],
    ]) {
      const response = await runner.request(path, method, payload);
      assert.equal(response.status, 409, `${method} ${path}`);
      assert.equal(response.body.error.code, "AGY_AGENT", `${method} ${path}`);
      assert.match(response.body.error.message, /agy/i, `${method} ${path}`);
    }

    // /bash routes are refused for agy, pointing to adm shell NAME.
    for (const [method, path, payload] of [
      ["POST", `${base}/bash`, { command: "echo hi", requestId: "bash-1" }],
      ["POST", `${base}/bash/op-1/abort`, {}],
      ["GET", `${base}/bash/op-1/events`, undefined],
    ]) {
      const bashRes = await runner.request(path, method, payload);
      assert.equal(bashRes.status, 409, `${method} ${path}`);
      assert.equal(bashRes.body.error.code, "AGY_AGENT", `${method} ${path}`);
      assert.match(
        bashRes.body.error.message,
        /adm shell agy-coder/,
        `${method} ${path}: ${bashRes.body.error.message}`,
      );
    }

    // conversation: "clear" is refused with 409 naming agy.
    const cleared = await runner.request(`${base}/input`, "POST", {
      message: "start over",
      conversation: "clear",
    });
    assert.equal(cleared.status, 409);
    assert.equal(cleared.body.error.code, "AGY_AGENT");
    assert.match(cleared.body.error.message, /agy/i);

    // Images are refused as text-only.
    const withImage = await runner.request(`${base}/input`, "POST", {
      message: "look",
      images: [],
    });
    assert.equal(withImage.status, 400);
    assert.equal(withImage.body.error.code, "INVALID_MESSAGE");
    assert.match(withImage.body.error.message, /agy/i);

    // A bot with harness agy is refused when registered or opened.
    const botPut = await runner.request(`/v1/workspaces/agy-bot-1`, "PUT", {
      id: "agy-bot-1",
      name: "agy-bot",
      role: "bot",
      environment: "pod",
      localRoot: fx.localRoot,
      harness: "agy",
    });
    assert.equal(botPut.status, 400);
    assert.equal(botPut.body.error.code, "INVALID_HARNESS");
    assert.match(botPut.body.error.message, /agy/i);

    const botDir = await mkdtemp(join(tmpdir(), "adm-runner-agy-bot-"));
    t.after(() => rm(botDir, { recursive: true, force: true }));
    const botConfigFile = join(botDir, "workspace.json");
    await writeFile(
      botConfigFile,
      JSON.stringify({
        id: "agy-bot-2",
        name: "agy-bot",
        role: "bot",
        environment: "pod",
        localRoot: botDir,
        harness: "agy",
      }),
    );
    await assert.rejects(
      () =>
        startRunner(
          join(botDir, "state"),
          { ADM_AGY_BIN: fakeAgy },
          { useFaux: false, workspaceConfigFile: botConfigFile },
        ),
      /agy/i,
    );
  },
);

test(
  "runner restart loads saved conversation for history and status, and closes agy on shutdown and lease loss",
  { timeout: 40_000 },
  async (t) => {
    const fx = await agyWorkspace(t);
    const base = `/v1/workspaces/${workspaceId}`;

    // Runner 1: run one turn, then stop cleanly.
    const runner1 = await fx.start();
    const first = await runner1.request(`${base}/input`, "POST", {
      message: "remember this",
      requestId: "req-persist",
      waitMs: 5000,
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.turn.reply, "echo: remember this");
    const sessionId = (await runner1.request(base)).body.sessionId;
    assert.ok(sessionId);
    const pid1 = await fx.fakePid();
    assert.equal(isPidAlive(pid1), true);

    await runner1.stop();
    assert.equal(
      isPidAlive(pid1),
      false,
      "stopping the runner must close the agy process",
    );

    // Runner 2: saved conversation exists, so agy starts in the background at open
    // without needing a new input, reporting "starting" until session/load finishes.
    const runner2 = await fx.start();
    const waitIdle = async (runner, token) => {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const res = await runner.request(
          base,
          "GET",
          undefined,
          undefined,
          token,
        );
        assert.equal(res.status, 200);
        if (res.body.status === "idle") return res;
        assert.equal(res.body.status, "starting");
        if (Date.now() > deadline)
          throw new Error(`agy stayed starting: ${JSON.stringify(res.body)}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const status2 = await waitIdle(runner2);
    assert.equal(status2.body.status, "idle");
    assert.equal(status2.body.sessionId, sessionId);

    const hist2 = await runner2.request(`${base}/history`);
    assert.equal(hist2.status, 200);
    assert.deepEqual(hist2.body, {
      harness: "agy",
      events: [
        { seq: 1, kind: "user", text: "remember this" },
        { seq: 2, kind: "assistant", text: "echo: remember this" },
      ],
      nextAfter: 2,
      hasMore: false,
    });

    const log2 = await fx.readLog();
    assert.equal(
      log2.filter((e) => e.event === "rpc" && e.method === "session/new")
        .length,
      1,
    );
    assert.equal(
      log2.filter((e) => e.event === "rpc" && e.method === "session/load")
        .length,
      1,
    );
    const pid2 = await fx.fakePid();
    assert.notEqual(pid2, pid1);
    await runner2.stop();
    assert.equal(isPidAlive(pid2), false);

    // Runner 3: with a lifecycle lease, losing the lease closes agy immediately.
    const tokenFile = join(fx.root, "pod-token");
    await writeFile(tokenFile, "pod-token\n", { mode: 0o600 });
    const holder = "b2c3d4e5-f6a7-48b9-9012-123456789abc";
    let rejectCheck = false;
    const control = createServer(async (request, response) => {
      for await (const _chunk of request) {
      }
      const send = (status, value) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (request.url?.endsWith("/runtime/authorize"))
        return send(200, { ok: true });
      if (request.url?.endsWith("/runtime/check") && rejectCheck)
        return send(403, {
          error: { code: "LEASE_HELD", message: "held by another pod" },
        });
      send(200, {
        workspaceId,
        holder,
        fencingToken: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        valid: true,
      });
    });
    await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      control.closeAllConnections();
      await new Promise((resolve) => control.close(resolve));
    });

    const runner3 = await fx.start({
      tokenFile,
      lifecycleUrl: `http://127.0.0.1:${control.address().port}`,
      podUid: holder,
    });
    await waitIdle(runner3, "pod-token");
    const pid3 = await fx.fakePid();
    assert.equal(isPidAlive(pid3), true);

    // Put agy in a running turn, then lose the lease on a checked call.
    const held = await runner3.request(
      `${base}/input`,
      "POST",
      { message: "hold", requestId: "req-fence" },
      undefined,
      "pod-token",
    );
    assert.equal(held.status, 202);
    await fx.waitForLog((e) => e.event === "prompt_held");

    rejectCheck = true;
    const fenced = await runner3.request(
      `${base}/abort`,
      "POST",
      {},
      undefined,
      "pod-token",
    );
    assert.equal(fenced.status, 503);
    assert.equal(fenced.body.error.code, "RUNTIME_OWNERSHIP_LOST");

    const health = await fetch(`${runner3.url}/health`);
    assert.equal(health.status, 503);

    // Wait for agy pid3 to exit via kernel pid wait (fencing closes workspace asynchronously after 503).
    await run("tail", ["--pid", String(pid3), "-f", "/dev/null"], {
      timeout: 5000,
    });
    assert.equal(
      isPidAlive(pid3),
      false,
      "losing the lifecycle lease must close the agy process",
    );
  },
);
