// ADM-393 (piece 6): GET /events and /entries for an agy workspace translate
// AgySession into the ConversationView that packages/terminal already renders.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { followView } from "./attach-stream.ts";
import { startRunner } from "./http-fixture.mjs";

const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);

const workspaceId = "a6700000000000000000000000000006";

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

async function agyFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "adm-agy-view-"));
  const localRoot = join(root, "workspace");
  const cwd = join(localRoot, "repo");
  const stateDir = join(root, "runner-state");
  const store = join(root, "fake-store");
  await mkdir(cwd, { recursive: true });
  await mkdir(store, { recursive: true });

  const config = {
    id: workspaceId,
    name: "agy-view",
    role: "coding",
    environment: "local",
    localRoot,
    cwd,
    harness: "agy",
    model: { provider: "agy", id: "gemini-4-neon-high" },
  };
  const workspaceConfigFile = join(root, "workspace.json");
  await writeFile(workspaceConfigFile, JSON.stringify(config));

  const runners = [];
  t.after(async () => {
    for (const runner of runners) await runner.stop();
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });

  const start = async () => {
    const runner = await startRunner(
      stateDir,
      { ADM_AGY_BIN: fakeAgy, FAKE_AGY_STORE: store },
      { useFaux: false, workspaceConfigFile },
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
      .slice(0, -1)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  };

  const fakePid = async () =>
    Number((await readFile(join(store, "pid"), "utf8")).trim());

  const waitForLog = (predicate) =>
    waitForFile(store, async () => (await readLog()).find(predicate));

  return { start, fakePid, waitForLog, base: `/v1/workspaces/${workspaceId}` };
}

function summarizeEntries(entries) {
  return entries.map((entry) => {
    const msg = entry.model?.[0];
    if (!msg) return { id: entry.id, kind: entry.kind };
    if (msg.role === "user")
      return { id: entry.id, role: "user", text: msg.content };
    if (msg.role === "assistant") {
      return {
        id: entry.id,
        role: "assistant",
        text: msg.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join(""),
        tools: msg.content
          .filter((p) => p.type === "toolCall")
          .map((p) => ({ id: p.id, name: p.name, arguments: p.arguments })),
        stopReason: msg.stopReason,
        ...(msg.errorMessage ? { errorMessage: msg.errorMessage } : {}),
      };
    }
    if (msg.role === "toolResult") {
      return {
        id: entry.id,
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        isError: msg.isError,
      };
    }
    return { id: entry.id, role: msg.role };
  });
}

