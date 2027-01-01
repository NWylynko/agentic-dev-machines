// A workspace whose harness is "claude" (TASK-141/142): the runner never
// runs a Pi turn there; it reports, prompts, aborts and reads back the Claude
// Code session in tmux. Runs the real runner, the real `adm-claude` and
// `claude` in a private tmux server, against the fake Anthropic API of
// image/claude-tui-fake-api.mjs and a fake lifecycle for Claude's login.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
  utimes,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { askIdle, followDrain } from "./drain-stream.mjs";
import { startRunner } from "./http-fixture.mjs";
import {
  claudeSessionRecords,
  claudeUnderTest,
} from "../../../image/claude-under-test.mjs";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const run = promisify(execFile);
const admBinary =
  process.env.ADM_BIN ??
  join(
    process.env.CARGO_TARGET_DIR ??
      new URL("../../../target", import.meta.url).pathname,
    "debug",
    "adm",
  );
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });
const id = "c1a0dec0de0000000000000000000001";

// Fails loudly instead of hanging; only in the test.
const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);

/** Claude's login from a fake lifecycle, as in a Pod (no API key). */
function startFakeLifecycle() {
  return createServer((request, response) => {
    const send = (status, value) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (request.url === "/v1/runtime/claude/credentials")
      return send(200, {
        accessToken: "sk-ant-oat01-fixture",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        oauthAccount: {
          accountUuid: "acct-fixture",
          emailAddress: "nick@example.com",
          organizationUuid: "org-fixture",
        },
      });
    if (request.url === "/v1/runtime/connectors/catalog") return send(200, []);
    send(404, { error: { message: `unexpected ${request.url}` } });
  });
}

/**
 * Time passes for Claude's cache: every request in the conversation happened
 * two hours ago.
 */
async function twoHoursPassFor(state) {
  const projects = join(state, "config", "projects");
  const [project] = await readdir(projects);
  for (const name of await readdir(join(projects, project))) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(projects, project, name);
    const text = await readFile(file, "utf8");
    await writeFile(
      file,
      text.replace(
        /"timestamp":"([^"]+)"/g,
        (_, at) =>
          `"timestamp":"${new Date(Date.parse(at) - 2 * 3600_000).toISOString()}"`,
      ),
    );
  }
}

/** The running Claude's session record, for a test that holds a state of it. */
async function sessionRecordOf({ state }) {
  const sessions = join(state, "config", "sessions");
  const [record] = await claudeSessionRecords(sessions);
  return { file: join(sessions, `${record.pid}.json`), record };
}

async function claudeWorkspace(t, { readyDeadlineMs, role = "coding" } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "adm-runner-claude-"));
  const api = startTuiFake();
  const lifecycle = startFakeLifecycle();
  for (const server of [api.server, lifecycle])
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const localRoot = join(directory, "workspace");
  const checkout = join(directory, "checkout");
  await mkdir(checkout, { recursive: true });
  await mkdir(join(directory, "tmux"));
  const config = {
    id,
    name: "claude-131",
    role,
    environment: "local",
    localRoot,
    cwd: checkout,
    harness: "claude",
    model: { provider: "claude", id: "sonnet" },
  };
  const workspaceFile = join(directory, "workspace.json");
  await writeFile(workspaceFile, JSON.stringify(config));
  const identity = join(directory, "identity-token");
  await writeFile(identity, "pod-identity\n");
  // One tmux server for the runner and adm-claude, like the Pod's.
  const tmuxEnv = { TMUX_TMPDIR: join(directory, "tmux") };
  const env = {
    ...withoutHostAdmEnvironment(),
    ...tmuxEnv,
    PATH: `${imageDir}:${process.env.PATH}`,
    HOME: directory,
    ADM_LIFECYCLE_URL: `http://127.0.0.1:${lifecycle.address().port}`,
    ADM_LIFECYCLE_TOKEN_FILE: identity,
    // The runner's default: the workspace root's .adm/claude.
    ADM_CLAUDE_STATE: join(localRoot, ".adm", "claude"),
    ADM_WORKSPACE_CONFIG: workspaceFile,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  const tmux = (...args) =>
    run("tmux", args, { env }).then(({ stdout }) => stdout);
  // Between two looks of a wait. It throws once the test is over, so a wait
  // that ran out stops looking and never keeps the test process alive.
  const over = new AbortController();
  const pause = (ms) => sleep(ms, undefined, { signal: over.signal });
  let runner;
  t.after(async () => {
    over.abort(new Error("the test is over"));
    await runner?.stop();
    const pid = (
      await tmux(
        "display-message",
        "-p",
        "-t",
        "=claude:",
        "#{pane_pid}",
      ).catch(() => "")
    ).trim();
    await tmux("kill-server").catch(() => {});
    if (pid) await run("tail", ["--pid", pid, "-f", "/dev/null"]);
    for (const server of [api.server, lifecycle]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, maxRetries: 10 });
  });
  runner = await startRunner(join(directory, "runner"), {
    ...tmuxEnv,
    ...(readyDeadlineMs
      ? { ADM_CLAUDE_READY_DEADLINE_MS: String(readyDeadlineMs) }
      : {}),
  });
  const registered = await runner.request(
    `/v1/workspaces/${id}`,
    "PUT",
    config,
  );
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  const admClaude = async (args, input = "", extraEnv = {}) => {
    const child = spawn(join(imageDir, "adm-claude"), args, {
      env: { ...env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(input);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, `adm-claude ${args.join(" ")}: ${output}`);
  };
  const runtimeStatus = async () =>
    (await runner.request(`/v1/workspaces/${id}/runtime-status`)).body;
  const activity = async () => (await runtimeStatus()).activity;
  // Status reads are cheap file reads: poll them until `test` holds.
  const activityUntil = async (test, what) => {
    for (;;) {
      const value = await activity();
      if (test(value)) return value;
      await pause(50);
    }
  };
  return {
    api,
    runner,
    tmux,
    admClaude,
    runtimeStatus,
    activity,
    activityUntil,
    pause,
    state: env.ADM_CLAUDE_STATE,
    checkout,
    within: (promise, what) => within(promise, 20000, what),
  };
}

// TASK-309: Claude creates its transcript at start, a second or two before it
// saves the first prompt. A Pod killed in between (the cluster test deletes
// the Pod right after Claude starts) left a transcript with only these
// start-up lines; `claude --continue` on it printed "No conversation found to
// continue" and exited, and the task, deleted as delivered, was lost.
test(
  "a Claude stopped before it saved its task starts again on the task, and continues once it has",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const earlier = "0c0c0c0c-0000-4000-8000-000000000309";
    const transcripts = join(
      c.state,
      "config",
      "projects",
      c.checkout.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    await mkdir(transcripts, { recursive: true });
    // What Claude 2.1.337 had written 2.4 s after start (SIGKILL, measured).
    await writeFile(
      join(transcripts, `${earlier}.jsonl`),
      [
        { type: "mode", mode: "normal", sessionId: earlier },
        {
          type: "permission-mode",
          permissionMode: "bypassPermissions",
          sessionId: earlier,
        },
        {
          type: "session-owner",
          accountUuid: "acct-fixture",
          organizationUuid: "org-fixture",
          sessionId: earlier,
        },
      ]
        .map((line) => JSON.stringify(line) + "\n")
        .join(""),
    );
    await writeFile(join(c.state, "task"), "the task");
    await writeFile(join(c.state, "enabled"), "");
    await c.admClaude(["boot"]);
    await c.within(
      c.api.waitFor((line) => line.text === "the task"),
      "the task reaches the model after the restart",
    );
    const first = await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "Claude idle on the task",
    );
    assert.equal(first.status, "idle");
    const log = () => readFile(join(c.state, "claude.log"), "utf8");
    assert.match(
      await log(),
      /starting a new conversation with the task: the transcript in .* has no prompt yet/,
    );

    // Now the conversation has the prompt: the next restart continues it and
    // never sends the task again.
    const requests = c.api.requests.length;
    const pid = (
      await c.tmux("display-message", "-p", "-t", "=claude:", "#{pane_pid}")
    ).trim();
    await c.tmux("kill-server");
    await run("tail", ["--pid", pid, "-f", "/dev/null"]);
    await c.admClaude(["boot"]);
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "Claude idle after the second restart",
    );
    assert.match(await log(), /continuing the conversation in /);
    assert.equal(
      c.api.requests.length,
      requests,
      "the task is never sent again",
    );
  },
);

