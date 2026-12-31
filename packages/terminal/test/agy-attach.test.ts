// ADM-393 (piece 6): ADM's terminal opens an agy workspace against a real
// runner with fake-agy.mjs — renders history, sends messages, interrupts on
// Escape, refuses unsupported Pi commands with one plain line, shows harness
// and model in the footer, and tells the user to update an older runner.
import "../../runner/test/host-environment.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer, request as httpRequest } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import xterm from "@xterm/headless";
import {
  keepaliveMs,
  occurrences,
  startTerminal,
  visibleText,
} from "./attach-harness.ts";
import { TERMINAL_TEST_TIMEOUT_MS, TERMINAL_WAIT_MS } from "./wait-budget.ts";

const fakeAgy = fileURLToPath(
  new URL("../../runner/test/fake-agy.mjs", import.meta.url),
);
await chmod(fakeAgy, 0o755);

async function waitForFile(dir: string, check: () => Promise<unknown>) {
  const initial = await check();
  if (initial) return initial;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn: () => void) => {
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
      () => finish(() => reject(new Error("Timed out waiting for fake-agy"))),
      TERMINAL_WAIT_MS,
    ).unref();
    inspect();
  });
}

async function startAgyWorkspace(t: test.TestContext, id: string) {
  const directory = await mkdtemp(join(tmpdir(), "adm-agy-attach-"));
  const root = join(directory, "repo");
  const store = join(directory, "fake-agy-store");
  await mkdir(root, { recursive: true });
  await mkdir(store, { recursive: true });

  const configPath = join(directory, "workspace.json");
  await writeFile(
    configPath,
    JSON.stringify({
      id,
      name: id,
      role: "coding",
      environment: "local",
      localRoot: root,
      cwd: root,
      harness: "agy",
      model: { provider: "agy", id: "gemini-4-neon-high" },
    }),
  );

  const spawnRunner = async () => {
    const runner = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../../runner/src/main.ts", import.meta.url)),
        "--port",
        "0",
        "--state-dir",
        join(directory, "runner"),
        "--workspace-config",
        configPath,
        "--events-keepalive-ms",
        String(keepaliveMs),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: directory,
          ADM_AGY_BIN: fakeAgy,
          FAKE_AGY_STORE: store,
        },
      },
    );
    runner.stderr.on("data", (chunk) => (runnerErrors += chunk));
    const runnerExit = once(runner, "exit");
    const runnerLines = createInterface({ input: runner.stdout });
    const url = await new Promise<string>((resolve, reject) => {
      runner.once("error", reject);
      runner.once("exit", (code) =>
        reject(new Error(`Runner exited ${code}: ${runnerErrors}`)),
      );
      runnerLines.on("line", (line) => {
        try {
          const value = JSON.parse(line);
          if (value.ready) resolve(value.url);
        } catch {}
      });
    });
    const stop = async () => {
      if (runner.exitCode === null && runner.signalCode === null) {
        runner.kill("SIGTERM");
        await runnerExit;
      }
      runnerLines.close();
    };
    return { url, stop };
  };

  let runnerErrors = "";
  let currentRunner = await spawnRunner();
  const cleanups: (() => Promise<void> | void)[] = [];
  t.after(async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    }
    await currentRunner.stop();
    await rm(directory, { recursive: true, force: true, maxRetries: 10 });
    if (failures.length) throw failures[0];
  });

  let override:
    | ((path: string) => { status: number; body: unknown } | undefined)
    | undefined;
  const proxy = createServer((req, res) => {
    const url = new URL(req.url!, currentRunner.url);
    const overridden = override?.(url.pathname + url.search);
    if (overridden) {
      res.writeHead(overridden.status, { "content-type": "application/json" });
      res.end(JSON.stringify(overridden.body));
      return;
    }
    const upstream = httpRequest(
      url,
      { method: req.method, headers: req.headers },
      (incoming) => {
        res.writeHead(incoming.statusCode!, incoming.headers);
        res.flushHeaders();
        incoming.pipe(res);
      },
    );
    upstream.on("error", (error) => res.destroy(error));
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanups.push(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  });
  const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

  let terminals = 0;
  const attach = () => {
    const args = [
      process.execPath,
      "--import",
      "tsx",
      fileURLToPath(new URL("../src/main.ts", import.meta.url)),
      "--url",
      proxyUrl,
      "--workspace",
      id,
    ];
    const client = join(directory, `client-${++terminals}`);
    const { child, stop } = startTerminal(
      args,
      { columns: 120, rows: 200 },
      {
        ...process.env,
        HOME: client,
        XDG_CONFIG_HOME: join(client, "config"),
        XDG_STATE_HOME: join(client, "state"),
      },
    );
    cleanups.push(stop);
    let output = "";
    let exited: number | null | undefined;
    const exit = once(child, "exit").then(([code]) => code as number | null);
    child.once("exit", (code) => (exited = code));
    const emulator = new xterm.Terminal({
      cols: 120,
      rows: 200,
      allowProposedApi: true,
    });
    let emulated = Promise.resolve();
    child.stdout!.on("data", (data) => {
      output += data;
      emulated = new Promise((resolve) => emulator.write(data, resolve));
    });
    child.stderr!.on("data", (data) => (output += data));
    const screen = async () => {
      await emulated;
      const buffer = emulator.buffer.active;
      const lines: string[] = [];
      for (let row = 0; row < buffer.length; row++)
        lines.push(buffer.getLine(row)!.translateToString(true));
      return lines.join("\n");
    };
    const waitScreen = (
      description: string,
      ready: (text: string) => boolean,
    ) =>
      new Promise<string>((resolve, reject) => {
        let settled = false;
        const check = async () => {
          const text = await screen();
          if (settled) return;
          if (ready(text)) done(() => resolve(text));
          else if (exited !== undefined)
            done(() =>
              reject(
                new Error(
                  `Terminal exited (${exited}) before ${description}:\n${text}\n${visibleText(output)}\nrunner=${runnerErrors}`,
                ),
              ),
            );
        };
        const timer = setTimeout(
          () =>
            void screen().then((text) =>
              done(() =>
                reject(
                  new Error(
                    `Screen never showed ${description}:\n${text}\nrunner=${runnerErrors}`,
                  ),
                ),
              ),
            ),
          TERMINAL_WAIT_MS,
        ).unref();
        const done = (settle: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.stdout!.off("data", check);
          child.off("exit", check);
          settle();
        };
        child.stdout!.on("data", check);
        child.on("exit", check);
        void check();
      });
    const submit = async (prompt: string) => {
      child.stdin!.write(`\x1b[200~${prompt}\x1b[201~`);
      await waitScreen(`the typed prompt ${prompt}`, (text) =>
        text.includes(prompt.slice(-24)),
      );
      child.stdin!.write("\r");
    };
    const detach = async () => {
      child.stdin!.write("\x03");
      return exit;
    };
    return { child, screen, waitScreen, submit, detach, exit };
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

  const waitForLog = (predicate: (entry: Record<string, unknown>) => boolean) =>
    waitForFile(store, async () => (await readLog()).find(predicate));

  return {
    get runnerUrl() {
      return currentRunner.url;
    },
    restartRunner: async () => {
      await currentRunner.stop();
      currentRunner = await spawnRunner();
    },
    attach,
    waitForLog,
    setOverride: (
      fn:
        | ((path: string) => { status: number; body: unknown } | undefined)
        | undefined,
    ) => {
      override = fn;
    },
  };
}

test(
  "terminal renders agy conversation, sends typed messages, interrupts on Escape, and refuses /new with one plain line",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    const id = "agy-term";
    const fx = await startAgyWorkspace(t, id);

    // Seed one turn with a tool call before attaching.
    const seed = await fetch(`${fx.runnerUrl}/v1/workspaces/${id}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: "tool-call: ls -la",
        requestId: "seed-1",
        waitMs: 5000,
      }),
    });
    assert.equal(seed.status, 200);

    const terminal = fx.attach();
    const initial = await terminal.waitScreen(
      "the rendered agy conversation and footer",
      (text) =>
        text.includes("ran: ls -la") &&
        text.includes("run_command") &&
        text.includes("agy") &&
        text.includes("gemini-4-neon-high"),
    );
    assert.ok(
      !visibleText(initial).includes("/new new chat · /resume earlier chats"),
      `agy footer must not offer Pi chat commands:\n${initial}`,
    );

    // Send a typed message and see its reply settle.
    await terminal.submit("hello from terminal");
    await terminal.waitScreen(
      "reply to typed message",
      (text) =>
        text.includes("echo: hello from terminal") && !text.includes("Working"),
    );

    // Refuse /new, /resume, /model, /thinking, and /compact with one plain line and keep the terminal alive.
    await terminal.submit("/new");
    await terminal.waitScreen("plain /new refusal", (text) =>
      /agy does not support \/new/i.test(visibleText(text)),
    );
    await terminal.submit("/resume");
    await terminal.waitScreen("plain /resume refusal", (text) =>
      /does not support \/resume/i.test(visibleText(text)),
    );
    await terminal.submit("/model");
    await terminal.waitScreen("plain /model refusal", (text) =>
      /model is fixed at create/i.test(visibleText(text)),
    );
    await terminal.submit("/thinking");
    await terminal.waitScreen("plain /thinking refusal", (text) =>
      /does not support changing the thinking level/i.test(visibleText(text)),
    );
    await terminal.submit("/compact");
    await terminal.waitScreen("plain /compact refusal", (text) =>
      /does not support \/compact/i.test(visibleText(text)),
    );

    // Refuse !command with one plain line pointing to adm shell NAME without calling /bash.
    let sawBashRequest = false;
    fx.setOverride((path) => {
      if (path.includes("/bash")) sawBashRequest = true;
      return undefined;
    });
    await terminal.submit("!echo hi");
    await terminal.waitScreen(
      "plain !command refusal pointing to adm shell",
      (text) => new RegExp(`adm shell ${id}`).test(visibleText(text)),
    );
    assert.equal(sawBashRequest, false, "terminal must not call /bash for agy");
    fx.setOverride(undefined);

    // Start a held turn, see Working, and interrupt with Escape.
    await terminal.submit("hold");
    await fx.waitForLog((e) => e.event === "prompt_held" && e.text === "hold");
    await terminal.waitScreen("Working indicator during held turn", (text) =>
      text.includes("Working"),
    );
    terminal.child.stdin!.write("\x1b");
    await terminal.waitScreen(
      "Working cleared after Escape",
      (text) => !text.includes("Working"),
    );

    assert.equal(await terminal.detach(), 0);
  },
);

test(
  "terminal against an older runner that refuses agy /events tells the user to run adm update-workspace",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    const id = "agy-old-runner";
    const fx = await startAgyWorkspace(t, id);
    fx.setOverride((path) =>
      path.includes("/events")
        ? {
            status: 409,
            body: {
              error: {
                code: "AGY_AGENT",
                message:
                  "events is not supported for agy agents: they run agy over ACP, not Pi",
              },
            },
          }
        : undefined,
    );

    const terminal = fx.attach();
    const code = await terminal.exit;
    const screen = visibleText(await terminal.screen());
    assert.notEqual(code, 0, screen);
    assert.match(screen, new RegExp(`adm update-workspace ${id}`), screen);
  },
);

test(
  "terminal attached across failed/interrupted turns, runner restart, 409 session change, and agy crash/reload shows each message once and in order",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    const id = "agy-restart-view";
    const fx = await startAgyWorkspace(t, id);

    // Simulate a 409 WORKSPACE_SESSION_CHANGED once during initial attach; terminal must recover by itself.
    let staleOnce = true;
    fx.setOverride((path) => {
      if (staleOnce && path.includes("/events")) {
        staleOnce = false;
        return {
          status: 409,
          body: {
            error: {
              code: "WORKSPACE_SESSION_CHANGED",
              message:
                "The selected workspace session changed; reconnect to load it",
            },
          },
        };
      }
      return undefined;
    });

    const terminal = fx.attach();
    await terminal.waitScreen("agy footer after 409 recovery", (text) =>
      text.includes("gemini-4-neon-high"),
    );

    // Turn 1: completed.
    await terminal.submit("alpha-turn");
    await terminal.waitScreen(
      "alpha reply",
      (text) => text.includes("echo: alpha-turn") && !text.includes("Working"),
    );

    // Turn 2: interrupted.
    await terminal.submit("hold");
    await fx.waitForLog((e) => e.event === "prompt_held" && e.text === "hold");
    await terminal.waitScreen("Working during hold", (text) =>
      text.includes("Working"),
    );
    terminal.child.stdin!.write("\x1b");
    await terminal.waitScreen(
      "Working cleared after interrupt",
      (text) => !text.includes("Working"),
    );

    // Turn 3: failed (adds a live error entry that session/load omits).
    await terminal.submit("fail");
    await terminal.waitScreen(
      "failed turn error",
      (text) =>
        text.includes("model quota exceeded") && !text.includes("Working"),
    );

    // Turn 4: completed after failure.
    await terminal.submit("beta-turn");
    await terminal.waitScreen(
      "beta reply",
      (text) => text.includes("echo: beta-turn") && !text.includes("Working"),
    );

    // Restart the runner while the terminal stays attached; entry IDs shift down on replay.
    await fx.restartRunner();
    await terminal.waitScreen(
      "reconnected after runner restart",
      (text) =>
        text.includes("echo: beta-turn") &&
        !text.includes("Disconnected") &&
        !text.includes("reconnecting"),
    );

    // A new prompt after restart must not collide with old entry IDs or duplicate messages.
    await terminal.submit("gamma-after-restart");
    const afterRestart = await terminal.waitScreen(
      "gamma reply after runner restart",
      (text) =>
        text.includes("echo: gamma-after-restart") &&
        !text.includes("Working") &&
        text.includes("gamma-after-restart"),
    );
    const orderedAfterRestart = [
      "alpha-turn",
      "echo: alpha-turn",
      "beta-turn",
      "echo: beta-turn",
      "gamma-after-restart",
      "echo: gamma-after-restart",
    ];
    let lastIndex = -1;
    for (const phrase of orderedAfterRestart) {
      const index = afterRestart.indexOf(phrase, lastIndex + 1);
      assert.ok(
        index > lastIndex,
        `${phrase} missing or out of order:\n${afterRestart}`,
      );
      lastIndex = index;
    }
    for (const reply of [
      "echo: alpha-turn",
      "echo: beta-turn",
      "echo: gamma-after-restart",
    ]) {
      assert.equal(occurrences(afterRestart, reply), 1, afterRestart);
    }

    // Now crash agy and recover with a new message while attached: stream ends and terminal reconnects cleanly.
    await terminal.submit("crash");
    await terminal.waitScreen(
      "agy crash error",
      (text) =>
        text.includes("agy exited with code 42") && !text.includes("Working"),
    );
    await terminal.submit("delta-after-crash");
    const afterCrash = await terminal.waitScreen(
      "delta reply after agy crash",
      (text) =>
        text.includes("echo: delta-after-crash") &&
        !text.includes("Working") &&
        !text.includes("Disconnected"),
    );
    const orderedAfterCrash = [
      "echo: alpha-turn",
      "echo: beta-turn",
      "echo: gamma-after-restart",
      "echo: delta-after-crash",
    ];
    lastIndex = -1;
    for (const phrase of orderedAfterCrash) {
      assert.equal(occurrences(afterCrash, phrase), 1, afterCrash);
      const index = afterCrash.indexOf(phrase);
      assert.ok(index > lastIndex, `${phrase} out of order:\n${afterCrash}`);
      lastIndex = index;
    }
    // Check the user prompt before the reply is also shown (no entry-ID collision dropped it).
    assert.ok(
      afterCrash.indexOf("delta-after-crash") <
        afterCrash.indexOf("echo: delta-after-crash"),
      afterCrash,
    );

    assert.equal(await terminal.detach(), 0);
  },
);
