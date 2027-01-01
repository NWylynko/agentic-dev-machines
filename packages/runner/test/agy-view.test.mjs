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

test(
  "conversationId stays stable across turns without restart, changes after runner restart and agy crash/restart, refuses old ID with 409, and ends open streams",
  { timeout: 45_000 },
  async (t) => {
    const fx = await agyFixture(t);
    const runner1 = await fx.start();

    // First start with no saved session keeps one conversationId.
    const status0 = await runner1.request(fx.base);
    assert.equal(status0.status, 200);
    const id0 = status0.body.conversationId;
    assert.ok(
      Number.isSafeInteger(id0) && id0 >= 1,
      `expected safe positive integer conversationId, got ${JSON.stringify(status0.body)}`,
    );

    // Completed turn, interrupted turn, failed turn (adds an error entry), and another completed turn.
    const t1 = await runner1.request(`${fx.base}/input`, "POST", {
      message: "before-interrupt",
      requestId: "rot-1",
      waitMs: 5000,
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.body.turn.status, "completed");
    assert.equal(
      (await runner1.request(fx.base)).body.conversationId,
      id0,
      "first start with no saved session must keep its conversationId",
    );

    const held = await runner1.request(`${fx.base}/input`, "POST", {
      message: "hold",
      requestId: "rot-2",
    });
    assert.equal(held.status, 202);
    await fx.waitForLog((e) => e.event === "prompt_held" && e.text === "hold");
    assert.equal(
      (await runner1.request(`${fx.base}/abort`, "POST", {})).status,
      200,
    );

    const failed = await runner1.request(`${fx.base}/input`, "POST", {
      message: "fail",
      requestId: "rot-3",
      waitMs: 5000,
    });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.turn.status, "failed");

    const t4 = await runner1.request(`${fx.base}/input`, "POST", {
      message: "after-interrupt",
      requestId: "rot-4",
      waitMs: 5000,
    });
    assert.equal(t4.status, 200);
    assert.equal(t4.body.turn.status, "completed");
    assert.equal(
      (await runner1.request(fx.base)).body.conversationId,
      id0,
      "an agy that never restarted must keep one conversationId",
    );

    // Runner restart: session/load replays without the live error entry, so conversationId must change.
    await runner1.stop();
    const runner2 = await fx.start();
    const view2 = await followView(runner2.url, fx.base, (view) => view);
    const id2 = Number(view2.conversation.id);
    assert.ok(Number.isSafeInteger(id2) && id2 >= 1);
    assert.notEqual(
      id2,
      id0,
      "conversationId must change after runner restart",
    );
    assert.equal((await runner2.request(fx.base)).body.conversationId, id2);

    // Requesting /events with the old conversationId gets 409 WORKSPACE_SESSION_CHANGED.
    const oldRes = await fetch(
      `${runner2.url}${fx.base}/events?conversationId=${id0}`,
    );
    assert.equal(oldRes.status, 409);
    const oldBody = await oldRes.json();
    assert.equal(oldBody.error.code, "WORKSPACE_SESSION_CHANGED");

    // Open a live /events stream on id2, then crash agy and start it again with the next message.
    const streamController = new AbortController();
    t.after(() => streamController.abort());
    const liveRes = await fetch(
      `${runner2.url}${fx.base}/events?conversationId=${id2}`,
      { signal: streamController.signal },
    );
    assert.equal(liveRes.status, 200);
    const reader = liveRes.body.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.match(Buffer.from(firstChunk.value).toString(), /event: view/);

    // Keep draining the open stream so we observe it ending once agy reloads.
    const streamEnded = (async () => {
      for (;;) {
        const part = await reader.read();
        if (part.done) return true;
      }
    })();

    const crashed = await runner2.request(`${fx.base}/input`, "POST", {
      message: "crash",
      requestId: "rot-crash",
      waitMs: 5000,
    });
    assert.equal(crashed.status, 200);
    assert.equal(crashed.body.turn.status, "failed");

    const restarted = await runner2.request(`${fx.base}/input`, "POST", {
      message: "after-crash",
      requestId: "rot-after-crash",
      waitMs: 5000,
    });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.body.turn.status, "completed");

    // The open stream on the old entry list must have ended.
    const ended = await Promise.race([
      streamEnded,
      new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
    ]);
    assert.equal(ended, true, "open /events stream must end when agy reloads");

    const id3 = (await runner2.request(fx.base)).body.conversationId;
    assert.ok(Number.isSafeInteger(id3) && id3 >= 1);
    assert.notEqual(
      id3,
      id2,
      "conversationId must change after agy crash/reload",
    );
    assert.notEqual(id3, id0);

    const staleRes = await fetch(
      `${runner2.url}${fx.base}/events?conversationId=${id2}`,
    );
    assert.equal(staleRes.status, 409);
    assert.equal(
      (await staleRes.json()).error.code,
      "WORKSPACE_SESSION_CHANGED",
    );

    const view3 = await followView(runner2.url, fx.base, (view) => view, {
      query: `?conversationId=${id3}`,
    });
    assert.equal(Number(view3.conversation.id), id3);
    const texts = view3.entries.map((entry) => {
      const m = entry.model?.[0];
      if (m?.role === "user") return `u:${m.content}`;
      if (m?.role === "assistant")
        return `a:${m.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("")}`;
      return entry.kind;
    });
    assert.ok(texts.includes("u:before-interrupt"), JSON.stringify(texts));
    assert.ok(texts.includes("a:echo: after-crash"), JSON.stringify(texts));
  },
);