// TASK-309: when Claude exits at start, adm list/status say how, not just that
// it "has not become ready 60 s after it started". Until then it is starting,
// which is no problem to report (ADM-299).
test(
  "a Claude that starts says so, and one that exits then reports it and its last screen",
  { skip, timeout: 60000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const bin = join(c.state, "..", "fake-bin");
    await mkdir(bin, { recursive: true });
    const held = join(bin, "held");
    await writeFile(held, "");
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh\nwhile [ -e '${held}' ]; do sleep 0.1; done\necho 'No conversation found to continue' >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    await c.admClaude(["start"], "", {
      PATH: `${bin}:${imageDir}:${process.env.PATH}`,
    });
    assert.deepEqual(await c.activity(), { status: "starting" });
    await rm(held);
    // tmux can mark the pane dead a moment before it has the status and the
    // last output, so wait for the report to settle.
    const exited = await c.within(
      c.activityUntil(
        (a) =>
          a.status === "error" &&
          /No conversation found to continue/.test(a.error),
      ),
      "the exit is reported",
    );
    assert.match(
      exited.error,
      /^Claude Code is not running: it exited( with status 1)?[; ]/,
    );
    assert.doesNotMatch(exited.error, /has not become ready/);
  },
);

// ADM-343: adm create marks Claude enabled, then gets its connectors and login
// before the tmux session exists. Until that start is over nothing has failed;
// what did fail or end is reported as ever.
for (const role of ["coding", "bot"])
  test(
    `a Claude that adm create is still starting says so, and a failed start or an ended Claude is still an error (${role})`,
    { skip, timeout: 120000 },
    async (t) => {
      const c = await claudeWorkspace(t, { role });
      const bin = join(c.state, "..", "fake-bin");
      await mkdir(bin, { recursive: true });
      const reached = join(bin, "reached");
      const outcome = join(bin, "outcome");
      // The step after the marker, held until `outcome` says how it ends.
      await writeFile(
        join(bin, "adm-claude-mcp"),
        `#!/bin/sh\n[ "$1" = config ] || exec '${imageDir}adm-claude-mcp' "$@"\n: > '${reached}'\nwhile [ -e '${reached}' ] && [ ! -s '${outcome}' ]; do sleep 0.05; done\n[ "$(cat '${outcome}')" = ok ] || exit 7\nexec '${imageDir}adm-claude-mcp' "$@"\n`,
        { mode: 0o755 },
      );
      const start = async () => {
        await rm(reached, { force: true });
        await rm(outcome, { force: true });
        const ended = c
          .admClaude(["start", "--task"], "the task", {
            PATH: `${bin}:${imageDir}:${process.env.PATH}`,
          })
          .then(
            () => "started",
            (error) => error.message,
          );
        await c.within(
          (async () => {
            while (!(await readFile(reached).catch(() => undefined)))
              await c.pause(20);
          })(),
          "the start under way",
        );
        return async (how) => {
          await writeFile(outcome, how);
          return c.within(ended, "the start is over");
        };
      };

      let finish = await start();
      assert.deepEqual(await c.activity(), { status: "starting" });
      assert.match(await finish("fail"), /adm-claude start --task/);
      assert.deepEqual(await c.activity(), {
        status: "error",
        error:
          "Claude Code is not running: its tmux session claude ended. See why with adm claude-131",
      });

      finish = await start();
      assert.deepEqual(await c.activity(), { status: "starting" });
      assert.equal(await finish("ok"), "started");
      await c.within(
        c.activityUntil((a) => {
          assert.notEqual(a.status, "error", a.error);
          return a.status === "idle";
        }),
        "idle on the task",
      );

      // A Claude that ended is known to have, also while the next one starts,
      // which may be at once: tmux's pane-died hook, which saves the exit, may
      // be at work then, or never have run, because tmux can miss that a
      // pane's process ended (ADM-357).
      const pane = async () =>
        (
          await c.tmux(
            "display-message",
            "-p",
            "-t",
            "=claude:",
            "#{pane_id} #{pane_pid}",
          )
        )
          .trim()
          .split(" ");
      const isExit = (a) =>
        a.status === "error" &&
        /^Claude Code is not running: it exited[; ]/.test(a.error) &&
        !/with status/.test(a.error); // a signal ended it: there is none
      let earlier;
      for (const hook of ["runs", "is lost"]) {
        if (hook === "is lost")
          await c.tmux("set-hook", "-u", "-w", "-t", "=claude:", "pane-died");
        const [ended, pid] = await pane();
        process.kill(Number(pid), "SIGKILL");
        await c.within(
          c.activityUntil(isExit),
          `the exit is reported (the hook ${hook})`,
        );
        if (earlier) {
          // The first Claude's hook, so late that the next one ended too.
          await c.admClaude(["exited", earlier]);
          assert.deepEqual(await pane(), [ended, pid]);
        }
        earlier = ended;
        finish = await start();
        const starting = await c.activity();
        assert.ok(isExit(starting), `${hook}: ${JSON.stringify(starting)}`);
        assert.equal(await finish("ok"), "started");
        await c.within(
          c.activityUntil((a) => a.status === "idle"),
          `idle again (the hook ${hook})`,
        );
      }

      // A hook that comes late leaves the Claude that runs by then alone.
      const running = await pane();
      await c.admClaude(["exited", earlier]);
      assert.deepEqual(await pane(), running);
      await c.within(
        c.activityUntil((a) => {
          assert.notEqual(a.status, "error", a.error);
          return a.status === "idle";
        }),
        "the Claude that runs is left alone",
      );
    },
  );

test(
  "a Claude agent's status comes from Claude's session record, and Pi takes no turns",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    assert.deepEqual(
      await c.activity(),
      {
        status: "unavailable",
        error:
          "Claude Code has not been started yet: adm create does that last, once the workspace is ready, and adm claude-131 does it too",
      },
      "never started: with its cause",
    );

    await c.admClaude(["start", "--task"], "first task HOLD");
    await c.within(
      c.activityUntil((a) => a.status === "running"),
      "running while the task streams",
    );
    const status = await c.runner.request(`/v1/workspaces/${id}`);
    assert.equal(status.status, 200);
    assert.equal(status.body.harness, "claude");
    assert.equal(status.body.status, "running");
    // Busy shows at submit, before the request reaches the model: release
    // only a stream that is held.
    await c.within(
      c.api.waitFor((line) => line.text === "first task HOLD"),
      "the task streams",
    );
    c.api.release();
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );

    for (const [path, method, body] of [
      ["goals", "POST", { value: { description: "ship it" } }],
      ["loops", "POST", { value: { prompt: "check", intervalMs: 60000 } }],
      ["model", "PUT", { provider: "faux", modelId: "faux-1" }],
      ["resume", "POST", {}],
      ["retry", "POST", {}],
      ["compact", "POST", {}],
    ]) {
      const refused = await c.runner.request(
        `/v1/workspaces/${id}/${path}`,
        method,
        body,
      );
      assert.equal(
        refused.status,
        409,
        `${path}: ${JSON.stringify(refused.body)}`,
      );
      assert.match(
        refused.body.error.message,
        /not supported for Claude Code agents/,
      );
    }
    // Claude also asks the model to title the session; that request quotes
    // the task in <session> tags (2.1.354 puts a <tools-used-before-summary>
    // line before them) and is not a conversation turn.
    assert.deepEqual(
      c.api.requests
        .filter(
          (request) =>
            request.text !== undefined && !request.text.includes("<session>\n"),
        )
        .map((request) => request.text),
      ["first task HOLD"],
      "only Claude's own task reached the model",
    );
  },
);

