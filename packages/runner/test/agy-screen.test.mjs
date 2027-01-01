// agy's own screen (ADM-406): the real runner over HTTP, the real
// image/adm-agy-screen and a real tmux server of the test's own, with fake-agy.mjs
// as agy. What is typed goes through a PTY, as from `adm NAME`.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { askIdle, followDrain } from "./drain-stream.mjs";
import { startRunner } from "./http-fixture.mjs";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const run = promisify(execFile);
const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);
const helper = fileURLToPath(
  new URL("../../../image/adm-agy-screen", import.meta.url),
);
const id = "a4060000000000000000000000000001";
const base = `/v1/workspaces/${id}`;
// What a PTY does for `adm NAME`; the end of its stdin is a dropped terminal.
const ptyClient = `
import os, pty, sys
sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`;

async function eventually(what, check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function screenWorkspace(t, screenTimes = {}) {
  const root = await mkdtemp(join(tmpdir(), "adm-scr-"));
  const localRoot = join(root, "workspace");
  const cwd = join(localRoot, "repo");
  const home = join(root, "home");
  const store = join(root, "store");
  const tmux = join(root, "tmux");
  const state = join(localRoot, ".adm", "agy");
  for (const directory of [cwd, home, store, tmux])
    await mkdir(directory, { recursive: true });
  const workspaceConfigFile = join(root, "workspace.json");
  await writeFile(
    workspaceConfigFile,
    JSON.stringify({
      id,
      name: "coder",
      role: "coding",
      environment: "pod",
      localRoot,
      cwd,
      harness: "agy",
      model: { provider: "agy", id: "gemini-4-neon-high" },
    }),
  );
  const env = {
    HOME: home,
    TMUX_TMPDIR: tmux,
    ADM_AGY_BIN: fakeAgy,
    ADM_AGY_STATE: state,
    ADM_AGY_SCREEN: helper,
    FAKE_AGY_STORE: store,
    ADM_AGY_SCREEN_LEFT_IDLE_MS: "300",
    ...screenTimes,
  };
  const clients = [];
  const runners = [];
  const { TMUX: _, ...hostEnv } = withoutHostAdmEnvironment();
  const clientEnv = { ...hostEnv, TMUX_TMPDIR: tmux, ADM_AGY_STATE: state };
  const tmuxRun = (...args) => run("tmux", args, { env: clientEnv });
  const log = async () =>
    (await readFile(join(store, "log.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .slice(0, -1)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  t.after(async () => {
    for (const client of clients) client.child.kill("SIGKILL");
    for (const runner of runners) await runner.stop();
    await tmuxRun("kill-session", "-t", "=agy").catch(() => {});
    const processes = (await log()).filter((entry) => entry.event === "spawn");
    for (const { pid } of processes)
      assert.ok(!alive(pid), `agy ${pid} outlived its runner`);
    // The one rule (ADM-406), in every test here.
    for (const entry of processes)
      assert.deepEqual(entry.concurrentAlive, [], "two agy at the same time");
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });

  const fx = {
    home,
    state,
    store,
    log,
    tmuxRun,
    async start() {
      const runner = await startRunner(join(root, "runner"), env, {
        useFaux: false,
        workspaceConfigFile,
      });
      runners.push(runner);
      fx.runner = runner;
      return runner;
    },
    get: async (path = "") => (await fx.runner.request(base + path)).body,
    post: (path, body = {}) => fx.runner.request(base + path, "POST", body),
    prompt: (message) => fx.post("/input", { message, waitMs: 20_000 }),
    async open() {
      const answer = await fx.post("/screen");
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    },
    /** `adm NAME` once the runner has the screen open. */
    attach(token = `client-${clients.length}`) {
      const child = spawn(
        "python3",
        ["-c", ptyClient, helper, "attach", token],
        { env: clientEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      const client = { child, token, shown: "", closed: once(child, "close") };
      child.stdin.on("error", () => {});
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => (client.shown += chunk));
      // Until agy has it: keys that come together are a paste to tmux, also
      // the ones that detach.
      client.type = async (line) => {
        const typed = async () =>
          (await log()).filter(({ event }) => event === "typed").length;
        const before = await typed();
        child.stdin.write(`${line}\r`);
        await eventually(
          `${line} is typed`,
          async () => (await typed()) > before,
        );
      };
      client.detach = async () => {
        child.stdin.write("\u0002d");
        await client.closed;
      };
      client.ready = eventually("the screen shows", () =>
        client.shown.includes("fake agy screen"),
      );
      clients.push(client);
      return client;
    },
    beat: (token) => run(helper, ["beat", token], { env: clientEnv }),
    status: (wanted) =>
      eventually(`status ${wanted}`, async () => {
        const status = await fx.get();
        return status.status === wanted && status;
      }),
    screenEnded: () =>
      eventually("the screen ends", async () => {
        const status = await fx.get();
        return (
          status.screen === undefined && status.status !== "starting" && status
        );
      }),
    screens: async () =>
      (await log()).filter((entry) => entry.event === "screen"),
    said: async () =>
      (await fx.get("/history")).events.map(({ kind, text }) => [kind, text]),
  };
  await fx.start();
  return fx;
}

test(
  "the screen has ACP's conversation, and prompts and history go on from what was said there",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    // A person's own agy files, with a server of ADM's name among them.
    const config = join(fx.home, ".gemini", "config", "mcp_config.json");
    const own = {
      theme: "mine",
      mcpServers: { mine: { url: "https://mine.example/mcp", headers: {} } },
    };
    const settings = join(
      fx.home,
      ".gemini",
      "antigravity-cli",
      "settings.json",
    );
    const ownSettings = '{ "trustedWorkspaces": ["/mine"], "telemetry": "x" }';
    await mkdir(join(config, ".."), { recursive: true });
    await mkdir(join(settings, ".."), { recursive: true });
    await writeFile(config, JSON.stringify(own), { mode: 0o640 });
    await chmod(config, 0o640);
    await writeFile(settings, ownSettings);

    assert.equal((await fx.prompt("one")).body.turn.reply, "echo: one");
    const { sessionId } = await fx.get();

    // Two people at the same moment share one screen.
    const opened = await Promise.all([fx.open(), fx.open()]);
    assert.deepEqual(opened.map(({ opened }) => opened).sort(), [false, true]);
    const first = fx.attach();
    const second = fx.attach();
    await Promise.all([first.ready, second.ready]);
    const [screen, ...more] = await fx.screens();
    assert.deepEqual(more, []);
    const option = (name) => screen.args[screen.args.indexOf(name) + 1];
    assert.equal(option("--conversation"), sessionId);
    assert.equal(option("--model"), "gemini-4-neon-high");
    assert.equal(option("--add-dir"), join(fx.state, "instructions"));
    assert.ok(screen.args.includes("--no-server"), "no server outlives it");
    assert.ok(screen.args.includes("--dangerously-skip-permissions"));
    assert.ok(screen.trustedWorkspaces.includes(screen.cwd));
    assert.ok(screen.trustedWorkspaces.includes("/mine"));
    assert.equal(screen.onboarding.onboardingComplete, true);
    assert.equal(screen.onboarding.consumerOnboardingComplete, true);
    assert.deepEqual(screen.mcp, {
      theme: "mine",
      mcpServers: {
        browser: {
          command: "/usr/local/bin/adm-browser-mcp",
          args: [join(fx.state, "browser")],
        },
        ...own.mcpServers,
      },
    });

    // In use: it says so, and nothing is sent.
    const status = await fx.status("idle");
    assert.equal(status.screen, "attached");
    const refused = await fx.prompt("not now");
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "AGY_SCREEN_OPEN");
    assert.match(refused.body.error.message, /adm coder.*adm abort coder/);
    const lines = (await askIdle(fx.runner.url + base, 0)).notIdle;
    assert.match(lines, /someone attached to agy/);
    assert.match((await fx.get("/history")).note, /screen is open/);

    await first.type("two");
    await eventually("the screen answers", async () =>
      (await fx.log()).some(
        (entry) =>
          entry.event === "screen_state" && entry.agent_state === "working",
      ),
    );
    await first.detach();
    assert.equal((await fx.get()).screen, "attached", "the other one stays");
    await second.detach();

    // History and a prompt don't wait for the screen to time out.
    assert.deepEqual(await fx.said(), [
      ["user", "one"],
      ["assistant", "echo: one"],
      ["user", "two"],
      ["assistant", "screen: two"],
    ]);
    assert.equal((await fx.get("/history")).note, undefined);
    assert.equal((await fx.prompt("three")).body.turn.reply, "echo: three");
    assert.equal((await fx.get()).sessionId, sessionId);

    // The person's files are theirs again, and as private as they were.
    assert.deepEqual(JSON.parse(await readFile(config, "utf8")), own);
    assert.equal((await stat(config)).mode & 0o777, 0o640);
    assert.equal(await readFile(settings, "utf8"), ownSettings);
    const kept = join(fx.state, "screen");
    assert.equal((await stat(kept)).mode & 0o077, 0);
    for (const name of await readdir(kept))
      assert.equal((await stat(join(kept, name))).mode & 0o077, 0, name);
  },
);

test(
  "a screen starts the first conversation, and a new one on the screen carries over",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    // Opened and left without a word: nothing to load.
    await fx.open();
    let client = fx.attach();
    await client.ready;
    await client.type("/quit");
    await client.closed;
    await fx.screenEnded();
    assert.equal((await fx.get()).sessionId, undefined);

    await fx.open();
    client = fx.attach();
    await client.ready;
    await client.type("hello");
    await client.detach();
    await fx.screenEnded();
    const { sessionId } = await fx.get();
    assert.ok(sessionId);
    assert.deepEqual(await fx.said(), [
      ["user", "hello"],
      ["assistant", "screen: hello"],
    ]);

    await fx.open();
    client = fx.attach();
    await client.ready;
    await client.type("/new");
    await client.type("fresh start");
    await client.detach();
    await fx.screenEnded();
    assert.notEqual((await fx.get()).sessionId, sessionId);
    assert.equal((await fx.prompt("more")).body.turn.reply, "echo: more");
    assert.deepEqual((await fx.said()).slice(0, 2), [
      ["user", "fresh start"],
      ["assistant", "screen: fresh start"],
    ]);
  },
);

