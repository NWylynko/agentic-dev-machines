// A stop waits for a Pi agent's work through the runner's /drain (ADM-68):
// a turn, a user's shell command and active goals count; a loop waiting for
// its time does not, and does not fire while the stop drains.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { followDrain } from "./drain-stream.mjs";
import { nextEvent, startRunner } from "./http-fixture.mjs";

const openFifo = (fifo) => writeFile(fifo, "go\n");

async function codingAgent(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-runner-drain-"));
  const c = { runner: await startRunner(directory) };
  t.after(() => c.runner.stop());
  const id = "draining-coder";
  c.path = `/v1/workspaces/${id}`;
  c.config = {
    id,
    name: "drainer",
    role: "coding",
    environment: "local",
    localRoot: join(directory, "repo"),
    model: { provider: "faux", id: "faux-1" },
  };
  const registered = await c.runner.request(c.path, "PUT", c.config);
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  c.fifo = (name) => {
    const fifo = join(directory, name);
    execFileSync("mkfifo", [fifo]);
    return fifo;
  };
  c.post = async (route, body) => {
    const reply = await c.runner.request(c.path + route, "POST", body);
    assert.ok(reply.status < 300, `${route}: ${JSON.stringify(reply)}`);
    return reply.body;
  };
  c.turnBlockedOn = (fifo, answer) =>
    c.post("/input", {
      requestId: answer,
      message:
        "/faux " +
        JSON.stringify({
          calls: [{ tool: "bash", args: { command: `cat ${fifo}` } }],
          answer,
        }),
    });
  c.answered = (text) =>
    nextEvent(
      c.runner,
      id,
      (event) => event.kind === "assistant" && event.data.text.includes(text),
    );
  c.history = () =>
    c.runner
      .request(`${c.path}/history?after=0&limit=1000&diagnostics=true`)
      .then((reply) => reply.body.events);
  c.drain = (force = false) => followDrain(t, c.runner.url + c.path, force);
  c.restart = async () => {
    await c.runner.stop();
    c.runner = await startRunner(directory);
  };
  return c;
}

test(
  "a drain waits for the turn, a shell command and an active goal, and says which",
  { timeout: 60_000 },
  async (t) => {
    const c = await codingAgent(t);
    const [turn, shell] = [c.fifo("turn"), c.fifo("shell")];
    await c.turnBlockedOn(turn, "turn over");
    // Out of the model's context: the faux model would echo it as its answer.
    await c.post("/bash", {
      command: `cat ${shell}`,
      requestId: "shell",
      excludeFromContext: true,
    });
    const goal = await c.post("/goals", { description: "Ship the release" });
    const drain = c.drain();
    await drain.waitsFor([
      "the current turn",
      `the shell command cat ${shell}`,
      'the goal "Ship the release"',
    ]);
    await openFifo(shell);
    await drain.waitsFor(["the current turn", 'the goal "Ship the release"']);
    await openFifo(turn);
    await c.answered("turn over");
    await drain.waitsFor(['the goal "Ship the release"']);
    await c.post("/goals", { id: goal.id, status: "completed" });
    await drain.drained();

    // The history is the same after the Pod is gone and back.
    const before = await c.history();
    assert.ok(before.length > 2);
    await c.restart();
    assert.deepEqual(await c.history(), before);
  },
);

test(
  "a drain ignores a waiting loop and holds it until the drain ends",
  { timeout: 60_000 },
  async (t) => {
    const c = await codingAgent(t);
    const drain = c.drain();
    await drain.drained();
    await c.post("/loops", {
      prompt: "/faux " + JSON.stringify({ calls: [], answer: "loop ran" }),
      intervalMs: 60_000,
      nextAt: Date.now() + 500,
    });
    // The loop is due once its task asks to be admitted.
    for (;;) {
      const { loops } = (await c.runner.request(c.path)).body;
      if (loops[0].nextAt > Date.now() + 30_000) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.deepEqual(await c.history(), [], "no turn while the stop drains");
    // `adm start` cancels the stop: the lifecycle closes the drain.
    drain.cancel();
    await c.answered("loop ran");
  },
);

test(
  "a loop still runs for the active goal a stop waits for, and its iteration counts",
  { timeout: 60_000 },
  async (t) => {
    const c = await codingAgent(t);
    const iteration = c.fifo("iteration");
    const goal = await c.post("/goals", { description: "Watch CI" });
    const drain = c.drain();
    await drain.waitsFor(['the goal "Watch CI"']);
    await c.post("/loops", {
      prompt:
        "/faux " +
        JSON.stringify({
          calls: [{ tool: "bash", args: { command: `cat ${iteration}` } }],
          answer: "iteration over",
        }),
      intervalMs: 60_000,
      nextAt: Date.now() + 200,
    });
    await drain.waitsFor(["the current turn", 'the goal "Watch CI"']);
    await c.post("/goals", { id: goal.id, status: "completed" });
    await drain.waitsFor(["the current turn"]);
    await openFifo(iteration);
    await drain.drained();
  },
);

test(
  "a forced drain aborts the turn and shell at once and keeps goals and loops",
  { timeout: 60_000 },
  async (t) => {
    const c = await codingAgent(t);
    const [turn, shell] = [c.fifo("turn"), c.fifo("shell")];
    await c.post("/goals", { description: "Unfinished" });
    await c.post("/loops", {
      prompt: "later",
      intervalMs: 3_600_000,
      nextAt: Date.now() + 3_600_000,
    });
    await c.turnBlockedOn(turn, "never said");
    await c.post("/bash", { command: `cat ${shell}`, requestId: "shell" });
    await c
      .drain()
      .waitsFor([
        "the current turn",
        `the shell command cat ${shell}`,
        'the goal "Unfinished"',
      ]);
    await c.drain(true).drained();
    const status = (await c.runner.request(c.path)).body;
    assert.equal(status.goals[0].status, "active");
    assert.equal(status.loops[0].status, "active");
    assert.doesNotMatch(
      JSON.stringify(await c.history()),
      /"text":"never said/,
    );
  },
);