test(
  "a Claude that never becomes ready fails loudly with its screen",
  { skip, timeout: 60000 },
  async (t) => {
    const c = await claudeWorkspace(t, { readyDeadlineMs: 500 });
    // Stand-in for Claude stuck on a screen nobody answers.
    await c.tmux(
      "new-session",
      "-d",
      "-s",
      "claude",
      "-x",
      "120",
      "-y",
      "20",
      "sh",
      "-c",
      "echo 'Do you trust the files in this folder?'; exec sleep 600",
    );
    const stuck = await c.within(
      c.activityUntil((a) => a.status === "error"),
      "the stuck start is reported",
    );
    assert.match(stuck.error, /Claude Code has not become ready/);
    assert.match(stuck.error, /Do you trust the files in this folder\?/);
    assert.match(c.runner.errors, /claude_not_ready/, "and logged");

    // Started here once (adm-claude's enabled marker), and now gone: also loud.
    await c.tmux("kill-session", "-t", "=claude");
    await mkdir(c.state, { recursive: true });
    await writeFile(join(c.state, "enabled"), "");
    const gone = await c.activity();
    assert.equal(gone.status, "error");
    assert.match(gone.error, /Claude Code is not running/);
  },
);

test(
  "a bot prompts, watches and aborts its Claude agent through the runner's routes",
  { skip, timeout: 180000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const input = (message, requestId, whenBusy) =>
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message,
        requestId,
        ...(whenBusy ? { whenBusy } : {}),
      });
    const idle = (what) =>
      c.within(
        c.activityUntil((a) => a.status === "idle"),
        what,
      );
    const modelSaw = (text, what) =>
      c.within(
        c.api.waitFor((line) => line.text === text),
        what,
      );
    await c.admClaude(["start", "--task"], "warm up");
    await modelSaw("warm up", "the task");
    await idle("idle after the task");

    // Idle: the prompt is pasted and submitted once, newlines intact; a
    // replayed request ID is not sent again.
    const prompt = 'second line one\n\n  "quoted" $HOME `tick`\nlast';
    const admitted = await input(prompt, "bot:1");
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    assert.equal(admitted.body.status, "admitted");
    await modelSaw(prompt, "the prompt");
    await idle("idle after the prompt");
    assert.equal((await input(prompt, "bot:1")).status, 202);
    assert.equal(
      c.api.requests.filter((line) => line.text === prompt).length,
      1,
      "a replayed requestId is delivered once",
    );

    // Busy: reject refuses; steer and followUp are typed in, and Claude
    // takes them after the running turn.
    assert.equal((await input("long HOLD", "bot:2")).status, 202);
    await modelSaw("long HOLD", "the long turn streams");
    const rejected = await input("not now", "bot:3", "reject");
    assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
    assert.equal(rejected.body.error.code, "AGENT_BUSY");
    assert.equal(
      (await input("queued while busy", "bot:4", "followUp")).status,
      202,
    );
    c.api.release();
    await modelSaw("queued while busy", "the queued prompt");
    await idle("idle after the queued prompt");
    assert.ok(
      !c.api.requests.some((line) => line.text?.includes("not now")),
      "a rejected prompt never reaches Claude",
    );

    // Abort: Escape stops the stream; Claude is idle and takes prompts again.
    assert.equal((await input("abort me HOLD", "bot:5")).status, 202);
    await modelSaw("abort me HOLD", "the turn to abort");
    const aborted = await c.runner.request(
      `/v1/workspaces/${id}/abort`,
      "POST",
      {},
    );
    assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
    assert.equal(aborted.body.status, "idle");
    await c.within(
      c.api.waitFor((line) => line.aborted === "abort me HOLD"),
      "the stream is closed",
    );

    // Waiting on Claude's own question: input refuses (it would type into
    // the question); abort cancels the question.
    assert.equal((await input("please ASK me", "bot:6")).status, 202);
    await c.within(
      c.activityUntil((a) => a.status === "waiting"),
      "waiting on the question",
    );
    const answering = await input("Red", "bot:7", "followUp");
    assert.equal(answering.status, 409, JSON.stringify(answering.body));
    assert.equal(answering.body.error.code, "CLAUDE_CODE_WAITING");
    // TASK-161: the question itself, from the transcript, so a bot sees
    // what is asked (and that it is Claude's question, not a report to it).
    const pendingQuestions = [
      {
        header: "Colour",
        question: "Which colour?",
        multiSelect: false,
        options: [
          { label: "Red", description: "red" },
          { label: "Blue", description: "blue" },
        ],
      },
    ];
    // Claude's session record can say waiting a moment before the question
    // reaches its transcript (seen on CI): the question follows.
    assert.deepEqual(
      await c.within(
        c.activityUntil((a) => a.pendingQuestions),
        "the question in the transcript",
      ),
      { status: "waiting", pendingQuestions },
    );
    // ADM-307: what it waits for, and for how long.
    const { waitsFor } = await c.runtimeStatus();
    assert.equal(waitsFor.kind, "answer");
    assert.ok(waitsFor.seconds < 60, JSON.stringify(waitsFor));
    const status = await c.runner.request(`/v1/workspaces/${id}`);
    assert.equal(status.body.status, "waiting");
    assert.equal(status.body.waitingFor, "input needed");
    assert.deepEqual(status.body.pendingQuestions, pendingQuestions);
    assert.equal(
      (await c.runner.request(`/v1/workspaces/${id}/abort`, "POST", {})).body
        .status,
      "idle",
    );

    assert.equal((await input("after the question", "bot:8")).status, 202);
    await c.within(
      c.api.waitFor((line) => line.text?.includes("after the question")),
      "a prompt after the question",
    );
    await idle("idle after the question");

    // History: prompts and final replies only, no tool calls or results.
    // The session record can say idle just before Claude writes its final
    // reply (research/claude-code/tui-driving.md): read until it is there.
    const history = await c.within(
      (async () => {
        for (;;) {
          const page = await c.runner.request(
            `/v1/workspaces/${id}/history?after=0&limit=1000`,
          );
          if (
            page.status !== 200 ||
            page.body.events.at(-1)?.kind === "assistant"
          )
            return page;
          await c.pause(50);
        }
      })(),
      "the final reply in the transcript",
    );
    assert.equal(history.status, 200, JSON.stringify(history.body));
    assert.deepEqual(
      history.body.events.map(({ kind, text }) => ({ kind, text })),
      [
        { kind: "user", text: "warm up" },
        { kind: "assistant", text: "ECHO: warm up" },
        { kind: "user", text: prompt },
        { kind: "assistant", text: `ECHO: ${prompt}` },
        { kind: "user", text: "long HOLD" },
        { kind: "assistant", text: "working... ECHO: long HOLD" },
        { kind: "user", text: "queued while busy" },
        { kind: "assistant", text: "ECHO: queued while busy" },
        { kind: "user", text: "abort me HOLD" },
        { kind: "assistant", text: "working... " },
        { kind: "interrupted", text: undefined },
        { kind: "user", text: "please ASK me" },
        { kind: "interrupted", text: undefined },
        { kind: "user", text: "after the question" },
        {
          kind: "assistant",
          text: "ECHO: [Request interrupted by user for tool use]\n | after the question",
        },
      ],
    );
    assert.deepEqual(
      history.body.events.map(({ seq }) => seq),
      history.body.events.map((_, index) => index + 1),
    );
    const page = await c.runner.request(
      `/v1/workspaces/${id}/history?after=2&limit=2`,
    );
    assert.deepEqual(
      page.body.events.map(({ seq }) => seq),
      [3, 4],
    );
    assert.equal(page.body.nextAfter, 4);
    assert.equal(page.body.hasMore, true);
  },
);

