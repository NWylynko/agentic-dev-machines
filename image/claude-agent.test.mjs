// A bot's Claude Code agent (TASK-141): in a workspace with harness "claude",
// `adm-claude start --task` (run by the lifecycle once the workspace is
// ready) starts Claude in tmux with nobody attached: no onboarding, trust or
// permission screen, the task as its first prompt, the workspace's model, and
// messageManager as an MCP tool that reaches the lifecycle with the Pod's
// token. After a Pod restart `adm-claude boot` resumes that conversation and
// never sends the task again. Drives the real `adm-claude`, `claude` and tmux
// against a fake Anthropic API and a fake lifecycle, logged in like a Pod
// (an OAuth access token, no API key).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { claudeSessionRecord, claudeUnderTest } from "./claude-under-test.mjs";
import { startTuiFake } from "./claude-tui-fake-api.mjs";
import { ClaudeCodeSession } from "../packages/runner/src/claude-agent.ts";

const run = promisify(execFile);
const imageDir = new URL(".", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });

const botId = "b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0";
const agentId = "a9e1a9e1a9e1a9e1a9e1a9e1a9e1a9e1";

// Fails loudly instead of hanging; the only timer, and only in the test.
const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref()),
  ]);

/** A fake lifecycle: Claude's login, an empty connector catalog, and agent messages. */
function startFakeLifecycle() {
  const messages = [];
  const listeners = new Set();
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const send = (status, value) =>
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.headers.authorization !== "Bearer pod-identity")
      return send(403, { error: { message: "not the Pod's token" } });
    if (request.url === "/v1/runtime/claude/credentials")
      return send(200, {
        accessToken: "sk-ant-oat01-fixture",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        oauthAccount: { accountUuid: "acct-fixture", emailAddress: "nick@example.com", organizationUuid: "org-fixture" },
      });
    if (request.url === "/v1/runtime/connectors/catalog") return send(200, []);
    const message = /^\/v1\/workspaces\/([^/]+)\/runtime\/message$/.exec(request.url);
    if (message && request.method === "POST") {
      const entry = { manager: message[1], body: JSON.parse(raw) };
      messages.push(entry);
      listeners.forEach((listener) => listener(entry));
      return send(202, { status: "admitted" });
    }
    send(404, { error: { message: `unexpected ${request.method} ${request.url}` } });
  });
  const nextMessage = () =>
    new Promise((resolve) => {
      if (messages.length) return resolve(messages[0]);
      listeners.add(resolve);
    });
  return { server, messages, nextMessage };
}