test(
  "ask_question renders every question in full with choices and descriptions as assistant text, live and after reload",
  { timeout: 90_000 },
  async (t) => {
    const fx = await agyFixture(t);
    const runner1 = await fx.start();

    const asked = await runner1.request(`${fx.base}/input`, "POST", {
      message: "ask-two",
      requestId: "ask-two-req",
      waitMs: 5000,
    });
    assert.equal(asked.status, 200);
    assert.equal(asked.body.turn.status, "waiting");

    const longQuestion =
      "Which deployment strategy should we use for the workspace rollout when multiple nodes are under heavy memory pressure and Longhorn replicas are still rebuilding across availability zones?";
    assert.ok(longQuestion.length > 120);

    const checkQuestionsView = (view, label) => {
      const summary = summarizeEntries(view.entries);
      // Must NOT render ask_question as a toolCall or finished toolResult.
      for (const entry of summary) {
        if (entry.role === "assistant") {
          assert.equal(
            entry.tools.filter((tool) => tool.name === "ask_question").length,
            0,
            `${label}: ask_question must not be a tool call: ${JSON.stringify(summary)}`,
          );
        }
        assert.notEqual(
          entry.toolName,
          "ask_question",
          `${label}: ask_question must not be a toolResult: ${JSON.stringify(summary)}`,
        );
      }
      const assistantText = summary
        .filter((e) => e.role === "assistant")
        .map((e) => e.text)
        .join("\n");
      for (const expected of [
        longQuestion,
        "Rolling update",
        "Replace one Pod at a time with zero downtime",
        "Recreate",
        "Stop the old Pod before starting the replacement",
        "Which checks should run afterwards?",
        "Smoke suite",
        "Fast health and readiness verification",
        "Full cluster tests",
        "Run workspaces, queue, and storage suites",
        "What should the change note say?",
      ]) {
        assert.ok(
          assistantText.includes(expected),
          `${label}: missing ${JSON.stringify(expected)} in:\n${assistantText}`,
        );
      }
    };

    const liveView = await followView(runner1.url, fx.base, (view) => view);
    checkQuestionsView(liveView, "live");

    // Reload via runner restart: identical full questions/choices/descriptions as assistant text.
    await runner1.stop();
    const runner2 = await fx.start();
    const reloadedView = await followView(runner2.url, fx.base, (view) => view);
    checkQuestionsView(reloadedView, "reloaded");
  },
);