// ADM-270: what a prompt or an agent's report holds is text to Claude, never
// keys. Typed mid-turn too, where Claude queues it.
test(
  "control characters in text typed into Claude arrive as visible text and press no keys",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const input = (message, requestId) =>
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message,
        requestId,
        whenBusy: "followUp",
      });
    const idle = (what) =>
      c.within(
        c.activityUntil((a) => a.status === "idle"),
        what,
      );
    const modelSaw = (text, what) =>
      c.within(
        c.api.waitFor((line) => line.text === text),
        what,
      );
    await c.admClaude(["start", "--task"], "warm up");
    await modelSaw("warm up", "the task");
    await idle("idle after the task");

    const cases = [
      [
        "a paste end",
        "one\u001b[201~\r/clear\rtwo",
        "one\ufffd[201~\n/clear\ntwo",
      ],
      [
        "an 8-bit paste end",
        "one\u009b201~\u0003\u007f\u0000 three",
        "one\ufffd201~\ufffd\ufffd\ufffd three",
      ],
      [
        "terminal colours, a tab and Windows line ends",
        "\u001b[32mok\u001b[0m 12 tests\r\n\tcaf\u00e9 \u2713\r\nend",
        "\ufffd[32mok\ufffd[0m 12 tests\n    caf\u00e9 \u2713\nend",
      ],
    ];
    for (const [what, sent, seen] of cases) {
      const admitted = await input(sent, `text:${what}`);
      assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
      await modelSaw(seen, what);
      await idle(`idle after ${what}`);
      assert.equal((await input(sent, `text:${what}`)).status, 202);
    }
    // One conversation still, so nothing in the text ran as a command.
    const { body } = await c.runner.request(`/v1/workspaces/${id}/history`);
    assert.deepEqual(
      body.events
        .filter((event) => event.kind === "user")
        .map((event) => event.text),
      ["warm up", ...cases.map(([, , seen]) => seen)],
      "every text is one prompt, once",
    );

    assert.equal((await input("long HOLD", "text:hold")).status, 202);
    await modelSaw("long HOLD", "the turn in progress");
    const queued = await input("mid\u001b[201~\rturn", "text:queued");
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    assert.equal(queued.body.queued, true);
    c.api.release();
    await modelSaw("mid\ufffd[201~\nturn", "the text queued mid-turn");
  },
);

test(
  "a Claude whose turn ended with a background shell still running is reported as running, and takes prompts",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const input = (message, requestId, whenBusy) =>
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message,
        requestId,
        ...(whenBusy ? { whenBusy } : {}),
      });
    const sessions = join(c.state, "config", "sessions");
    // Claude's own session record: "shell" is Claude Code's state for a
    // finished turn with a background shell still running.
    const recordUntil = (status, what) =>
      c.within(
        (async () => {
          for (;;) {
            const records = await claudeSessionRecords(sessions);
            if (records.some((record) => record.status === status)) return;
            await c.pause(50);
          }
        })(),
        what,
      );
    await c.admClaude(["start", "--task"], "warm up");
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );

    // A background command that runs until the test writes to its FIFO.
    const fifo = join(c.state, "release-fifo");
    await run("mkfifo", [fifo]);
    const command = JSON.stringify({
      command: `cat ${fifo} >/dev/null`,
      run_in_background: true,
      description: "wait for the fifo",
    });
    {
      const first = await input(`go CALL:Bash ${command}`, "bot:1");
      assert.equal(first.status, 202, JSON.stringify(first.body));
    }
    await recordUntil("shell", "the turn ends with the shell running");
    const activity = await c.activity();
    assert.equal(activity.status, "running", JSON.stringify(activity));
    const status = await c.runner.request(`/v1/workspaces/${id}`);
    assert.equal(status.body.status, "running", JSON.stringify(status.body));
    assert.equal(status.body.backgroundShell, true);

    // Abort has no turn to stop: no Escape, Claude still runs its shell.
    const aborted = await c.runner.request(
      `/v1/workspaces/${id}/abort`,
      "POST",
      {},
    );
    assert.equal(aborted.status, 200, JSON.stringify(aborted.body));
    assert.equal(aborted.body.status, "running");
    await recordUntil("shell", "the shell still runs after abort");

    // Claude's prompt is open: a prompt starts a turn now, even with reject.
    const prompted = await input("while it waits", "bot:2", "reject");
    assert.equal(prompted.status, 202, JSON.stringify(prompted.body));
    assert.equal(prompted.body.queued, false);
    await c.within(
      c.api.waitFor((line) => line.text === "while it waits"),
      "the prompt reaches the model",
    );

    // The shell ends: Claude takes its result and finishes idle.
    await recordUntil("shell", "the prompt's turn ends");
    await writeFile(fifo, "done\n");
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle once the background shell ended",
    );
  },
);

// ADM-307, ADM-298: the turn is over, and only its background command runs on.
for (const role of ["coding", "bot"])
  test(
    `a ${role} Claude with only a background command left says so, and a prompt's wait returns its reply`,
    { skip, timeout: 120000 },
    async (t) => {
      const c = await claudeWorkspace(t, { role });
      const ask = (message, extra) =>
        c.within(
          c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
            message,
            ...extra,
          }),
          `an answer to ${message}`,
        );
      await c.admClaude(["start"]);
      await c.within(
        c.activityUntil((a) => a.status === "idle"),
        "Claude is ready",
      );
      assert.equal((await c.runtimeStatus()).waitsFor, undefined);

      const fifo = join(c.state, "release-fifo");
      await run("mkfifo", [fifo]);
      const call = JSON.stringify({
        command: `cat ${fifo} >/dev/null`,
        run_in_background: true,
        description: "wait for the fifo",
      });
      const started = await ask(`go\nSAY:STARTING\nCALL:Bash ${call}`, {
        waitMs: 15000,
      });
      assert.equal(started.status, 200, JSON.stringify(started.body));
      assert.equal(started.body.turn.status, "completed");
      assert.match(started.body.turn.reply, /^ECHO: /);

      const waiting = await c.runtimeStatus();
      // What scripts read stays as it was.
      assert.deepEqual(waiting.activity, { status: "running" });
      assert.equal(waiting.idleSeconds, undefined);
      const { seconds, ...waitsFor } = waiting.waitsFor;
      const command = `cat ${fifo} >/dev/null`;
      assert.deepEqual(waitsFor, {
        kind: "command",
        commands: [command.length > 80 ? `${command.slice(0, 79)}…` : command],
      });
      assert.ok(seconds < 60, String(seconds));

      // A turn beside the command is a turn.
      assert.equal((await ask("HOLD on")).status, 202);
      await c.within(
        c.api.waitFor((line) => line.text === "HOLD on"),
        "the turn",
      );
      const inTurn = await c.runtimeStatus();
      assert.deepEqual(inTurn.activity, { status: "running" });
      assert.equal(inTurn.waitsFor, undefined, JSON.stringify(inTurn));
      c.api.release();
      await c.within(
        (async () => {
          while (!(await c.runtimeStatus()).waitsFor) await c.pause(50);
        })(),
        "waiting again after the turn",
      );

      await writeFile(fifo, "done\n");
      await c.within(
        c.activityUntil((a) => a.status === "idle"),
        "idle once the command ended",
      );
      assert.equal((await c.runtimeStatus()).waitsFor, undefined);

      // Claude is restarted while a command is left. Its transcript still has
      // the command open, but a Claude that comes up is starting (ADM-299) and
      // waits for nothing, and the command ended with the one before.
      await ask(`go again\nCALL:Bash ${call}`, { waitMs: 15000 });
      assert.equal((await c.runtimeStatus()).waitsFor?.kind, "command");
      const pid = (
        await c.tmux("display-message", "-p", "-t", "=claude:", "#{pane_pid}")
      ).trim();
      await c.tmux("kill-server");
      await run("tail", ["--pid", pid, "-f", "/dev/null"]);
      // "r+" never blocks, whether or not the command outlived its Claude.
      await writeFile(fifo, "done\n", { flag: "r+" });
      const bin = join(c.state, "..", "held-bin");
      const held = join(bin, "held");
      await mkdir(bin, { recursive: true });
      await writeFile(held, "");
      const { stdout: claude } = await run("sh", ["-c", "command -v claude"]);
      await writeFile(
        join(bin, "claude"),
        `#!/bin/sh\nwhile [ -e '${held}' ]; do sleep 0.1; done\nexec '${claude.trim()}' "$@"\n`,
        { mode: 0o755 },
      );
      await c.admClaude(["boot"], "", {
        PATH: `${bin}:${imageDir}:${process.env.PATH}`,
      });
      const starting = await c.runtimeStatus();
      assert.deepEqual(starting.activity, { status: "starting" });
      assert.equal(starting.waitsFor, undefined, JSON.stringify(starting));
      await rm(held);
      await c.within(
        c.activityUntil((a) => a.status === "idle"),
        "idle after the restart",
      );
      assert.equal((await c.runtimeStatus()).waitsFor, undefined);
    },
  );