test(
  "a turn holds the screen back, and a turn on the screen finishes after everybody left",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    await fx.post("/input", { message: "hold" });
    const busy = await fx.post("/screen");
    assert.equal(busy.status, 409);
    assert.equal(busy.body.error.code, "AGENT_BUSY");
    assert.match(busy.body.error.message, /adm abort coder/);
    assert.equal((await fx.get()).status, "running", "the turn goes on");
    await fx.post("/abort");

    await fx.open();
    const client = fx.attach();
    await client.ready;
    await client.type("hold");
    await fx.status("running");
    await client.detach();
    // A running tool, which agy reports with the same state as a question.
    await eventually("the tool runs", async () =>
      (await fx.log()).some((entry) => entry.agent_state === "tool_use"),
    );
    const left = await fx.get();
    assert.deepEqual([left.status, left.screen], ["running", "detached"]);
    assert.equal((await fx.prompt("now?")).status, 409);
    assert.match(
      (await askIdle(fx.runner.url + base, 0)).notIdle,
      /the current turn/,
    );
    const [{ pid }] = await fx.screens();
    process.kill(pid, "SIGUSR1");
    await fx.screenEnded();
    assert.equal((await fx.prompt("now?")).body.turn.reply, "echo: now?");
  },
);

test(
  "a screen waits for the terminal that asked for it, but not for ever",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t, {
      ADM_AGY_SCREEN_LEFT_IDLE_MS: "1",
      ADM_AGY_SCREEN_FIRST_ATTACH_MS: "4000",
    });
    await fx.open();
    await fx.status("idle");
    // Idle with nobody attached for longer than a screen that was left stays.
    const asked = Date.now();
    await eventually("three looks", () => Date.now() - asked > 2_500);
    assert.equal((await fx.get()).screen, "detached");
    assert.equal((await fx.prompt("between")).status, 409);
    await fx.screenEnded();
    assert.equal((await fx.prompt("after")).body.turn.reply, "echo: after");
  },
);