test(
  "running tool stays open across intervening text and mid-turn user messages, and records failure when it fails",
  { timeout: 90_000 },
  async (t) => {
    const fx = await agyFixture(t);
    const runner = await fx.start();

    // Case 1: tool starts, agy writes text, then the tool fails.
    const t1 = await runner.request(`${fx.base}/input`, "POST", {
      message: "tool-text-then-fail",
      requestId: "ttf-1",
      waitMs: 5000,
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.body.turn.status, "completed");

    const view1 = await followView(runner.url, fx.base, (view) => view);
    const summary1 = summarizeEntries(view1.entries);
    const toolResults1 = summary1.filter((e) => e.role === "toolResult");
    assert.equal(toolResults1.length, 1, JSON.stringify(summary1, null, 2));
    assert.equal(
      toolResults1[0].isError,
      true,
      `tool that failed after intervening text must have isError: true: ${JSON.stringify(summary1)}`,
    );
    const toolCallIdx1 = summary1.findIndex(
      (e) => e.role === "assistant" && e.tools.length > 0,
    );
    const toolResultIdx1 = summary1.findIndex((e) => e.role === "toolResult");
    assert.ok(
      toolCallIdx1 >= 0 && toolResultIdx1 > toolCallIdx1,
      `toolResult must follow its toolCall: ${JSON.stringify(summary1)}`,
    );
    const allText1 = summary1
      .filter((e) => e.role === "assistant")
      .map((e) => e.text)
      .join(" ");
    assert.match(allText1, /still checking build/);
    assert.match(allText1, /build failed/);

    // Case 2: a tool is running, user sends a message (steer), then the tool fails.
    const started = await runner.request(`${fx.base}/input`, "POST", {
      message: "tool-hold-then-fail",
      requestId: "htf-1",
    });
    assert.equal(started.status, 202);
    await fx.waitForLog(
      (e) => e.event === "prompt_held" && e.text === "tool-hold-then-fail",
    );

    const steered = await runner.request(`${fx.base}/input`, "POST", {
      message: "steer-hold",
      requestId: "htf-steer",
      whenBusy: "steer",
    });
    assert.equal(steered.status, 202);
    await fx.waitForLog((e) => e.event === "steered_first_answered");

    // While steered and before the tool finishes, the tool must still be running (not marked done/ok!).
    const midView = await followView(runner.url, fx.base, (view) => view);
    const runningSlots = midView.docs["pi.live"]?.tools ?? [];
    assert.equal(
      runningSlots.length,
      1,
      `tool must remain in live.tools after mid-turn user message: ${JSON.stringify(midView.docs["pi.live"])}`,
    );
    assert.equal(
      runningSlots[0].status,
      "running",
      `tool must stay running until its result arrives: ${JSON.stringify(runningSlots)}`,
    );

    // Release the held turn so the tool fails.
    const done = followView(runner.url, fx.base, (view) =>
      !view.docs["pi.live"]?.run &&
      view.entries.some(
        (e) =>
          e.model?.[0]?.role === "toolResult" && e.id > view1.entries.at(-1).id,
      )
        ? view
        : undefined,
    );
    process.kill(await fx.fakePid(), "SIGUSR1");
    const view2 = await done;
    const newEntries = summarizeEntries(
      view2.entries.slice(view1.entries.length),
    );
    const toolResults2 = newEntries.filter((e) => e.role === "toolResult");
    assert.equal(toolResults2.length, 1, JSON.stringify(newEntries, null, 2));
    assert.equal(
      toolResults2[0].isError,
      true,
      `tool that failed after mid-turn user message must have isError: true: ${JSON.stringify(newEntries)}`,
    );
  },
);