test(
  "a bot sees whether a Claude agent's prompt cache is warm, and must choose to reload or clear a cold one",
  { skip, timeout: 180000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const input = (message, requestId, extra = {}) =>
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message,
        requestId,
        ...extra,
      });
    const idle = (what) =>
      c.within(
        c.activityUntil((a) => a.status === "idle"),
        what,
      );
    const modelSaw = (text, what) =>
      c.within(
        c.api.waitFor((line) => line.text === text),
        what,
      );
    const cache = async () => {
      const status = await c.runner.request(`/v1/workspaces/${id}`);
      assert.equal(status.status, 200, JSON.stringify(status.body));
      return status.body.promptCache;
    };
    // The session record can say idle just before Claude writes its reply.
    const cacheUntil = (test, what) =>
      c.within(
        (async () => {
          for (;;) {
            const value = await cache();
            if (test(value)) return value;
            await c.pause(50);
          }
        })(),
        what,
      );
    const twoHoursPass = () => twoHoursPassFor(c.state);

    await c.admClaude(["start", "--task"], "warm up BIGCONTEXT");
    await modelSaw("warm up BIGCONTEXT", "the task");
    await idle("idle after the task");
    const warm = await cacheUntil(
      (value) => value?.state === "warm",
      "the cache is warm after the task",
    );
    assert.equal(warm.ttl, "1h");
    assert.ok(warm.contextTokens >= 150000, JSON.stringify(warm));
    assert.equal(
      Date.parse(warm.expiresAt) - Date.parse(warm.lastRequestAt),
      3600_000,
    );

    // Warm: a prompt goes straight in.
    assert.equal((await input("while warm", "bot:1")).status, 202);
    await modelSaw("while warm", "the warm prompt");
    await idle("idle after the warm prompt");

    // Cold: the prompt is refused with what reloading costs and both ways on.
    await twoHoursPass();
    const cold = await cache();
    assert.equal(cold.state, "cold", JSON.stringify(cold));
    const refused = await input("after lunch", "bot:2");
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "CLAUDE_CODE_CACHE_COLD");
    assert.match(refused.body.error.message, /150k tokens/);
    assert.match(refused.body.error.message, /conversation "clear"/);
    assert.match(refused.body.error.message, /conversation "continue"/);
    assert.ok(
      !c.api.requests.some((line) => line.text === "after lunch"),
      "a refused prompt never reaches Claude",
    );

    // continue: the bot chose to pay; the whole conversation is resent.
    const reloaded = await input("after lunch", "bot:3", {
      conversation: "continue",
    });
    assert.equal(reloaded.status, 202, JSON.stringify(reloaded.body));
    const resent = await modelSaw("after lunch", "the reloaded prompt");
    assert.ok(resent.messages > 1, JSON.stringify(resent));
    await idle("idle after the reload");

    // clear: Claude starts a new conversation, and the prompt is its first.
    await twoHoursPass();
    const busy = await input("clear me HOLD", "bot:4", {
      conversation: "continue",
    });
    assert.equal(busy.status, 202);
    await modelSaw("clear me HOLD", "a long turn");
    const clearWhileBusy = await input("fresh while busy", "bot:5", {
      conversation: "clear",
    });
    assert.equal(clearWhileBusy.status, 409, JSON.stringify(clearWhileBusy));
    assert.equal(clearWhileBusy.body.error.code, "AGENT_BUSY");
    c.api.release();
    await idle("idle after the long turn");
    await twoHoursPass();
    const before = (await c.runner.request(`/v1/workspaces/${id}`)).body
      .sessionId;
    const cleared = await input("start fresh on the ticket", "bot:6", {
      conversation: "clear",
    });
    assert.equal(cleared.status, 202, JSON.stringify(cleared.body));
    // Claude sends the /clear's local-command record with the first prompt.
    const fresh = await c.within(
      c.api.waitFor((line) => line.text?.endsWith("start fresh on the ticket")),
      "the fresh prompt",
    );
    assert.equal(fresh.roles.replaceAll("s", ""), "u", JSON.stringify(fresh));
    await idle("idle after the fresh prompt");
    const after = (await c.runner.request(`/v1/workspaces/${id}`)).body;
    assert.notEqual(after.sessionId, before);
    await cacheUntil(
      (value) => value?.state === "warm" && value.contextTokens < 150000,
      "the new conversation's cache is warm and small",
    );
    const history = await c.runner.request(
      `/v1/workspaces/${id}/history?after=0&limit=100`,
    );
    // The new conversation holds the /clear and the prompt; the fake echoes
    // every block Claude sent, the /clear's local-command record too.
    const events = history.body.events.map(({ kind, text }) => ({
      kind,
      text,
    }));
    assert.deepEqual(events.slice(0, 2), [
      { kind: "user", text: "/clear" },
      { kind: "user", text: "start fresh on the ticket" },
    ]);
    assert.equal(events.length, 3, JSON.stringify(events));
    assert.match(events[2].text, /^ECHO: .*start fresh on the ticket$/s);
  },
);

/**
 * The real `adm` CLI reaching this runner as it reaches a Pod's: a fake
 * lifecycle lists the workspace and a fake kubectl forwards to the runner.
 */