test(
  "a claude workspace starts Claude Code unattended on its task, reports back with messageManager, and resumes after a restart",
  { skip, timeout: 120000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-agent-"));
    const api = startTuiFake();
    const lifecycle = startFakeLifecycle();
    for (const server of [api.server, lifecycle.server])
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const checkout = join(directory, "repos", "octo", "app.web_1");
    const state = join(directory, "state");
    const config = join(state, "config");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(directory, "tmux"));
    const workspace = join(directory, "workspace.json");
    await writeFile(
      workspace,
      JSON.stringify({
        id: agentId,
        name: "claude-131",
        role: "coding",
        cwd: checkout,
        repositories: false,
        harness: "claude",
        manager: botId,
        model: { provider: "claude", id: "sonnet" },
        effort: "xhigh",
      }),
    );
    const identity = join(directory, "identity-token");
    await writeFile(identity, "pod-identity\n");
    const env = {
      // adm-claude, adm-claude-mcp and adm-claude-credentials are in /usr/local/bin in the image.
      PATH: `${imageDir}:${process.env.PATH}`,
      HOME: directory,
      ADM_LIFECYCLE_URL: `http://127.0.0.1:${lifecycle.server.address().port}`,
      ADM_LIFECYCLE_TOKEN_FILE: identity,
      ADM_CLAUDE_STATE: state,
      ADM_WORKSPACE_CONFIG: workspace,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // Offer MCP tools directly instead of behind ToolSearch, so the fake
      // model can call messageManager in one step.
      ENABLE_TOOL_SEARCH: "false",
      // A private tmux server, as the Pod has its own.
      TMUX_TMPDIR: join(directory, "tmux"),
    };
    const tmuxIn = (...args) => run("tmux", args, { env }).then(({ stdout }) => stdout);
    t.after(async () => {
      // Claude writes its config on the way out: wait for it before rm.
      const pid = (await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}").catch(() => "")).trim();
      await tmuxIn("kill-server").catch(() => {});
      if (pid) await run("tail", ["--pid", pid, "-f", "/dev/null"]);
      for (const server of [api.server, lifecycle.server]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await rm(directory, { recursive: true, maxRetries: 10 });
    });
    const admClaude = async (args, input = "") => {
      const child = spawn(join(imageDir, "adm-claude"), args, { cwd: "/", env, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end(input);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const [code] = await once(child, "close");
      assert.equal(code, 0, `adm-claude ${args.join(" ")}: ${output}`);
    };
    const screen = () => tmuxIn("capture-pane", "-p", "-t", "=claude:");
    // Claude's own record of the running session (research/claude-code/tui-driving.md).
    // With sessionId, only a record of that conversation counts: a --continue
    // start first writes a fresh sessionId and switches to the resumed one
    // about 50 ms later (Claude Code 2.1.337), so its first idle record can
    // still carry the fresh one on a slow machine (main 5c3c865, CI run 49889638184).
    const sessionRecord = async (status, sessionId) => {
      const pid = (await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}")).trim();
      const file = join(config, "sessions", `${pid}.json`);
      await mkdir(join(config, "sessions"), { recursive: true });
      return new Promise((resolve) => {
        const watcher = watch(join(config, "sessions"));
        const check = async () => {
          const record = await claudeSessionRecord(file);
          if (record?.status === status && (sessionId === undefined || record.sessionId === sessionId))
            watcher.close(), resolve(record);
        };
        watcher.on("change", check);
        check();
      });
    };

    const task = `Fix issue #131.\nCALL:mcp__manager__messageManager {"text":"done: PR #7"}`;
    await admClaude(["start", "--task"], task);
    const message = await within(lifecycle.nextMessage(), 60000, "messageManager reaches the lifecycle").catch(
      async (error) => {
        console.log(await screen().catch(() => "no claude session"), JSON.stringify(api.requests, null, 1));
        throw error;
      },
    );
    assert.equal(message.manager, botId);
    assert.equal(message.body.text, "done: PR #7");
    assert.match(message.body.requestId, new RegExp(`^${agentId}:`));
    const first = await within(sessionRecord("idle"), 30000, "Claude idle after its task");
    const prompts = api.requests.filter((request) => request.text === task);
    assert.equal(prompts.length, 1, "the task is Claude's first prompt, sent once");
    assert.match(prompts[0].model, /sonnet/, "the workspace's model.id is Claude's --model");
    // TASK-312: the workspace's effort is Claude's --effort, on every request.
    assert.equal(prompts[0].effort, "xhigh", JSON.stringify(prompts[0]));
    assert.doesNotMatch(
      await screen(),
      /trust this folder|Bypass Permissions mode|text style|external CLAUDE\.md|Do you want/,
    );

    // A Pod restart takes tmux and Claude with it; the entrypoint's boot
    // resumes the conversation, and Claude gets no new prompt.
    const requestsBefore = api.requests.length;
    await tmuxIn("kill-server");
    await run("tail", ["--pid", String(first.pid), "-f", "/dev/null"]);
    await admClaude(["boot"]);
    // Times out if boot never resumes the same conversation.
    const resumed = await within(
      sessionRecord("idle", first.sessionId),
      30000,
      "Claude idle on the same conversation after the restart",
    );
    assert.notEqual(resumed.pid, first.pid);
    assert.equal(resumed.sessionId, first.sessionId, "boot continues the same conversation");
    assert.equal(api.requests.length, requestsBefore, "the task is never sent again");
    // The restarted Claude keeps the workspace's effort (its command line).
    const restartedCommand = await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}").then((pid) =>
      readFile(`/proc/${pid.trim()}/cmdline`, "utf8"),
    );
    assert.match(restartedCommand.replaceAll("\0", " "), /--effort xhigh /, restartedCommand);
    assert.match(await screen(), /Fix issue #131/, "the conversation is back on screen");
    assert.equal(existsSync(join(state, "task")), false, "the task leaves the volume once Claude has it");

    // The runner's driver (TASK-142) on this Claude: the session record says
    // running, waiting and idle; a paste is taken; Escape ends a turn and a
    // question; the transcript reads back as prompts and final replies. A
    // Claude release that changes any of it fails here, in the image smoke.
    Object.assign(process.env, { TMUX_TMPDIR: env.TMUX_TMPDIR, ADM_CLAUDE_STATE: state });
    const claudeCode = new ClaudeCodeSession({
      id: agentId,
      name: "claude-131",
      role: "coding",
      environment: "pod",
      localRoot: directory,
      cwd: checkout,
      harness: "claude",
    });
    const statusBecomes = async (status) => {
      for (;;) {
        const current = await claudeCode.status();
        if (current.status === status) return current;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    assert.equal((await claudeCode.status()).status, "idle");
    await claudeCode.input("hold on HOLD", "r1", "steer");
    await within(api.waitFor((line) => line.text === "hold on HOLD"), 30000, "the held turn");
    assert.equal((await claudeCode.status()).status, "running");
    assert.equal((await claudeCode.abort()).status, "idle");
    await claudeCode.input("please ASK", "r2", "steer");
    const waiting = await within(statusBecomes("waiting"), 30000, "Claude asks");
    assert.equal(waiting.waitingFor, "input needed");
    assert.equal((await claudeCode.abort()).status, "idle");

    // A person attaches (ADM-2). Drawing Claude's screen wipes whatever adm
    // printed before it, so the way out is on the session's status line. That
    // key leaves Claude running, and it takes prompts afterwards.
    const person = (...args) => tmuxIn("-L", "person", ...args);
    const pidBefore = (await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}")).trim();
    await person(
      ...["new-session", "-d", "-s", "terminal", "-x", "100", "-y", "40"],
      "env -u TMUX adm-claude attach; tmux wait-for -S detached; exec sleep 86400",
    );
    t.after(() => person("kill-server").catch(() => {}));
    const shown = await within(
      (async () => {
        for (;;) {
          const seen = await person("capture-pane", "-p", "-t", "=terminal:");
          if (/detaches/.test(seen)) return seen;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })(),
      30000,
      "the status line says how to detach",
    );
    assert.match(shown, /Ctrl-b d detaches, Ctrl-C goes to Claude/, shown);
    assert.match(shown, /hold on HOLD/, "Claude's own screen is above it");
    const detached = person("wait-for", "detached");
    await person("send-keys", "-t", "=terminal:", "C-b", "d");
    await within(detached, 30000, "Ctrl-b d detaches");
    assert.equal(
      (await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid} #{session_attached}")).trim(),
      `${pidBefore} 0`,
      "the same Claude runs on with nobody attached",
    );
    await claudeCode.input("last one", "r3", "reject");
    await within(api.waitFor((line) => line.text?.includes("last one")), 30000, "the last prompt");
    await within(statusBecomes("idle"), 30000, "idle at the end");
    // The session record can say idle just before Claude writes its final
    // reply to the transcript (research/claude-code/tui-driving.md), so read
    // the history until that reply is in it.
    const history = await within(
      (async () => {
        for (;;) {
          const page = await claudeCode.history({ after: 0, limit: 100 });
          if (page.events.at(-1)?.kind === "assistant") return page;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      })(),
      30000,
      "the final reply in the transcript",
    );
    // The fake echoes nothing after a tool result: "ECHO: " is the final
    // reply after messageManager.
    assert.deepEqual(history.events.map(({ kind, text }) => [kind, text]), [
      ["user", task],
      ["assistant", "ECHO: "],
      ["user", "hold on HOLD"],
      ["assistant", "working... "],
      ["interrupted", undefined],
      ["user", "please ASK"],
      ["interrupted", undefined],
      ["user", "last one"],
      ["assistant", "ECHO: [Request interrupted by user for tool use]\n | last one"],
    ]);
  },
);

// TASK-159: a person's `adm claude NAME` (no harness claude) on a bot starts
// in ~ and must not stop on "trust this folder": every start trusts
// /workspace, /repos, $HOME and the physical cwd. Only harness claude skips
// permissions; a person's Claude still asks.
test(
  "a person's adm claude on a bot opens in ~ without a trust screen, and still asks for permissions",
  { skip, timeout: 120000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-person-"));
    const api = startTuiFake();
    const lifecycle = startFakeLifecycle();
    for (const server of [api.server, lifecycle.server])
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = join(directory, "home");
    const state = join(directory, "state");
    const config = join(state, "config");
    await mkdir(config, { recursive: true });
    await mkdir(home);
    await mkdir(join(directory, "tmux"));
    // Onboarding was done once on this volume; trust was never answered.
    await writeFile(
      join(config, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true, theme: "dark" }),
    );
    const workspace = join(directory, "workspace.json");
    await writeFile(
      workspace,
      JSON.stringify({
        id: botId,
        name: "clubhouse-dev",
        role: "bot",
        cwd: home,
        repositories: false,
      }),
    );
    const identity = join(directory, "identity-token");
    await writeFile(identity, "pod-identity\n");
    const env = {
      PATH: `${imageDir}:${process.env.PATH}`,
      HOME: home,
      ADM_LIFECYCLE_URL: `http://127.0.0.1:${lifecycle.server.address().port}`,
      ADM_LIFECYCLE_TOKEN_FILE: identity,
      ADM_CLAUDE_STATE: state,
      ADM_WORKSPACE_CONFIG: workspace,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      TMUX_TMPDIR: join(directory, "tmux"),
    };
    const tmuxIn = (...args) =>
      run("tmux", args, { env }).then(({ stdout }) => stdout);
    t.after(async () => {
      const pid = (
        await tmuxIn(
          "display-message",
          "-p",
          "-t",
          "=claude:",
          "#{pane_pid}",
        ).catch(() => "")
      ).trim();
      await tmuxIn("kill-server").catch(() => {});
      if (pid) await run("tail", ["--pid", pid, "-f", "/dev/null"]);
      for (const server of [api.server, lifecycle.server]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await rm(directory, { recursive: true, maxRetries: 10 });
    });
    await run(join(imageDir, "adm-claude"), ["start"], { cwd: "/", env });
    const screen = () => tmuxIn("capture-pane", "-p", "-t", "=claude:");
    // Ready when Claude has written its session record as idle; a trust
    // screen comes before that and would hold it back.
    const pid = (
      await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}")
    ).trim();
    const deadline = Date.now() + 60000;
    for (;;) {
      const record = await claudeSessionRecord(
        join(config, "sessions", `${pid}.json`),
      );
      if (record?.status === "idle") break;
      if (Date.now() > deadline)
        assert.fail(`Claude not ready in ~ within 60 s:\n${await screen()}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const shown = await screen();
    assert.doesNotMatch(shown, /trust this folder|Do you want/, shown);
    assert.doesNotMatch(
      shown,
      /bypass permissions/i,
      "a person's Claude keeps its permission prompts",
    );
    const projects = JSON.parse(
      await readFile(join(config, ".claude.json"), "utf8"),
    ).projects;
    for (const trusted of ["/workspace", "/repos", home])
      assert.equal(projects[trusted]?.hasTrustDialogAccepted, true, trusted);
    // Import approval stays the person's to give.
    assert.notEqual(projects[home].hasClaudeMdExternalIncludesApproved, true);
  },
);

// ADM-344: `adm-claude run` passes the initial task as Claude's positional
// argument; a task starting with `-` or `--` (such as a bullet list) must not
// be read as a CLI option and must reach the model unchanged.
test(
  "a claude workspace starts on a first task that begins with - or -- unchanged",
  { skip, timeout: 120000 },
  async (t) => {
    for (const task of ["- fix the bug\n- add a test", "-- fix the bug"]) {
      await t.test(`task ${JSON.stringify(task)}`, async (t) => {
        const directory = await mkdtemp(join(tmpdir(), "adm-claude-dash-"));
        const api = startTuiFake();
        const lifecycle = startFakeLifecycle();
        for (const server of [api.server, lifecycle.server])
          await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const checkout = join(directory, "repo");
        const state = join(directory, "state");
        const config = join(state, "config");
        await mkdir(checkout, { recursive: true });
        await mkdir(state, { recursive: true });
        await mkdir(join(directory, "tmux"));
        const workspace = join(directory, "workspace.json");
        await writeFile(
          workspace,
          JSON.stringify({
            id: agentId,
            name: "claude-344",
            role: "coding",
            cwd: checkout,
            repositories: false,
            harness: "claude",
            model: { provider: "claude", id: "sonnet" },
          }),
        );
        const identity = join(directory, "identity-token");
        await writeFile(identity, "pod-identity\n");
        const env = {
          PATH: `${imageDir}:${process.env.PATH}`,
          HOME: directory,
          ADM_LIFECYCLE_URL: `http://127.0.0.1:${lifecycle.server.address().port}`,
          ADM_LIFECYCLE_TOKEN_FILE: identity,
          ADM_CLAUDE_STATE: state,
          ADM_WORKSPACE_CONFIG: workspace,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.server.address().port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          TMUX_TMPDIR: join(directory, "tmux"),
        };
        const tmuxIn = (...args) =>
          run("tmux", args, { env }).then(({ stdout }) => stdout);
        t.after(async () => {
          const pid = (
            await tmuxIn(
              "display-message",
              "-p",
              "-t",
              "=claude:",
              "#{pane_pid}",
            ).catch(() => "")
          ).trim();
          await tmuxIn("kill-server").catch(() => {});
          if (pid) await run("tail", ["--pid", pid, "-f", "/dev/null"]);
          for (const server of [api.server, lifecycle.server]) {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
          }
          await rm(directory, { recursive: true, maxRetries: 10 });
        });

        const child = spawn(join(imageDir, "adm-claude"), ["start", "--task"], {
          cwd: "/",
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin.end(task);
        let output = "";
        child.stdout.on("data", (chunk) => (output += chunk));
        child.stderr.on("data", (chunk) => (output += chunk));
        const [code] = await once(child, "close");
        assert.equal(code, 0, `adm-claude start --task: ${output}`);

        // Fail at once if Claude exits (e.g. "unknown option") instead of
        // waiting for the timeout.
        const exitFile = join(state, "exit.json");
        const watcher = watch(state);
        const exited = new Promise((_, reject) => {
          const check = async () => {
            if (!existsSync(exitFile)) return;
            const info = JSON.parse(await readFile(exitFile, "utf8"));
            reject(
              new Error(
                `Claude exited with status ${info.status}:\n${info.screen}`,
              ),
            );
          };
          watcher.on("change", check);
          check();
        });
        let request;
        try {
          request = await within(
            Promise.race([
              api.waitFor(
                (line) =>
                  Boolean(line.text) && !line.text.includes("SUGGESTION MODE"),
              ),
              exited,
            ]),
            30000,
            "Claude sends the first task",
          );
        } finally {
          watcher.close();
        }
        assert.equal(request.text, task);

        const pid = (
          await tmuxIn("display-message", "-p", "-t", "=claude:", "#{pane_pid}")
        ).trim();
        await mkdir(join(config, "sessions"), { recursive: true });
        const sessions = watch(join(config, "sessions"));
        try {
          await within(
            new Promise((resolve) => {
              const check = async () => {
                const record = await claudeSessionRecord(
                  join(config, "sessions", `${pid}.json`),
                );
                if (record?.status === "idle") resolve(record);
              };
              sessions.on("change", check);
              check();
            }),
            30000,
            "Claude idle after its task",
          );
        } finally {
          sessions.close();
        }
      });
    }
  },
);