test(
  "a client that its connection left behind doesn't count, and is ended",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    await fx.open();
    const dropped = fx.attach("dropped");
    const here = fx.attach("here");
    await Promise.all([dropped.ready, here.ready]);
    const file = (token) => join(fx.state, "screen", "clients", token);
    const old = new Date(Date.now() - 10 * 60_000);
    // Both missed their beats, and one of them is back.
    await utimes(file("here"), old, old);
    await fx.beat("here");
    await utimes(file("dropped"), old, old);
    await dropped.closed;
    assert.equal((await fx.get()).screen, "attached");
    await utimes(file("here"), old, old);
    await here.closed;
    await fx.screenEnded();
    assert.equal((await fx.prompt("hi")).body.turn.reply, "echo: hi");
  },
);

test(
  "a question, a state that can't be read and a turn without end hold up nobody for ever",
  { timeout: 90_000 },
  async (t) => {
    const fx = await screenWorkspace(t, {
      ADM_AGY_SCREEN_LEFT_UNKNOWN_MS: "1500",
      ADM_AGY_SCREEN_LEFT_BUSY_MS: "3000",
    });
    const leaveWith = async (line, settled) => {
      await fx.open();
      const client = fx.attach();
      await client.ready;
      await client.type(line);
      await settled();
      await client.detach();
    };
    // A question: a prompt answers it, as it does over ACP.
    await leaveWith("ask", () => fx.status("waiting"));
    assert.equal((await fx.prompt("A")).body.turn.reply, "echo: A");

    for (const line of ["garble", "forget"]) {
      await leaveWith(line, () =>
        eventually(line, async () =>
          (await fx.log()).some(({ event }) => event === line),
        ),
      );
      if (line === "garble")
        assert.match((await fx.get()).error, /adm abort coder/);
      assert.equal((await fx.prompt("too early")).status, 409);
      await fx.screenEnded();
      assert.equal((await fx.prompt(line)).body.turn.reply, `echo: ${line}`);
    }

    await leaveWith("hold", () => fx.status("running"));
    await fx.screenEnded();
    assert.equal((await fx.prompt("C")).body.turn.reply, "echo: C");
  },
);