async function admReachingRunner(t, runnerUrl) {
  const root = await mkdtemp(join(tmpdir(), "adm-cli-claude-"));
  const lifecycle = createServer((request, response) => {
    const authorized =
      request.headers.authorization === "Bearer fixture-lifecycle-token";
    response.writeHead(authorized ? 200 : 401, {
      "content-type": "application/json",
    });
    response.end(
      JSON.stringify(
        authorized && request.url === "/v1/workspaces"
          ? [
              {
                id,
                name: "claude-131",
                role: "coding",
                namespace: "adm-claude-131",
                phase: "ready",
                image: "adm-code:test",
                storage_class: "adm-replicated",
                storage_size: "1Gi",
                cpu: "1",
                memory: "1Gi",
                agent_enabled: true,
                repositories: false,
                catalog: {},
                harness: "claude",
                model: { provider: "claude", id: "sonnet" },
                created_at: 1,
                runtime_status: {
                  podName: "workspace-claude",
                  podPhase: "Running",
                  ready: true,
                  activity: { status: "idle" },
                },
              },
            ]
          : { error: { code: "NOT_FOUND", message: request.url } },
      ),
    );
  });
  t.after(async () => {
    lifecycle.closeAllConnections();
    await new Promise((resolve) => lifecycle.close(resolve));
    await rm(root, { recursive: true });
  });
  await new Promise((resolve) => lifecycle.listen(0, "127.0.0.1", resolve));
  const kubectl = join(root, "kubectl");
  await writeFile(
    kubectl,
    `#!${process.execPath}
import http from "node:http";
const args = process.argv.slice(2);
if (args[0] === "get" && args[1] === "pod") {
  process.stdout.write(JSON.stringify({
    metadata: { name: "workspace-claude", namespace: "adm-claude-131", uid: "00000000-0000-4000-8000-000000000131", labels: { "adm.dev/workspace-id": ${JSON.stringify(id)}, "app.kubernetes.io/managed-by": "adm" } },
    spec: { serviceAccountName: "adm-runtime" },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }
  }));
} else if (args[0] === "exec") {
  process.stdout.write("pod-identity\\n");
} else if (args[0] === "port-forward") {
  const upstream = new URL(${JSON.stringify(runnerUrl)});
  const server = http.createServer((request, response) => {
    const proxy = http.request(new URL(request.url, upstream), { method: request.method, headers: request.headers }, (remote) => {
      response.writeHead(remote.statusCode ?? 502, remote.headers);
      remote.pipe(response);
    });
    proxy.on("error", (error) => { response.writeHead(502); response.end(String(error)); });
    request.pipe(proxy);
  });
  server.listen(0, "127.0.0.1", () => {
    process.stdout.write("Forwarding from 127.0.0.1:" + server.address().port + " -> 7432\\n");
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else {
  process.stderr.write("unexpected kubectl arguments: " + JSON.stringify(args));
  process.exit(2);
}
`,
    { mode: 0o755 },
  );
  await writeFile(join(root, "lifecycle-token"), "fixture-lifecycle-token\n", {
    mode: 0o600,
  });
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        admBinary,
        [
          "--state-dir",
          join(root, "state"),
          "--kubectl",
          kubectl,
          "--lifecycle-url",
          `http://127.0.0.1:${lifecycle.address().port}`,
          "--lifecycle-token-file",
          join(root, "lifecycle-token"),
          ...args,
        ],
        { env: withoutHostAdmEnvironment(), timeout: 120000 },
        (error, stdout, stderr) => {
          if (error && typeof error.code !== "number") return reject(error);
          resolve({ code: error ? error.code : 0, stdout, stderr });
        },
      );
    });
}

// ADM-225: Claude still writes to the old conversation's transcript after
// /clear (its cost), so the newest file is not always the current one.
test(
  "a waited prompt on a cleared conversation never answers with the old one's reply",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "the old conversation");
    await c.within(
      c.api.waitFor((line) => line.text === "the old conversation"),
      "the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );
    const { sessionId } = (await c.runner.request(`/v1/workspaces/${id}`)).body;
    const projects = join(c.state, "config", "projects");
    const [project] = await readdir(projects);
    const old = join(projects, project, `${sessionId}.jsonl`);

    const waited = c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
      message: "the new one HOLD",
      conversation: "clear",
      waitMs: 60000,
    });
    await c.within(
      c.api.waitFor((line) => line.text?.endsWith("the new one HOLD")),
      "the prompt in the new conversation",
    );
    // The late write, still the newest when the new turn ends.
    const later = new Date(Date.now() + 60_000);
    await utimes(old, later, later);
    // Claude idle on the old conversation while the new turn has no reply:
    // the wait is for the new one, so it must not end here.
    const { file, record } = await sessionRecordOf(c);
    await writeFile(
      file,
      JSON.stringify({ ...record, sessionId, status: "idle" }),
    );
    // Long enough for the runner to see it and answer wrongly.
    await Promise.race([
      waited,
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    // Claude's own record again: it only changes the status in it.
    await writeFile(file, JSON.stringify(record));
    c.api.release();
    const { status, body } = await c.within(waited, "the waited reply");
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.turn.status, "completed", JSON.stringify(body));
    assert.match(body.turn.reply, /^working\.\.\./, JSON.stringify(body));
    const history = await c.runner.request(
      `/v1/workspaces/${id}/history?after=0&limit=100`,
    );
    assert.doesNotMatch(
      JSON.stringify(history.body.events),
      /the old conversation/,
    );
  },
);

// ADM-225: Claude rewrites its session record in place, so a read can catch
// half of it. That is not a Claude that hasn't started.
test(
  "a prompt that meets a half-written session record waits for the rest of it",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "warm up");
    // Claude is idle before its task too: wait for the task first.
    await c.within(
      c.api.waitFor((line) => line.text === "warm up"),
      "the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );
    const { file } = await sessionRecordOf(c);
    const whole = await readFile(file, "utf8");
    await writeFile(file, whole.slice(0, 20));
    const prompted = c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
      message: "right after the turn",
    });
    // Long enough for the runner to read the half record and answer wrongly.
    await Promise.race([
      prompted,
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    await writeFile(file, whole);
    const { status, body } = await c.within(prompted, "the prompt's answer");
    assert.equal(status, 202, JSON.stringify(body));
    await c.within(
      c.api.waitFor((line) => line.text === "right after the turn"),
      "the prompt reaches the model",
    );
  },
);

// ADM-246: the records seen with Claude 2.1.354 when a Pod is replaced. The
// old Pod's Claude was killed and left its last one, `idle`, on the volume;
// the new Pod's Claude has the same PID, and its own first records have no
// status for about 100 ms. agent-ready believed the first and the prompt sent
// next was refused on the second.
test(
  "a Claude that is starting is neither ready nor given a prompt until its own record says idle",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "warm up");
    await c.within(
      c.api.waitFor((line) => line.text === "warm up"),
      "the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );
    const { file, record } = await sessionRecordOf(c);
    assert.equal(record.status, "idle");
    assert.ok(record.startedAt > 0, JSON.stringify(record));
    const post = (action, body) => {
      const answer = { done: false };
      answer.result = c.runner
        .request(`/v1/workspaces/${id}/${action}`, "POST", body)
        .finally(() => (answer.done = true));
      return answer;
    };
    const write = (value) => writeFile(file, JSON.stringify(value));
    // Long enough for the runner to read a record and answer wrongly.
    const answersWrongly = () =>
      new Promise((resolve) => setTimeout(resolve, 1000));

    await write({ ...record, startedAt: record.startedAt - 60_000 });
    const ready = post("agent-ready", {});
    const early = post("input", { message: "sent before Claude is up" });
    await answersWrongly();
    assert.deepEqual(
      [ready.done, early.done],
      [false, false],
      "the last Claude's record is not this one's",
    );

    const { status: _status, ...starting } = record;
    await write(starting);
    const late = post("input", { message: "sent while Claude starts" });
    await answersWrongly();
    assert.deepEqual(
      [ready.done, early.done, late.done],
      [false, false, false],
      "a record without a status is a Claude that is still starting",
    );

    await write(record);
    assert.equal((await c.within(ready.result, "agent-ready")).status, 200);
    for (const [name, sent] of Object.entries({ early, late })) {
      const { status, body } = await c.within(sent.result, `${name} prompt`);
      assert.equal(status, 202, `${name}: ${JSON.stringify(body)}`);
    }
    for (const text of ["sent before Claude is up", "sent while Claude starts"])
      await c.within(
        c.api.waitFor((line) => line.text.includes(text)),
        `the model gets "${text}"`,
      );
  },
);

