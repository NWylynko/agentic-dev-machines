// TASK-313: the installation AGENTS.md (`adm agents-file`) reaches a Claude
// Code coding agent as it reaches a Pi one. Pi puts the block first in its
// system prompt on every request; Claude gets the same block, byte for byte,
// as its user-level CLAUDE.md written at start, and an edit on its next turn
// from its UserPromptSubmit hook (image/adm-claude-agents-file). Real runner (Pi, faux model),
// real adm-claude and claude in private tmux servers against the fake
// Anthropic API, and the real agents-file authority behind a fake lifecycle.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import {
  claudeSessionRecords,
  claudeUnderTest,
} from "../../../image/claude-under-test.mjs";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { sharedAgentsFileBlock } from "../src/resources.ts";
import { withoutHostAdmEnvironment } from "./host-environment.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });

const within = (promise, ms, what) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out: ${what}`)), ms).unref(),
    ),
  ]);
const until = async (check, what, ms = 30000) =>
  within(
    (async () => {
      for (;;) {
        const value = await check();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })(),
    ms,
    what,
  );

/** Every text Claude sent the model in one request: system and messages. */
function requestText(raw) {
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

test(
  "a Claude Code coding agent gets the installation AGENTS.md as a Pi coding agent does",
  { skip, timeout: 240000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-agents-file-"));
    const authority = await createProviderAuthAuthority({
      authPath: join(directory, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const lifecycle = await startPodLifecycle({ authorityUrl });
    // Claude's login and connector catalog, and everything else (the agents
    // file, with the identity check) from the Pod lifecycle fixture.
    const front = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const send = (status, value) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (request.url === "/v1/runtime/claude/credentials")
        return send(200, {
          accessToken: "sk-ant-oat01-fixture",
          expiresAt: Date.now() + 8 * 3600_000,
          scopes: [
            "user:inference",
            "user:profile",
            "user:sessions:claude_code",
          ],
          subscriptionType: "max",
          oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
        });
      if (request.url === "/v1/runtime/connectors/catalog")
        return send(200, []);
      const upstream = await fetch(lifecycle.url + request.url, {
        method: request.method,
        headers: { authorization: request.headers.authorization ?? "" },
        ...(raw ? { body: raw } : {}),
      });
      response
        .writeHead(upstream.status, { "content-type": "application/json" })
        .end(await upstream.text());
    });
    await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve));
    const api = startTuiFake();
    await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));

    const claudes = [];
    let pi;
    t.after(async () => {
      await pi?.stop();
      for (const claude of claudes) await claude.stop();
      for (const server of [front, api.server]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await lifecycle.close();
      await authority.close();
      await rm(directory, { recursive: true, maxRetries: 10 });
    });

    let revision = 0;
    const save = async (content) => {
      const response = await fetch(`${authorityUrl}/v1/agents-file`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, baseRevision: revision }),
      });
      assert.equal(response.status, 200, await response.clone().text());
      revision = (await response.json()).revision;
      return sharedAgentsFileBlock({ revision, content });
    };

    // A Pi coding agent: its system prompt on the next turn.
    pi = await startPodRunner(directory, lifecycle, {
      id: "pi-coding",
      name: "pi coding",
      role: "coding",
    });
    let piCursor = 0;
    const piSystem = async (requestId) => {
      const accepted = await pi.request("/input", "POST", {
        message: "/faux-inspect-system-prompt",
        requestId,
      });
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      const event = await pi.event(
        (item) =>
          item.kind === "assistant" &&
          item.seq > piCursor &&
          String(item.data.text).startsWith("["),
        piCursor,
      );
      piCursor = event.seq;
      return JSON.parse(event.data.text)
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n");
    };

    /** A Claude Code workspace (coding unless `role`): adm-claude in its own tmux. */
    const startClaude = async (name, { role = "coding", task } = {}) => {
      const root = join(directory, name);
      const checkout = join(root, "checkout");
      const state = join(root, "claude");
      await mkdir(checkout, { recursive: true });
      await mkdir(join(root, "tmux"));
      const id = `${name}-id`;
      const token = `identity-${name}`;
      lifecycle.identities.set(token, { id, role });
      await writeFile(join(root, "token"), `${token}\n`);
      await writeFile(
        join(root, "workspace.json"),
        JSON.stringify({
          id,
          name,
          role,
          cwd: checkout,
          repositories: false,
          harness: "claude",
          model: { provider: "claude", id: "sonnet" },
        }),
      );
      // Each Claude's requests, whole, through its own recording proxy.
      const bodies = [];
      const proxy = createServer(async (request, response) => {
        let raw = "";
        for await (const chunk of request) raw += chunk;
        if (
          request.url.startsWith("/v1/messages") &&
          !request.url.includes("count_tokens")
        )
          bodies.push(raw);
        const upstream = httpRequest(
          {
            host: "127.0.0.1",
            port: api.server.address().port,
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
      const env = {
        ...withoutHostAdmEnvironment(),
        PATH: `${imageDir}:${process.env.PATH}`,
        HOME: root,
        TMUX_TMPDIR: join(root, "tmux"),
        ADM_LIFECYCLE_URL: `http://127.0.0.1:${front.address().port}`,
        ADM_LIFECYCLE_TOKEN_FILE: join(root, "token"),
        ADM_CLAUDE_STATE: state,
        ADM_WORKSPACE_CONFIG: join(root, "workspace.json"),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${proxy.address().port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      const tmux = (...args) =>
        run("tmux", args, { env }).then(({ stdout }) => stdout);
      const admClaude = async (args, input = "") => {
        const child = spawn(join(imageDir, "adm-claude"), args, {
          cwd: "/",
          env,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdin.end(input);
        let output = "";
        child.stdout.on("data", (chunk) => (output += chunk));
        child.stderr.on("data", (chunk) => (output += chunk));
        const [code] = await once(child, "close");
        assert.equal(code, 0, `adm-claude ${args.join(" ")}: ${output}`);
      };
      const idle = () =>
        until(
          async () =>
            (
              await claudeSessionRecords(join(state, "config", "sessions"))
            ).some((record) => record.status === "idle"),
          `${name} idle`,
        ).catch(async (error) => {
          console.log(
            "DIAG screen",
            await tmux("capture-pane", "-p", "-t", "=claude:").catch(
              (e) => e.message,
            ),
          );
          console.log(
            "DIAG records",
            JSON.stringify(
              await claudeSessionRecords(join(state, "config", "sessions")),
            ),
          );
          throw error;
        });
      // The newest turn request that carries `text`; Claude's title request
      // quotes a prompt in <session> tags and is not a turn.
      const requestWith = (text, what) =>
        until(
          () =>
            bodies.findLast(
              (raw) => raw.includes(text) && !raw.includes("<session>"),
            ),
          what,
        ).then(requestText);
      const stopClaude = async () => {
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
        if (pid && pid !== "0")
          await run("tail", ["--pid", pid, "-f", "/dev/null"]);
      };
      const claude = {
        state,
        bodies,
        admClaude,
        requestWith,
        idle,
        restart: async () => {
          await stopClaude();
          await admClaude(["boot"]);
        },
        // Typed as a person (or the runner's paste) would.
        prompt: async (text) => {
          await tmux("send-keys", "-t", "=claude:", "-l", text);
          await tmux("send-keys", "-t", "=claude:", "Enter");
        },
        stop: async () => {
          await stopClaude();
          proxy.closeAllConnections();
          await new Promise((resolve) => proxy.close(resolve));
        },
      };
      claudes.push(claude);
      if (task !== undefined) await admClaude(["start", "--task"], task);
      return claude;
    };

    // No shared document: neither harness gets anything extra.
    assert.doesNotMatch(
      await piSystem("pi-empty"),
      /Shared installation AGENTS\.md/,
    );
    // (The fake API answers a prompt with ASK, HOLD or TOOL: in it specially.)
    const early = await startClaude("early", { task: "EARLY JOB" });
    const earlyFirst = await early.requestWith(
      "EARLY JOB",
      "early's first prompt",
    );
    assert.doesNotMatch(
      earlyFirst,
      /Shared installation AGENTS\.md|config\/CLAUDE\.md/,
    );
    assert.equal(existsSync(join(early.state, "config", "CLAUDE.md")), false);
    await early.idle();

    // Saved: the same block, byte for byte, in Pi's next request and in a
    // Claude that starts now.
    const first = await save(
      "SHARED-ONE: follow the installation rules.\n\nSecond paragraph.\n",
    );
    assert.ok((await piSystem("pi-one")).includes(first), "Pi has the block");
    const coder = await startClaude("coder", { task: "CODER JOB" });
    assert.ok(
      (await coder.requestWith("CODER JOB", "coder's first prompt")).includes(
        first,
      ),
      "Claude has the same block",
    );
    await coder.idle();

    // Edited: Pi's next turn has it, and so does the running Claude's next
    // turn, the same block from its UserPromptSubmit hook.
    const second = await save("SHARED-TWO: the rules changed.\n");
    assert.ok((await piSystem("pi-two")).includes(second));
    assert.doesNotMatch(await piSystem("pi-two-again"), /SHARED-ONE/);
    await coder.prompt("CODER SECOND TURN");
    assert.ok(
      (
        await coder.requestWith("CODER SECOND TURN", "coder's second turn")
      ).includes(second),
      "the running Claude has the edit on its next turn",
    );
    await coder.idle();
    // Unchanged: nothing is added again.
    await coder.prompt("CODER THIRD TURN");
    const third = await coder.requestWith(
      "CODER THIRD TURN",
      "coder's third turn",
    );
    assert.equal(
      third.split(second).length - 1,
      1,
      "the edit is in the conversation once",
    );
    await coder.idle();

    // A Claude that started with no shared file gets it on its next turn too.
    await early.prompt("EARLY SECOND TURN");
    assert.ok(
      (
        await early.requestWith("EARLY SECOND TURN", "early's second turn")
      ).includes(second),
    );
    await early.idle();
    // And its next start writes it as CLAUDE.md.
    await early.restart();
    assert.equal(
      await readFile(join(early.state, "config", "CLAUDE.md"), "utf8"),
      second,
    );

    // Emptied: Pi stops sending it; the running Claude is told the shared
    // instructions no longer apply, and its next start has no CLAUDE.md.
    await save("");
    assert.doesNotMatch(
      await piSystem("pi-emptied"),
      /Shared installation AGENTS\.md/,
    );
    await coder.prompt("CODER FOURTH TURN");
    assert.match(
      await coder.requestWith("CODER FOURTH TURN", "coder's fourth turn"),
      /# Shared installation AGENTS\.md \(revision 3\)\n\nThe shared installation AGENTS\.md is now empty/,
    );
    await coder.idle();
    await coder.restart();
    assert.equal(existsSync(join(coder.state, "config", "CLAUDE.md")), false);

    // A Claude bot never gets it, as a Pi bot never does.
    await save("SHARED-THREE\n");
    const bot = await startClaude("bot", { role: "bot" });
    await bot.admClaude(["start"]);
    assert.equal(existsSync(join(bot.state, "config", "CLAUDE.md")), false);
    assert.equal(
      lifecycle.agentsFileRequests.some((entry) => entry.sourceId === "bot-id"),
      false,
      "a bot's Claude never asks for it",
    );
    assert.match(
      await readFile(join(coder.state, "agents-file.log"), "utf8"),
      /agents_file_delivered/,
    );
  },
);
