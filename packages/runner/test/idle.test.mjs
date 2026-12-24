// When a coding agent counts as idle (ADM-198, src/idle.ts). The lifecycle's
// side of the stop is covered in tests/lifecycle.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { askIdle } from "./drain-stream.mjs";
import { nextEvent, startRunner } from "./http-fixture.mjs";
import { backgroundProcesses } from "../src/idle.ts";

const UPTIME = 5000;
/** A /proc with these processes: [pid, ppid, name, command, age, state]. */
async function fakeProc(directory, processes) {
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "uptime"), `${UPTIME}.00 1.00\n`);
  for (const [pid, ppid, comm, command, age = 60, state = "S"] of processes) {
    const fields = Array(50).fill(0);
    fields[0] = state;
    fields[1] = ppid;
    fields[19] = (UPTIME - age) * 100;
    await mkdir(join(directory, String(pid)));
    await writeFile(
      join(directory, String(pid), "stat"),
      `${pid} (${comm}) ${fields.join(" ")}\n`,
    );
    await writeFile(
      join(directory, String(pid), "cmdline"),
      command.replaceAll(" ", "\0") + "\0",
    );
  }
}

test("only processes that go on by themselves count as background work", async (t) => {
  const proc = join(await mkdtemp(join(tmpdir(), "adm-idle-proc-")), "proc");
  t.after(() => rm(join(proc, ".."), { recursive: true, force: true }));
  const pod = [
    [1, 0, "tini", "tini -- adm-dev-entrypoint"],
    [7, 1, "node", "node /opt/adm/runner.mjs"],
    [8, 7, "npm", "npm exec something of the runner"],
    [20, 1, "tmux: server", "tmux new-session -d -s claude"],
    [21, 20, "claude", "claude --remote-control x"],
    [22, 21, "node", "node an-mcp-server.mjs"],
    [23, 20, "sh", "sh /usr/local/bin/adm-claude credentials-loop"],
    [24, 23, "sleep", "sleep 3000"],
    [30, 1, "chrome_crashpad", "chrome_crashpad_handler --monitor-self"],
    [31, 1, "ssh-agent", "ssh-agent -s"],
    [32, 1, "node", "node gone.mjs", 60, "Z"],
    // An open shell at its prompt, and one whose client is still connected.
    [40, 1, "dtach", "dtach -n /tmp/s/socket"],
    [41, 40, "zsh", "zsh -l"],
    [42, 0, "tmux: client", "tmux attach -t =claude"],
    // adm status asking something.
    [50, 0, "sh", "sh -c df", 1],
  ];
  await fakeProc(proc, pod);
  assert.deepEqual(await backgroundProcesses(proc, [7, 21]), []);
  await fakeProc(proc, [
    ...pod,
    [60, 1, "node (v) x", "node server.mjs --port 3000"],
    [61, 0, "sleep", "sleep 900"],
    [62, 41, "cargo", "cargo test"],
    [63, 20, "zsh", "-zsh"],
    [64, 63, "make", "make release"],
  ]);
  assert.deepEqual((await backgroundProcesses(proc, [7, 21])).sort(), [
    "cargo test",
    "make release",
    "node server.mjs --port 3000",
    "sleep 900",
  ]);
  await assert.rejects(backgroundProcesses(join(proc, "missing"), []));
});