test(
  "a session record with a status ADM does not know is an error, not a start",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start"]);
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle",
    );
    const { file, record } = await sessionRecordOf(c);
    await writeFile(file, JSON.stringify({ ...record, status: "dreaming" }));
    const { status, body } = await c.runner.request(
      `/v1/workspaces/${id}/input`,
      "POST",
      { message: "hello" },
    );
    assert.equal(status, 409, JSON.stringify(body));
    assert.match(body.error.message, /status "dreaming", which this ADM/);
  },
);

// ADM-225: claude --continue first names a conversation it never writes, and
// the resumed one about 50 ms later. Until then a prompt must still meet the
// real conversation, or a cold one would be reloaded without asking.
test(
  "a cold Claude agent whose record names a conversation not written yet still refuses to reload",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "warm up BIGCONTEXT");
    await c.within(
      c.api.waitFor((line) => line.text === "warm up BIGCONTEXT"),
      "the task",
    );
    await c.within(
      (async () => {
        for (;;) {
          const { body } = await c.runner.request(`/v1/workspaces/${id}`);
          if (body.status === "idle" && body.promptCache?.state === "warm")
            return;
          await c.pause(50);
        }
      })(),
      "idle on a warm cache",
    );
    await twoHoursPassFor(c.state);
    const { file, record } = await sessionRecordOf(c);
    await writeFile(
      file,
      JSON.stringify({
        ...record,
        sessionId: "0c0c0c0c-0000-4000-8000-000000000225",
      }),
    );
    const { status, body } = await c.runner.request(
      `/v1/workspaces/${id}/input`,
      "POST",
      { message: "after the restart" },
    );
    assert.equal(status, 409, JSON.stringify(body));
    assert.equal(body.error.code, "CLAUDE_CODE_CACHE_COLD");
  },
);

// ADM-188: adm prompt chooses the conversation, so a person (or the external
// MCP) can start a cold Claude agent fresh, as a bot's promptAgent can.
test(
  "adm prompt --clear starts a cold Claude agent on a new conversation and --conversation continue reloads it",
  { skip, timeout: 180000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const adm = await admReachingRunner(t, c.runner.url);
    const sessionId = async () =>
      (await c.runner.request(`/v1/workspaces/${id}`)).body.sessionId;
    const coldCache = async () => {
      await twoHoursPassFor(c.state);
      const status = await c.runner.request(`/v1/workspaces/${id}`);
      assert.equal(
        status.body.promptCache?.state,
        "cold",
        JSON.stringify(status.body.promptCache),
      );
    };
    await writeFile(join(c.checkout, "notes.md"), "work in progress\n");

    await c.admClaude(["start", "--task"], "warm up BIGCONTEXT");
    await c.within(
      c.api.waitFor((line) => line.text === "warm up BIGCONTEXT"),
      "the task",
    );
    // The session record can say idle just before Claude writes its reply.
    await c.within(
      (async () => {
        for (;;) {
          const cache = (await c.runner.request(`/v1/workspaces/${id}`)).body
            .promptCache;
          if (cache?.state === "warm") return;
          await c.pause(50);
        }
      })(),
      "the cache is warm after the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );

    // Cold: a plain prompt is refused and names both ways to choose.
    await coldCache();
    const refused = await adm(["prompt", "claude-131", "after lunch"]);
    assert.equal(refused.code, 1, JSON.stringify(refused));
    assert.match(refused.stderr, /CLAUDE_CODE_CACHE_COLD|prompt cache is cold/);
    assert.match(refused.stderr, /adm prompt claude-131 TEXT --clear/);
    assert.match(refused.stderr, /--conversation continue/);
    assert.match(refused.stderr, /--conversation clear/);
    assert.match(refused.stderr, /conversation "clear"/);

    // continue: the same conversation, reloaded.
    const kept = await sessionId();
    const reloaded = await adm([
      "prompt",
      "claude-131",
      "after lunch",
      "--conversation",
      "continue",
      "--wait",
    ]);
    assert.equal(reloaded.code, 0, JSON.stringify(reloaded));
    assert.match(reloaded.stdout, /^ECHO: .*after lunch\n$/s);
    assert.equal(await sessionId(), kept);

    // --clear: a new conversation, the prompt its first; files stay.
    await coldCache();
    const cleared = await adm([
      "prompt",
      "claude-131",
      "start fresh on the ticket",
      "--clear",
      "--wait",
    ]);
    assert.equal(cleared.code, 0, JSON.stringify(cleared));
    assert.match(cleared.stdout, /^ECHO: .*start fresh on the ticket\n$/s);
    const fresh = await sessionId();
    assert.notEqual(fresh, kept);
    const history = await c.runner.request(
      `/v1/workspaces/${id}/history?after=0&limit=100`,
    );
    assert.deepEqual(
      history.body.events.slice(0, 2).map(({ kind, text }) => ({ kind, text })),
      [
        { kind: "user", text: "/clear" },
        { kind: "user", text: "start fresh on the ticket" },
      ],
    );
    assert.equal(
      await readFile(join(c.checkout, "notes.md"), "utf8"),
      "work in progress\n",
    );

    // --conversation clear is the same, without --wait.
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the fresh prompt",
    );
    const again = await adm([
      "prompt",
      "claude-131",
      "and once more",
      "--conversation",
      "clear",
    ]);
    assert.equal(again.code, 0, JSON.stringify(again));
    await c.within(
      c.api.waitFor((line) => line.text?.endsWith("and once more")),
      "the second fresh prompt",
    );
    assert.notEqual(await sessionId(), fresh);
  },
);

// ADM-343: Claude's session record says that it waits a moment before its
// question is in the transcript, and a permission screen has no question.
test(
  "adm prompt --wait shows the question Claude asks, and nothing in its place when there is none",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const adm = await admReachingRunner(t, c.runner.url);
    await c.admClaude(["start", "--task"], "warm up");
    await c.within(
      c.api.waitFor((line) => line.text === "warm up"),
      "the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the task",
    );
    const waited = adm(["prompt", "claude-131", "go on HOLD", "--wait"]);
    await c.within(
      c.api.waitFor((line) => line.text?.endsWith("go on HOLD")),
      "the turn streams",
    );
    const { file, record } = await sessionRecordOf(c);
    await writeFile(
      file,
      JSON.stringify({
        ...record,
        status: "waiting",
        waitingFor: "permission prompt",
      }),
    );
    const unasked = await c.within(waited, "the wait ends");
    assert.equal(unasked.code, 1, JSON.stringify(unasked));
    assert.equal(
      unasked.stderr,
      "adm: claude-131 is waiting on its own question; answer it with adm claude-131\n",
    );
    c.api.release();
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the held turn",
    );

    // The answer with a question, from a stand-in for the runner: with Claude
    // it is chance whether the question is in the transcript in time.
    const turn = {
      status: "waiting",
      pendingQuestions: [
        {
          header: "Colour",
          question: "Which colour?",
          multiSelect: false,
          options: [{ label: "Red", description: "red" }, { label: "Blue" }],
        },
      ],
    };
    const answering = createServer((request, response) => {
      request.resume();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ status: "admitted", turn }));
    });
    t.after(() => {
      answering.closeAllConnections();
      answering.close();
    });
    await new Promise((resolve) => answering.listen(0, "127.0.0.1", resolve));
    const askingAdm = await admReachingRunner(
      t,
      `http://127.0.0.1:${answering.address().port}`,
    );
    const asked = await askingAdm(["prompt", "claude-131", "ASK", "--wait"]);
    assert.equal(asked.code, 1, JSON.stringify(asked));
    assert.equal(
      asked.stderr,
      "adm: claude-131 is waiting on its own question; answer it with adm claude-131:\n  Colour: Which colour?\n    - Red: red\n    - Blue\n",
    );
  },
);