test(
  "abort, a stop by force and a shutdown end the screen, whoever has it open",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    for (const end of [
      () => fx.post("/abort"),
      async () => {
        const drain = followDrain(t, fx.runner.url + base, true);
        await drain.drained();
        drain.cancel();
      },
    ]) {
      await fx.open();
      const client = fx.attach();
      await client.ready;
      await client.type("hold");
      await fx.status("running");
      await end();
      await client.closed;
      await fx.screenEnded();
      assert.equal((await fx.prompt("go")).body.turn.reply, "echo: go");
    }
    await fx.open();
    const client = fx.attach();
    await client.ready;
    await client.type("last words");
    await eventually("it is saved", async () =>
      (await fx.log()).some(
        (entry) =>
          entry.event === "screen_state" && entry.agent_state === "idle",
      ),
    );
    await fx.runner.stop();
    await client.closed;
  },
);

test(
  "a new runner ends the screen that a dead one left, before it starts agy",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    await fx.open();
    const client = fx.attach();
    await client.ready;
    await client.type("remember me");
    await eventually("the turn is over", async () => {
      const { status, sessionId: _ } = await fx.get();
      return (
        status === "idle" &&
        (await fx.log()).some((entry) => entry.agent_state === "working")
      );
    });
    await fx.runner.stop("SIGKILL");
    const [{ pid }] = await fx.screens();
    assert.ok(alive(pid), "tmux keeps it");
    await fx.start();
    await client.closed;
    assert.ok(!alive(pid));
    await fx.screenEnded();
    assert.deepEqual(await fx.said(), [
      ["user", "remember me"],
      ["assistant", "screen: remember me"],
    ]);
    const config = join(fx.home, ".gemini", "config", "mcp_config.json");
    assert.deepEqual(JSON.parse(await readFile(config, "utf8")), {
      mcpServers: {},
    });
    await fx.open();
    await fx.attach().ready;
    assert.equal((await fx.screens()).length, 2);
  },
);

test(
  "a screen that fails says why, and a settings file ADM can't read is left alone",
  { timeout: 60_000 },
  async (t) => {
    const fx = await screenWorkspace(t);
    await fx.open();
    const client = fx.attach();
    await client.ready;
    await client.type("/crash");
    await client.closed;
    const ended = await fx.screenEnded();
    assert.match(ended.screenError, /status 3:\n(.*\n)*.*fake screen crashed/);
    assert.equal((await fx.prompt("hi")).body.turn.reply, "echo: hi");
    assert.equal((await fx.get()).screenError, undefined);

    const config = join(fx.home, ".gemini", "config", "mcp_config.json");
    await writeFile(config, "{ not json");
    const refused = await fx.post("/screen");
    assert.equal(refused.status, 409);
    assert.match(refused.body.error.message, /mcp_config\.json is not a JSON/);
    assert.equal(await readFile(config, "utf8"), "{ not json");
    assert.equal((await fx.prompt("still")).body.turn.reply, "echo: still");
  },
);