test(
  "a Pi agent counts as idle only when nothing goes on, and its runner asks for the stop on a lease renewal",
  { timeout: 55_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-runner-idle-"));
    const id = "0123456789abcdef0123456789abcdef";
    const holder = "a1b2c3d4-e5f6-47a8-9012-123456789abd";
    const token = "pod-token";
    const file = (name) => join(directory, name);
    const [proc, shells, docker] = ["proc", "shells", "docker.sock"].map(file);
    await fakeProc(proc, [[1, 0, "tini", "tini"]]);
    await writeFile(file("token"), `${token}\n`, { mode: 0o600 });
    await writeFile(
      file("workspace.json"),
      JSON.stringify({
        id,
        name: "quiet",
        role: "coding",
        environment: "pod",
        localRoot: file("repos"),
        model: { provider: "faux", id: "faux-1" },
      }),
    );
    let containers = [];
    let engine = 200;
    // Held answers: `reached` once one waits, until `release()`.
    const holding = () => {
      const gate = {};
      gate.reached = new Promise((resolve) => (gate.arrived = resolve));
      gate.released = new Promise((resolve) => (gate.release = resolve));
      return gate;
    };
    let holdDocker;
    let holdCheck;
    let holdAuthorize;
    let refuse = false;
    const dockerServer = createServer(async (request, response) => {
      // The runner's own `docker info` (docker-reset.ts) finds no engine.
      if (request.url !== "/containers/json")
        return response.writeHead(404).end("{}");
      holdDocker?.arrived();
      await holdDocker?.released;
      response.writeHead(engine).end(JSON.stringify(containers));
    });
    let limit = null;
    let name;
    const asked = [];
    const control = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const answer = {
        workspaceId: id,
        holder,
        fencingToken: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        valid: true,
        allowed: true,
      };
      if (request.url.endsWith("/runtime/check")) {
        // Only the first: the look has a check of its own.
        const held = holdCheck;
        holdCheck = undefined;
        held?.arrived();
        await held?.released;
      }
      if (request.url.endsWith("/runtime/authorize")) {
        const held = holdAuthorize;
        holdAuthorize = undefined;
        held?.arrived();
        await held?.released;
        if (refuse)
          return response
            .writeHead(403, { "content-type": "application/json" })
            .end('{"error":{"code":"FORBIDDEN","message":"not yours"}}');
      }
      if (request.url.endsWith("/lease/renew"))
        Object.assign(answer, { idleStopAfterSeconds: limit, name });
      if (request.url.endsWith("/idle-stop")) {
        asked.push(JSON.parse(raw));
        answer.operationId = "stop-1";
      }
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(answer));
    });
    let runner;
    t.after(async () => {
      // A failed check may leave the turn blocked, which a stop waits for.
      await runner?.stop("SIGKILL");
      for (const server of [control, dockerServer]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await rm(directory, { recursive: true, force: true, maxRetries: 10 });
    });
    await new Promise((resolve) => dockerServer.listen(docker, resolve));
    await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
    runner = await startRunner(
      file("state"),
      {
        ADM_PROC_DIR: proc,
        ADM_SHELL_SESSION_DIR: shells,
        DOCKER_HOST: `unix://${docker}`,
      },
      {
        tokenFile: file("token"),
        workspaceConfigFile: file("workspace.json"),
        lifecycleUrl: `http://127.0.0.1:${control.address().port}`,
        podUid: holder,
      },
    );
    const path = `/v1/workspaces/${id}`;
    const post = async (route, body) => {
      const reply = await runner.request(
        path + route,
        "POST",
        body,
        undefined,
        token,
      );
      assert.ok(reply.status < 300, `${route}: ${JSON.stringify(reply)}`);
      return reply.body;
    };
    const ask = (seconds = 0) =>
      askIdle(runner.url + path, seconds, { authorization: `Bearer ${token}` });
    const busy = async (reason) => {
      const { notIdle } = await ask();
      assert.match(notIdle ?? "idle", reason);
    };
    const idle = async (what) =>
      assert.deepEqual(await ask(), { drained: true }, what);
    await idle("a new agent");

    // Its own work, and what it means to do later.
    const fifo = file("turn");
    execFileSync("mkfifo", [fifo]);
    await post("/input", {
      requestId: "turn",
      message: `/faux ${JSON.stringify({ calls: [{ tool: "bash", args: { command: `cat ${fifo}` } }], answer: "turn over" })}`,
    });
    await busy(/^the current turn$/);
    await writeFile(fifo, "go\n");
    await nextEvent(
      runner,
      id,
      (event) =>
        event.kind === "assistant" && event.data.text.includes("turn over"),
      0,
      false,
      20_000,
      token,
    );
    // nextEvent's stream may take a moment to be seen closing.
    for (let tries = 0; (await ask()).notIdle && tries < 50; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    await idle("after the turn");
    assert.match((await ask(3600)).notIdle, /^it worked \d+ s ago$/);
    const goal = await post("/goals", { description: "Ship it" });
    await busy(/^the goal "Ship it"$/);
    await post("/goals", { id: goal.id, status: "completed" });
    const loop = await post("/loops", {
      prompt: "look at CI",
      intervalMs: 3_600_000,
      nextAt: Date.now() + 3_600_000,
    });
    await busy(/^the loop "look at CI"$/);
    await post("/loops", { id: loop.id, status: "cancelled" });
    await post("/wakeup", {
      delaySeconds: 3600,
      reason: "the build",
      prompt: "check the build",
    });
    await busy(/^its wakeup "the build"$/);
    await post("/wakeup", { stop: true });
    await idle("with nothing planned");

    // A prompt the lifecycle authorized before the stop, but that isn't
    // handed over yet: a stop would cut it off after it was accepted.
    const handover = (holdCheck = holding());
    const asking = Date.now();
    const late = post("/input", {
      requestId: "late",
      message: `/faux ${JSON.stringify({ calls: [], answer: "late answer" })}`,
    });
    await handover.reached;
    await busy(/^a request it is taking$/);
    handover.release();
    await late;
    await nextEvent(
      runner,
      id,
      (event) =>
        event.kind === "assistant" && event.data.text.includes("late answer"),
      0,
      false,
      20_000,
      token,
    );
    for (let tries = 0; (await ask()).notIdle && tries < 50; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    await idle("after the late prompt");
    const answered = Date.now();
    // One that comes and is taken while the look goes on, after its part.
    holdDocker = holding();
    const look = ask();
    await holdDocker.reached;
    await post("/bash", {
      requestId: "during",
      command: "true",
      excludeFromContext: true,
    });
    holdDocker.release();
    holdDocker = undefined;
    assert.deepEqual(await look, { notIdle: "a request it is taking" });
    for (let tries = 0; (await ask()).notIdle && tries < 50; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));

    // A request that fails is over, too: refused, malformed, or left by its
    // client while the lifecycle was still asked about it.
    const send = (signal) =>
      runner.request(`${path}/input`, "POST", {}, signal, token);
    refuse = true;
    assert.equal((await send()).status, 403);
    refuse = false;
    assert.equal((await send()).status, 400);
    const unanswered = (holdAuthorize = holding());
    const leaving = new AbortController();
    const left = assert.rejects(send(leaving.signal), { name: "AbortError" });
    await unanswered.reached;
    await busy(/^a request it is taking$/);
    leaving.abort();
    await left;
    for (let tries = 0; (await ask()).notIdle && tries < 50; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    await idle("after requests that failed");
    unanswered.release();

    // A person.
    const attached = new AbortController();
    const events = await fetch(`${runner.url + path}/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: attached.signal,
    });
    assert.equal(events.status, 200);
    await busy(/^someone attached to it$/);
    attached.abort();
    for (let tries = 0; (await ask()).notIdle && tries < 50; tries++)
      await new Promise((resolve) => setTimeout(resolve, 50));
    await idle("after they left");
    await mkdir(join(shells, "s1"), { recursive: true });
    const beat = join(shells, "s1", "beat");
    await writeFile(beat, "");
    await busy(/^an open adm shell$/);
    const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000);
    await utimes(beat, minutesAgo(5), minutesAgo(5));
    await idle("after the shell closed");

    // Work a stop would cut off.
    await fakeProc(proc, [
      [1, 0, "tini", "tini"],
      [90, 1, "node", "node server.mjs"],
    ]);
    await busy(/^a process running in the background: node server\.mjs$/);
    await fakeProc(proc, [[1, 0, "tini", "tini"]]);
    containers = [{ Id: "abc", Names: ["/postgres"] }];
    await busy(/^a running Docker container: postgres$/);
    containers = [];
    // Not being able to tell is not idle.
    engine = 500;
    await busy(/^not being able to tell: Docker answered 500$/);
    engine = 200;
    await rm(proc, { recursive: true });
    await busy(/^not being able to tell: .*ENOENT/);
    assert.deepEqual(asked, [], "never asked while the setting is off");
    // For adm list (ADM-263): since its last answer, whatever keeps it from
    // being stopped, and people who only looked.
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, answered + 1100 - Date.now())),
    );
    const report = (await runner.request(`${path}/runtime-status`)).body;
    assert.equal(report.activity.status, "idle");
    assert.ok(
      report.idleSeconds > 0 &&
        report.idleSeconds <= (Date.now() - asking) / 1000,
      String(report.idleSeconds),
    );

    // The renewals themselves, every 10 s.
    const status = async () =>
      (await runner.request(`${path}/runtime-status`)).body.idle;
    const until = async (check) => {
      for (;;) {
        const value = await status();
        if (check(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    };
    limit = 2;
    name = "renamed-agent";
    const blocked = await until((value) => value.stopsAfterSeconds === 2);
    assert.match(blocked.blockedBy[0], /^not being able to tell/);
    // The same renewal brings the name adm rename gave it (ADM-86).
    const shown = await runner.request(
      path,
      "GET",
      undefined,
      undefined,
      token,
    );
    assert.equal(shown.body.name, "renamed-agent");
    assert.deepEqual(asked, []);
    await fakeProc(proc, [[1, 0, "tini", "tini"]]);
    while (!asked.length)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(asked[0].holder, holder);
    assert.ok(asked[0].idleSeconds >= 2, JSON.stringify(asked));
    assert.equal((await status()).blockedBy, undefined);
  },
);