test(
  "a Claude agent's history can be read from its newest events",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "one");
    await c.within(
      c.api.waitFor((line) => line.text === "one"),
      "the task",
    );
    for (const [index, text] of ["two", "three"].entries()) {
      await c.within(
        c.activityUntil((a) => a.status === "idle"),
        "idle",
      );
      const sent = await c.runner.request(
        `/v1/workspaces/${id}/input`,
        "POST",
        { message: text, requestId: `bot:${index}` },
      );
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    }
    const page = await c.within(
      (async () => {
        for (;;) {
          const value = await c.runner.request(
            `/v1/workspaces/${id}/history?last=3`,
          );
          if (value.body.events?.at(-1)?.text === "ECHO: three") return value;
          await c.pause(50);
        }
      })(),
      "the newest reply",
    );
    assert.deepEqual(
      page.body.events.map(({ seq, kind, text }) => ({ seq, kind, text })),
      [
        { seq: 4, kind: "assistant", text: "ECHO: two" },
        { seq: 5, kind: "user", text: "three" },
        { seq: 6, kind: "assistant", text: "ECHO: three" },
      ],
    );
    assert.equal(page.body.hasEarlier, true);
    assert.equal(page.body.hasMore, false);
    assert.equal(page.body.nextAfter, 6);
  },
);

// TASK-244: an input with waitMs answers when the turn it started ends, with
// Claude's final reply, or "running" at waitMs while the turn goes on.
test(
  "a Claude agent's prompt can wait for its turn's final reply",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    await c.admClaude(["start", "--task"], "one");
    await c.within(
      c.api.waitFor((line) => line.text === "one"),
      "the task",
    );
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle",
    );
    // The deadline is past waitMs, so a wait that misses the end of the turn
    // shows as the runner's own answer (turn running), not a test timeout
    // (TASK-270).
    const waited = await within(
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message: "two",
        waitMs: 60000,
      }),
      75000,
      "the waited reply",
    );
    assert.equal(waited.status, 200, JSON.stringify(waited.body));
    assert.deepEqual(waited.body.turn, {
      status: "completed",
      seq: 4,
      reply: "ECHO: two",
    });

    const held = await c.within(
      c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
        message: "HOLD three",
        waitMs: 1500,
      }),
      "the bounded wait",
    );
    assert.equal(held.status, 200, JSON.stringify(held.body));
    assert.deepEqual(held.body.turn, { status: "running" });
    assert.equal((await c.activity()).status, "running");
    c.api.release();
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "the held turn ends on its own",
    );
  },
);

// ADM-258: Claude marks its record idle some 85 ms before it writes a tool's
// result and its final answer, so the newest text is then the one from before
// the tool.
for (const conversation of ["continue", "clear"])
  test(
    `a prompt's wait answers with what Claude says after its tools (${conversation})`,
    { skip, timeout: 120000 },
    async (t) => {
      const c = await claudeWorkspace(t);
      await c.admClaude(["start", "--task"], "one");
      await c.within(
        c.api.waitFor((line) => line.text === "one"),
        "the task",
      );
      await c.within(
        c.activityUntil((a) => a.status === "idle"),
        "idle",
      );
      for (let turn = 0; turn < 3; turn++) {
        const waited = await within(
          c.runner.request(`/v1/workspaces/${id}/input`, "POST", {
            message: `go ${turn}\nSAY:STARTING NOW\nTOOL:sleep 0.3`,
            conversation,
            waitMs: 60000,
          }),
          75000,
          "the waited reply",
        );
        assert.equal(waited.status, 200, JSON.stringify(waited.body));
        assert.equal(waited.body.turn.status, "completed");
        assert.equal(waited.body.turn.reply, "ECHO: ");
      }
    },
  );

// ADM-68: adm stop waits for a Claude agent's work through the same /drain,
// and adm start waits on /agent-ready until Claude takes a prompt.
test(
  "a stop waits for Claude's turn and question but no background shell, and a start waits until Claude is ready",
  { skip, timeout: 120000 },
  async (t) => {
    const c = await claudeWorkspace(t);
    const url = `${c.runner.url}/v1/workspaces/${id}`;
    const post = (path, body = {}) =>
      c.runner.request(`/v1/workspaces/${id}${path}`, "POST", body);
    const ready = post("/agent-ready");
    await c.admClaude(["start"]);
    assert.equal((await c.within(ready, "Claude is ready")).status, 200);
    assert.equal((await c.activity()).status, "idle");
    await c.within(followDrain(t, url).drained(), "an idle Claude drains");
    // Idle for a stop of its own too (ADM-198), but only since just now.
    const idle = () => c.within(askIdle(url, 0), "an answer about idleness");
    assert.deepEqual(await idle(), { drained: true });
    assert.match(
      (await c.within(askIdle(url, 3600), "an answer")).notIdle,
      /^it worked \d+ s ago$/,
    );

    // A turn.
    assert.equal(
      (await post("/input", { message: "HOLD the line" })).status,
      202,
    );
    const turn = followDrain(t, url);
    await c.within(turn.waitsFor(["the current turn"]), "the turn is named");
    assert.deepEqual(await idle(), { notIdle: "the current turn" });
    c.api.release();
    await c.within(turn.drained(), "drained after the turn");

    // A turn that is over but left a background shell running.
    const fifo = join(c.state, "release-fifo");
    await run("mkfifo", [fifo]);
    const command = JSON.stringify({
      command: `cat ${fifo} >/dev/null`,
      run_in_background: true,
      description: "wait for the fifo",
    });
    assert.equal(
      (await post("/input", { message: `go CALL:Bash ${command}` })).status,
      202,
    );
    await c.within(
      (async () => {
        const status = () => c.runner.request(`/v1/workspaces/${id}`);
        while (!(await status()).body.backgroundShell) await c.pause(50);
      })(),
      "a background shell is left",
    );
    await c.within(followDrain(t, url).drained(), "the shell is no turn");
    assert.deepEqual(await idle(), {
      notIdle: "a background task Claude Code started",
    });
    await writeFile(fifo, "done\n");
    await c.within(
      c.activityUntil((a) => a.status === "idle"),
      "idle after the shell",
    );

    // Claude's own question: only a person or --force ends it.
    assert.equal((await post("/input", { message: "ASK me" })).status, 202);
    const question = followDrain(t, url);
    await c.within(
      (async () => {
        const waiting = await c.activityUntil((a) => a.pendingQuestions);
        const text = waiting.pendingQuestions[0].question;
        await question.waitsFor([
          `an answer to Claude's question "${text}" (adm claude-131)`,
        ]);
      })(),
      "the question is named",
    );
    assert.match((await idle()).notIdle, /^an answer to Claude's question/);
    await c.within(followDrain(t, url, true).drained(), "force drains");
    await c.within(question.drained(), "the waiting stop sees it end");
    assert.equal((await c.activity()).status, "idle");
  },
);

test(
  "a start hears why Claude did not come up",
  { skip, timeout: 60000 },
  async (t) => {
    const c = await claudeWorkspace(t, { readyDeadlineMs: 1000 });
    const refused = await c.runner.request(
      `/v1/workspaces/${id}/agent-ready`,
      "POST",
      {},
    );
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error.code, "CLAUDE_CODE_NOT_READY");
  },
);
