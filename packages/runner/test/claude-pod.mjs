// Claude Code in a test "Pod" (TASK-313/314): the real `adm-claude` and
// `claude` in a private tmux server, against the fake Anthropic API through a
// proxy that keeps every model request whole, so a test can compare what
// Claude sent the model with what Pi sent. Import after
// ../../../image/claude-under-test.mjs (it clears $TMUX).
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { claudeSessionRecords } from "../../../image/claude-under-test.mjs";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);

/** Polls `check` until it returns something truthy. */
export const until = async (check, what, ms = 30000) => {
  // A check that never holds must not keep the test file running.
  const deadline = Date.now() + ms;
  return within(
    (async () => {
      while (Date.now() < deadline) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return new Promise(() => {}); // `within` says what timed out
    })(),
    ms,
    what,
  );
};

/** Every text Claude sent the model in one request: system and messages. */
export function requestText(raw) {
  const body = JSON.parse(raw);
  const texts = [];
  const add = (content) => {
    if (typeof content === "string") texts.push(content);
    else
      for (const block of content ?? []) if (block.text) texts.push(block.text);
  };
  add(body.system);
  for (const message of body.messages) add(message.content);
  return texts.join("\n");
}

/**
 * Claude Code for one workspace. `root` holds its tmux socket; `env` is what
 * the Pod gives adm-claude (lifecycle URL and token, workspace config, Claude
 * state, runtime port). Register `stop` with t.after before awaiting `start`.
 */
export async function claudePod({ root, apiPort, env }) {
  const bodies = [];
  let answering = true;
  let held = Promise.resolve();
  const proxy = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (
      request.url.startsWith("/v1/messages") &&
      !request.url.includes("count_tokens")
    )
      bodies.push(raw);
    // The model never answers: Claude waits until it is killed.
    if (!answering) return;
    await held;
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: apiPort,
        path: request.url,
        method: request.method,
        headers: request.headers,
      },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.end(raw);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  await mkdir(join(root, "tmux"), { recursive: true });
  const fullEnv = {
    ...withoutHostAdmEnvironment(),
    PATH: `${imageDir}:${process.env.PATH}`,
    HOME: root,
    TMUX_TMPDIR: join(root, "tmux"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxy.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...env,
  };
  const state = fullEnv.ADM_CLAUDE_STATE;
  const tmux = (...args) =>
    run("tmux", args, { env: fullEnv }).then(({ stdout }) => stdout);
  const admClaude = async (args, input = "") => {
    const child = spawn(join(imageDir, "adm-claude"), args, {
      cwd: "/",
      env: fullEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(input);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, `adm-claude ${args.join(" ")}: ${output}`);
  };
  const stopClaude = async (signal) => {
    const pid = (
      await tmux(
        "display-message",
        "-p",
        "-t",
        "=claude:",
        "#{pane_pid}",
      ).catch(() => "")
    ).trim();
    if (signal && pid && pid !== "0") process.kill(Number(pid), signal);
    await tmux("kill-server").catch(() => {});
    if (pid && pid !== "0")
      await run("tail", ["--pid", pid, "-f", "/dev/null"]);
  };
  return {
    state,
    bodies,
    admClaude,
    /** Waits until Claude's session record says idle; dumps its screen if not. */
    idle: () =>
      until(
        async () =>
          (await claudeSessionRecords(join(state, "config", "sessions"))).some(
            (record) => record.status === "idle",
          ),
        "Claude idle",
      ).catch(async (error) => {
        console.log(
          "Claude's screen:",
          await tmux("capture-pane", "-p", "-t", "=claude:").catch(
            (e) => e.message,
          ),
        );
        throw error;
      }),
    /**
     * The newest turn request that carries `text`, as text. Claude's title
     * request quotes a prompt in <session> tags and is not a turn. The fake
     * API answers a prompt with ASK, HOLD or TOOL: in it specially.
     */
    requestWith: (text, what) =>
      until(
        () =>
          bodies.findLast(
            (raw) => raw.includes(text) && !raw.includes("<session>"),
          ),
        what,
      ).then(requestText),
    /** Typed as a person (or the runner's paste) would. */
    prompt: async (text) => {
      await tmux("send-keys", "-t", "=claude:", "-l", text);
      await tmux("send-keys", "-t", "=claude:", "Enter");
    },
    /** The model's answers wait until the function this returns is called. */
    holdAnswers: () => {
      const { promise, resolve } = Promise.withResolvers();
      held = promise;
      return resolve;
    },
    /** Whether the model answers from now on. */
    set answering(value) {
      answering = value;
    },
    /** Its node died: Claude gets no chance to save anything. */
    crash: () => stopClaude("SIGKILL"),
    tmux,
    restart: async () => {
      await stopClaude();
      await admClaude(["boot"]);
    },
    stop: async () => {
      await stopClaude();
      proxy.closeAllConnections();
      await new Promise((resolve) => proxy.close(resolve));
    },
  };
}
