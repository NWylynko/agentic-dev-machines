// ADM empties the chat of a bot that has been idle for `bot-idle-clear`
// (ADM-201), as the runner renews its lease (every 10 s, so each step here
// waits for a real renewal). When it can't tell that nothing would be lost, it
// leaves the chat alone and looks again later.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { noClaude, startClaudeBot, until, within } from "./claude-bot.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import {
  fauxTurn,
  nextEvent,
  startBotLifecycle,
  startPodRunner,
} from "./http-fixture.mjs";

const run = promisify(execFile);

/** A /proc with nothing running in it: the host's own would count as work. */
async function quietPod() {
  const directory = await mkdtemp(join(tmpdir(), "adm-idle-clear-"));
  const proc = join(directory, "proc");
  const empty = async () => {
    await mkdir(proc, { recursive: true });
    await writeFile(join(proc, "uptime"), "5000.00 1.00\n");
  };
  await empty();
  return {
    proc,
    empty,
    env: {
      ADM_PROC_DIR: proc,
      ADM_SHELL_SESSION_DIR: join(directory, "shells"),
    },
  };
}

/** Past the look that comes with the next lease renewal. */
async function nextLook({ renewal }) {
  // The one under way may have started before this step's change.
  const enough = renewal.count + 2;
  await until(() => renewal.count >= enough, "two lease renewals", 25_000);
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

// Side by side: both mostly wait for renewals.
describe("idle clear", { concurrency: true }, () => {
  test(
    "an idle Claude bot's chat is emptied, but never with unsent text, a terminal attached or a doubt",
    { skip: noClaude, timeout: 150_000 },
    async (t) => {
      const id = "1d1e0000000000000000000000000001";
      const pod = await quietPod();
      const bot = await startClaudeBot(t, id, pod.env);
      const tmux = (...args) => run("tmux", args, { env: bot.env });
      await bot.request(`/v1/workspaces/${id}/input`, "POST", {
        message: "shall I merge it?",
      });
      await within(
        bot.api.waitFor((entry) => entry.text?.includes("shall I merge it?")),
        "Claude reads the prompt",
      );
      await bot.idle();
      await until(
        async () => (await bot.status()).promptCache.state === "warm",
        "the reply is in the transcript",
      );
      const { sessionId } = await bot.status();
      const kept = async (what) => {
        await nextLook(bot.lifecycle);
        assert.equal((await bot.status()).sessionId, sessionId, what);
      };

      // Can't tell what runs in the Pod.
      await rm(pod.proc, { recursive: true });
      bot.lifecycle.renewal.answer = { idleClearAfterSeconds: 1 };
      await kept("not being able to tell");
      // Unsent text.
      await tmux("send-keys", "-t", "=claude:", "-l", "half a thought");
      await pod.empty();
      await kept("unsent text");
      assert.match(bot.logs(), /"event":"idle_clear_put_off"/);
      const { stdout } = await tmux("capture-pane", "-p", "-t", "=claude:");
      assert.match(stdout, /❯\shalf a thought/);
      // Someone at the terminal, which is a tmux server of its own here.
      const person = (...args) => tmux("-L", "person", ...args);
      await person(
        ...["new-session", "-d", "-x", "120", "-y", "40"],
        "env -u TMUX tmux attach -t '=claude'",
      );
      t.after(() => person("kill-server").catch(() => {}));
      await until(
        async () =>
          (
            await tmux(
              "display-message",
              "-p",
              "-t",
              "=claude:",
              "#{session_attached}",
            )
          ).stdout.trim() === "1",
        "the terminal is attached",
      );
      await tmux("send-keys", "-t", "=claude:", "C-u");
      await kept("a terminal attached");

      await person("kill-server");
      await until(
        async () => (await bot.runtimeStatus()).clears,
        "the idle chat is emptied",
        30_000,
      );
      assert.equal((await bot.runtimeStatus()).clears[0].by, "idle");
      assert.notEqual((await bot.status()).sessionId, sessionId);
      // "Yes" must still mean something in the new chat.
      await bot.request(`/v1/workspaces/${id}/input`, "POST", {
        message: "yes, do it",
      });
      const answered = await within(
        bot.api.waitFor((entry) => entry.text?.endsWith("yes, do it")),
        "Claude reads the answer",
      );
      assert.match(
        JSON.stringify(answered.body.messages),
        /ECHO: shall I merge it\?/,
        "its own last reply",
      );
    },
  );

  test(
    "an idle Pi bot's chat is emptied although a loop and a wakeup wait, and its last message goes along",
    { timeout: 90_000 },
    async (t) => {
      const directory = await mkdtemp(join(tmpdir(), "adm-runner-idle-clear-"));
      const pod = await quietPod();
      const lifecycle = await startBotLifecycle(
        join(directory, "management"),
        [],
        {},
        t,
      );
      const id = "idle-pi";
      const bot = await startPodRunner(directory, lifecycle, {
        id,
        name: id,
        role: "bot",
        host: "127.0.0.1",
        port: await unusedFixedPort(),
        podUid: "11111111-1111-4111-8111-111111111112",
        env: pod.env,
      });
      t.after(() => bot.runner.stop());
      const path = `/v1/workspaces/${id}`;
      const request = async (route, body) => {
        const answer = await bot.runner.request(
          path + route,
          body ? "POST" : "GET",
          body,
          undefined,
          bot.token,
        );
        assert.ok(answer.status < 300, JSON.stringify(answer.body));
        return answer.body;
      };
      await request("/input", {
        message: fauxTurn("private", [
          { tool: "sendMessage", args: { text: "Shall I merge it?" } },
        ]),
      });
      await nextEvent(
        bot.runner,
        id,
        (event) => event.kind === "assistant" && event.data.text === "private",
        0,
        true,
        10_000,
        bot.token,
      );
      await request("/loops", { prompt: "hourly", intervalMs: 3_600_000 });
      await request("/wakeup", {
        delaySeconds: 1800,
        reason: "later",
        prompt: "look again",
      });
      const old = (await request("")).conversationId;
      lifecycle.renewal.answer = { idleClearAfterSeconds: null };
      await nextLook(lifecycle);
      assert.equal((await request("")).conversationId, old, "off");
      lifecycle.renewal.answer = { idleClearAfterSeconds: 1 };
      const now = await until(
        async () => {
          const status = await request("");
          return status.conversationId !== old && status;
        },
        "the idle chat is emptied",
        30_000,
      );
      assert.equal(now.loops[0].status, "active");
      assert.equal(now.wakeup.status, "pending");
      await request("/input", { message: "yes" });
      const first = await nextEvent(
        bot.runner,
        id,
        (event) => event.kind === "user",
        0,
        true,
        10_000,
        bot.token,
      );
      assert.match(first.data.text, /Shall I merge it\?/);
      assert.match(first.data.text, /look again/);
      assert.doesNotMatch(first.data.text, /private/);
    },
  );
});