test(
  "view after two turns with tool calls (ok and failed), /entries paging, reconnect with from, and identical entry IDs after runner restart",
  { timeout: 40_000 },
  async (t) => {
    const fx = await agyFixture(t);
    const runner1 = await fx.start();

    // Turn 1: tool call that succeeds.
    const t1 = await runner1.request(`${fx.base}/input`, "POST", {
      message: "tool-call: echo ok",
      requestId: "r-1",
      waitMs: 5000,
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.body.turn.status, "completed");

    // Turn 2: tool call that fails.
    const t2 = await runner1.request(`${fx.base}/input`, "POST", {
      message: "tool-fail: false",
      requestId: "r-2",
      waitMs: 5000,
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.body.turn.status, "completed");

    const view1 = await followView(runner1.url, fx.base, (view) => view);
    const summary1 = summarizeEntries(view1.entries);
    assert.equal(summary1.length, 8, JSON.stringify(summary1, null, 2));
    assert.equal(summary1[0].role, "user");
    assert.equal(summary1[0].text, "tool-call: echo ok");
    assert.equal(summary1[1].role, "assistant");
    assert.equal(summary1[1].tools[0].name, "run_command");
    assert.equal(summary1[1].tools[0].arguments.command, "echo ok");
    assert.equal(summary1[2].role, "toolResult");
    assert.equal(summary1[2].isError, false);
    assert.equal(summary1[3].role, "assistant");
    assert.equal(summary1[3].text, "ran: echo ok");

    assert.equal(summary1[4].role, "user");
    assert.equal(summary1[4].text, "tool-fail: false");
    assert.equal(summary1[5].role, "assistant");
    assert.equal(summary1[5].tools[0].name, "run_command");
    assert.equal(summary1[5].tools[0].arguments.command, "false");
    assert.equal(summary1[6].role, "toolResult");
    assert.equal(summary1[6].isError, true);
    assert.equal(summary1[7].role, "assistant");
    assert.equal(summary1[7].text, "saw failure: false");

    // Entries IDs are strictly increasing positive integers and model doc is present.
    assert.deepEqual(
      summary1.map((e) => e.id),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.equal(view1.docs["pi.live"]?.run, undefined);
    assert.equal(view1.docs["pi.agent"]?.model?.modelId, "gemini-4-neon-high");

    // /entries paging (ascending, descending, min/max, limit).
    const page1 = await runner1.request(
      `${fx.base}/entries?order=descending&limit=3&maxEntryId=6`,
    );
    assert.equal(page1.status, 200);
    assert.deepEqual(
      page1.body.items.map((e) => e.id),
      [6, 5, 4],
    );
    assert.equal(page1.body.hasMore, true);

    const page2 = await runner1.request(
      `${fx.base}/entries?order=ascending&minEntryId=2&maxEntryId=4&limit=10`,
    );
    assert.equal(page2.status, 200);
    assert.deepEqual(
      page2.body.items.map((e) => e.id),
      [2, 3, 4],
    );
    assert.equal(page2.body.hasMore, false);

    // Reconnect with from=5 returns entries 5..8 with before=4.
    const resumed = await followView(runner1.url, fx.base, (view) => view, {
      query: "?from=5",
    });
    assert.equal(resumed.before, 4);
    assert.deepEqual(
      resumed.entries.map((e) => e.id),
      [5, 6, 7, 8],
    );

    // Reconnect with from=9 (past newest) returns empty entries with before=8.
    const caughtUp = await followView(runner1.url, fx.base, (view) => view, {
      query: "?from=9",
    });
    assert.equal(caughtUp.before, 8);
    assert.deepEqual(caughtUp.entries, []);

    // Restart runner: replayed view has the exact same history and entry IDs.
    await runner1.stop();
    const runner2 = await fx.start();
    const view2 = await followView(runner2.url, fx.base, (view) => view);
    assert.deepEqual(summarizeEntries(view2.entries), summary1);
  },
);

test(
  "live streamed text during a held turn is throttled, Working follows the turn, and steering + interrupt + failed turn work",
  { timeout: 40_000 },
  async (t) => {
    const fx = await agyFixture(t);
    const runner = await fx.start();

    // Start observing /events before sending a streamed held turn.
    let streamOpsCount = 0;
    let sawStreamingText = "";
    const streamDone = followView(runner.url, fx.base, (view, frame) => {
      const live = view.docs["pi.live"] ?? {};
      const partialText = live.generation?.message?.content
        ?.filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      if (frame === "ops" && partialText) {
        streamOpsCount++;
        sawStreamingText = partialText;
      }
      if (live.run && partialText?.includes("c11 ")) return view;
      return undefined;
    });

    const started = await runner.request(`${fx.base}/input`, "POST", {
      message: "stream-hold",
      requestId: "r-stream",
    });
    assert.equal(started.status, 202);
    await fx.waitForLog(
      (e) => e.event === "prompt_held" && e.text === "stream-hold",
    );

    const liveView = await streamDone;
    assert.ok(
      liveView.docs["pi.live"]?.run,
      "Working indicator must be active while turn runs",
    );
    assert.match(sawStreamingText, /streaming .*c11 /);
    assert.ok(
      streamOpsCount <= 4,
      `13 rapid chunks must be throttled, got ${streamOpsCount} streaming updates`,
    );

    // Release the held turn and wait for Working to clear and final entry to commit.
    const finishedStream = followView(runner.url, fx.base, (view) => {
      if (view.docs["pi.live"]?.run) return undefined;
      const last = view.entries.at(-1)?.model?.[0];
      if (last?.role === "assistant") return view;
      return undefined;
    });
    process.kill(await fx.fakePid(), "SIGUSR1");
    const afterStream = await finishedStream;
    const replyText = afterStream.entries
      .at(-1)
      .model[0].content.filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    assert.match(replyText, /streaming .*c11 part 2/);

    // Steering during a held turn keeps Working active and finishes with steered reply.
    const steerHeld = await runner.request(`${fx.base}/input`, "POST", {
      message: "hold",
      requestId: "r-hold",
    });
    assert.equal(steerHeld.status, 202);
    await fx.waitForLog((e) => e.event === "prompt_held" && e.text === "hold");

    const steered = await runner.request(`${fx.base}/input`, "POST", {
      message: "steer-hold",
      requestId: "r-steer",
      whenBusy: "steer",
    });
    assert.equal(steered.status, 202);
    await fx.waitForLog((e) => e.event === "steered_first_answered");

    const whileSteered = await followView(runner.url, fx.base, (view) => view);
    assert.ok(
      whileSteered.docs["pi.live"]?.run,
      "Working stays active while steered",
    );

    const steerFinished = followView(runner.url, fx.base, (view) => {
      if (view.docs["pi.live"]?.run) return undefined;
      const last = view.entries.at(-1)?.model?.[0];
      if (
        last?.role === "assistant" &&
        last.content.some((p) => p.type === "text" && p.text === "steered-done")
      )
        return view;
      return undefined;
    });
    process.kill(await fx.fakePid(), "SIGUSR1");
    await steerFinished;

    // Interrupt a held turn: Working clears.
    await runner.request(`${fx.base}/input`, "POST", {
      message: "hold",
      requestId: "r-abort",
    });
    await fx.waitForLog(
      (e) => e.event === "prompt_held" && e.text === "hold" && e.id > 5,
    );
    const interrupted = followView(runner.url, fx.base, (view) =>
      !view.docs["pi.live"]?.run &&
      view.docs["pi.live"]?.runFailure?.reason === "aborted"
        ? view
        : undefined,
    );
    const abortRes = await runner.request(`${fx.base}/abort`, "POST", {});
    assert.equal(abortRes.status, 200);
    await interrupted;

    // Failed turn shows its error in the view.
    const failRes = await runner.request(`${fx.base}/input`, "POST", {
      message: "fail",
      requestId: "r-fail",
      waitMs: 5000,
    });
    assert.equal(failRes.status, 200);
    assert.equal(failRes.body.turn.status, "failed");

    const afterFail = await followView(runner.url, fx.base, (view) => view);
    assert.equal(afterFail.docs["pi.live"]?.run, undefined);
    const errEntry = afterFail.entries.at(-1)?.model?.[0];
    assert.equal(errEntry?.role, "assistant");
    assert.equal(errEntry?.stopReason, "error");
    assert.match(errEntry?.errorMessage ?? "", /model quota exceeded/);
  },
);
