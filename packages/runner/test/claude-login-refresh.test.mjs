// The shared Claude login is refreshed while Claude Code agents work
// (ADM-217). Refreshing revokes the old access token at once, and a turn whose
// requests are refused for about 2 s stops with "Please run /login". Real
// provider-auth authority, Pod runners, adm-claude and claude; Anthropic is a
// fake API that takes only the newest token, and the lifecycle's push
// (src/claude_login.rs, tests/lifecycle.rs) is played by `push` below.
import "./host-environment.ts";
import assert from "node:assert/strict";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { CLAUDE_LOGIN_RESUME_PROMPT } from "../src/claude-login.ts";
import {
  claudeLoginPush,
  createProviderAuthAuthority,
} from "../src/provider-auth-authority.ts";
import { claudePod, until } from "./claude-pod.mjs";
import { followDrain } from "./drain-stream.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
};

/** An installation logged in to Claude, with running Claude Code agents. */
async function installation(t, names) {
  const directory = await mkdtemp(join(tmpdir(), "adm-claude-refresh-"));
  const agents = {};
  const model = startTuiFake();
  const world = {
    agents,
    // The one access token Anthropic takes.
    valid: undefined,
    refreshFails: false,
    pushOff: false,
    // Called with the agent and how often its requests were refused so far.
    onRefused: async () => {},
    // Accepted requests wait for it.
    hold: undefined,
    logs: [],
  };
  let issued = 0;
  const issue = () => {
    issued += 1;
    world.valid = `fake-access-${issued}`;
    return {
      type: "oauth",
      access: world.valid,
      refresh: `fake-refresh-${issued}`,
      expires: Date.now() + 8 * 3600_000,
    };
  };
  const refused = {};
  const anthropic = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const token = request.headers.authorization?.replace("Bearer ", "");
    if (request.url === "/api/oauth/profile")
      return response
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            account: { uuid: "account" },
            organization: { uuid: "org", organization_type: "claude_max" },
          }),
        );
    // Not Anthropic's: the lifecycle's push route, on the same fake.
    if (request.url === "/v1/claude-login/push")
      return response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(await push()));
    const [, name, path] = /^\/([^/]+)(\/.*)$/.exec(request.url);
    if (token !== world.valid) {
      if (path.startsWith("/v1/messages")) {
        refused[name] = (refused[name] ?? 0) + 1;
        await world.onRefused(name, refused[name]);
      }
      return response
        .writeHead(403, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            type: "error",
            error: {
              type: "permission_error",
              message: "OAuth token has been revoked.",
            },
          }),
        );
    }
    await world.hold;
    httpRequest(
      {
        port: model.server.address().port,
        host: "127.0.0.1",
        path,
        method: request.method,
        headers: request.headers,
      },
      (answer) => {
        response.writeHead(answer.statusCode, answer.headers);
        answer.pipe(response);
      },
    ).end(raw);
  });
  const anthropicUrl = await listen(anthropic);
  await listen(model.server);
  const push = async () => {
    if (world.pushOff) return { pushed: [], failed: [] };
    const results = await Promise.all(
      Object.values(agents).map(async ({ name, runner }) => {
        const response = await fetch(
          `${runner.url}/v1/workspaces/${name}/claude-login`,
          { method: "POST" },
        );
        return { name, ok: response.ok, error: await response.text() };
      }),
    );
    return {
      pushed: results.filter(({ ok }) => ok).map(({ name }) => name),
      failed: results.filter(({ ok }) => !ok),
    };
  };
  const authPath = join(directory, "authority", "auth.json");
  const authority = await createProviderAuthAuthority({
    authPath,
    claudeProfileUrl: `${anthropicUrl}/api/oauth/profile`,
    claudeOAuth: {
      name: "Claude Code",
      login: async () => issue(),
      refresh: async () => {
        if (world.refreshFails) throw new Error("HTTP 400: invalid_grant");
        return issue();
      },
      toAuth: async (credential) => ({ apiKey: credential.access }),
    },
    pushClaudeLogin: claudeLoginPush(anthropicUrl),
    log: (line) => world.logs.push(JSON.parse(line)),
  });
  const authorityUrl = await listen(authority.server);
  const lifecycle = await startPodLifecycle({ authorityUrl });
  t.after(async () => {
    if (!t.passed)
      for (const { name, runner } of Object.values(agents))
        console.log(name, runner.errors);
    for (const agent of Object.values(agents)) {
      await agent.pod.stop();
      await agent.runner.stop();
    }
    await authority.close();
    await lifecycle.close();
    for (const server of [anthropic, model.server]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, maxRetries: 10 });
  });
  const post = (path, body) =>
    fetch(authorityUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
  const login = async () => {
    const before = issued;
    await post("/v1/provider-auth/login", {
      provider: "claude",
      type: "oauth",
    });
    await until(
      () =>
        issued > before &&
        world.logs.findLast(({ event }) => event.startsWith("login_"))
          ?.event === "login_succeeded",
      "the Claude login",
    );
  };
  await login();
  world.login = login;
  /** Another workspace asks for a login that is about to expire. */
  world.refresh = async () => {
    const stored = JSON.parse(await readFile(authPath, "utf8"));
    stored.claude.expires = Date.now() + 10 * 60_000;
    await writeFile(authPath, JSON.stringify(stored));
    return post("/v1/runtime/claude/credentials");
  };
  world.push = push;
  world.lifecycle = lifecycle;
  /** Model requests whose newest user message has `text`. */
  world.answered = (text) =>
    model.requests.filter(
      (line) => line.text?.includes(text) && !line.text.includes("<session>"),
    ).length;
  await Promise.all(
    Object.entries(names).map(async ([name, role]) => {
      const root = join(directory, `${name}-pod`);
      const cwd = join(root, "work");
      await mkdir(cwd, { recursive: true });
      const state = join(root, "state");
      const startRunner = () =>
        startPodRunner(directory, lifecycle, {
          id: name,
          name,
          role,
          harness: "claude",
          cwd,
          env: {
            PATH: `${imageDir}:${process.env.PATH}`,
            TMUX_TMPDIR: join(root, "tmux"),
            ADM_CLAUDE_STATE: state,
            ADM_LIFECYCLE_URL: lifecycle.url,
            ADM_LIFECYCLE_TOKEN_FILE: join(directory, name, "projected-token"),
          },
        });
      const runner = await startRunner();
      const pod = await claudePod({
        root,
        apiPort: model.server.address().port,
        env: {
          ANTHROPIC_BASE_URL: `${anthropicUrl}/${name}`,
          ADM_LIFECYCLE_URL: lifecycle.url,
          ADM_LIFECYCLE_TOKEN_FILE: runner.tokenFile,
          ADM_WORKSPACE_CONFIG: runner.workspaceConfig,
          ADM_CLAUDE_STATE: state,
          ADM_RUNTIME_PORT: new URL(runner.url).port,
        },
      });
      const agent = (agents[name] = {
        name,
        runner,
        pod,
        restartRunner: async () => {
          await agent.runner.stop();
          agent.runner = await startRunner();
        },
        prompt: async (message) => {
          const sent = await agent.runner.request("/input", "POST", {
            message,
          });
          assert.equal(sent.status, 202, JSON.stringify(sent.body));
        },
        activity: async () =>
          (await agent.runner.request("/runtime-status")).body.activity,
        history: async () =>
          (await agent.runner.request("/history")).body.events,
        /** Puts Claude in a tool call that lasts until `finishTool`. */
        startTool: async (job) => {
          const file = join(root, job);
          await writeFile(file, "");
          await agent.prompt(
            `TOOL:echo ran >> ${file}; until grep -q go ${file}; do sleep 0.05; done`,
          );
          await until(
            async () => (await readFile(file, "utf8")).includes("ran"),
            `${name} in its tool call`,
          );
        },
        finishTool: (job) => appendFile(join(root, job), "go\n"),
        toolRuns: async (job) =>
          (await readFile(join(root, job), "utf8")).split("ran").length - 1,
        failed: () =>
          until(async () => {
            const activity = await agent.activity();
            return (
              activity.status === "idle" &&
              /last turn failed on the Claude login/.test(activity.error) &&
              activity
            );
          }, `${name}'s status shows the auth failure`),
        resumed: () =>
          until(async () => {
            const activity = await agent.activity();
            const last = (await agent.history()).at(-1);
            return (
              activity.status === "idle" &&
              !activity.error &&
              last?.kind === "assistant" &&
              last.text.includes(CLAUDE_LOGIN_RESUME_PROMPT)
            );
          }, `${name} resumed its turn`),
      });
      await pod.admClaude(["start", "--task"], `FIRST JOB of ${name}`);
      await until(
        async () => (await agent.history()).at(-1)?.kind === "assistant",
        `${name}'s first job`,
      );
      await pod.idle();
    }),
  );
  return world;
}

const resumePrompts = (world) => world.answered(CLAUDE_LOGIN_RESUME_PROMPT);

test(
  "a refresh while several agents are mid-turn leaves none stopped, coding agents and bots alike",
  { skip, timeout: 120000 },
  async (t) => {
    const world = await installation(t, {
      builder: "coding",
      fixer: "coding",
      boss: "bot",
    });
    const agents = Object.values(world.agents);

    // The push lands while Claude still tries: every turn just goes on.
    await Promise.all(agents.map((agent) => agent.startTool("pushed")));
    assert.equal((await world.refresh()).status, 200);
    await Promise.all(agents.map((agent) => agent.finishTool("pushed")));
    for (const agent of agents) {
      await until(async () => {
        const { status, error } = await agent.activity();
        const last = (await agent.history()).at(-1);
        return status === "idle" && !error && last.kind === "assistant";
      }, `${agent.name} finished its turn`);
      assert.equal(await agent.toolRuns("pushed"), 1);
    }
    const pushed = await until(
      () => world.logs.findLast(({ event }) => event === "claude_login_pushed"),
      "the push is logged",
    );
    assert.deepEqual(pushed.workspaces.toSorted(), [
      "boss",
      "builder",
      "fixer",
    ]);
    assert.doesNotMatch(JSON.stringify(world.logs), /fake-(access|refresh)/);
    const resumedBefore = resumePrompts(world);

    // The new login reaches the Pods too late: every turn stops, says why,
    // and is resumed once when the login arrives.
    let arrive;
    world.lifecycle.holdClaudeLogin = new Promise(
      (resolve) => (arrive = resolve),
    );
    await Promise.all(agents.map((agent) => agent.startTool("late")));
    await world.refresh();
    await Promise.all(agents.map((agent) => agent.finishTool("late")));
    for (const agent of agents) {
      const { error } = await agent.failed();
      assert.match(error, /OAuth token revoked/);
      assert.match(error, /A newer login resumes the turn by itself/);
    }
    assert.equal(resumePrompts(world), resumedBefore, "nothing resumes before");
    arrive();
    for (const agent of agents) {
      await agent.resumed();
      assert.equal(await agent.toolRuns("late"), 1, "the tool call ran once");
      assert.equal(
        world.answered(`FIRST JOB of ${agent.name}`),
        1,
        "a finished prompt is not sent again",
      );
    }
    assert.equal(resumePrompts(world), resumedBefore + agents.length);
  },
);

/**
 * Refreshes while `agent` is mid-turn so that its next requests fail although
 * the newer login is there. Claude takes any new token it finds until it gives
 * up, so the window is milliseconds wide. Staged: the token is refused, then
 * written "again" (the file is touched) after Claude 2.1.354's last try. The
 * runner gets no further login event; only the failure being recorded.
 */
async function loginLandsAfterTheLastTry(world, agent) {
  await world.refresh();
  const credentials = join(agent.pod.state, "config", ".credentials.json");
  await until(
    async () => (await readFile(credentials, "utf8")).includes(world.valid),
    "the login is in place mid-turn, and the runner has seen it",
  );
  const { valid } = world;
  world.valid = "not yet";
  let tries = 0;
  world.onRefused = async () => {
    tries += 1;
    if (tries !== 2) return;
    // Later than the request by the transcript's milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const now = new Date();
    await utimes(credentials, now, now);
    world.valid = valid;
  };
}

test(
  "a login that lands after Claude's last try, before the failure is recorded, resumes the turn",
  { skip, timeout: 60000 },
  async (t) => {
    const world = await installation(t, { builder: "coding" });
    const { builder } = world.agents;
    await builder.startTool("job");
    await loginLandsAfterTheLastTry(world, builder);
    await builder.finishTool("job");
    await builder.resumed();
    assert.match(
      JSON.stringify(await builder.history()),
      /OAuth token revoked/,
      "the turn did fail",
    );
    assert.equal(resumePrompts(world), 1);
    assert.equal(await builder.toolRuns("job"), 1);
  },
);

test(
  "a resume that cannot be admitted ends a waiting prompt and shows in status, and the next runner resumes",
  { skip, timeout: 90000 },
  async (t) => {
    const world = await installation(t, { builder: "coding" });
    const { builder } = world.agents;
    /** A waited-for prompt whose turn fails with the newer login in place. */
    const failWhileWaiting = async (job, refuseAdmission) => {
      const file = join(builder.pod.state, job);
      await writeFile(file, "");
      const waiting = builder.runner.request("/input", "POST", {
        message: `TOOL:echo ran >> ${file}; until grep -q go ${file}; do sleep 0.05; done`,
        waitMs: 50_000,
      });
      await until(
        async () => (await readFile(file, "utf8")).includes("ran"),
        "the tool call",
      );
      await loginLandsAfterTheLastTry(world, builder);
      await refuseAdmission();
      await appendFile(file, "go\n");
      const { status, body } = await waiting;
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.turn.status, "failed", JSON.stringify(body));
      return body.turn.error;
    };

    // The lease is lost: kubelet restarts the runner, and that one resumes.
    const lost = await failWhileWaiting("lease", () => {
      world.lifecycle.rejectLeaseChecks = true;
    });
    assert.match(lost, /was not resumed: the lease moved to another/);
    assert.equal(resumePrompts(world), 0);
    world.lifecycle.rejectLeaseChecks = false;
    await builder.restartRunner();
    await builder.resumed();
    assert.equal(resumePrompts(world), 1);

    // Refused by a runner that lives on: status keeps saying so.
    const tombstones = join(builder.runner.directory, "state", "tombstones");
    const refused = await failWhileWaiting("refused", async () => {
      await mkdir(tombstones, { recursive: true });
      await writeFile(join(tombstones, "builder.json"), "{}");
    });
    assert.match(refused, /was not resumed: This workspace was deliberately/);
    assert.equal((await builder.failed()).error, refused);
    assert.equal(resumePrompts(world), 1);
  },
);

test(
  "a failed turn is not resumed after an abort or over a newer prompt",
  { skip, timeout: 60000 },
  async (t) => {
    const world = await installation(t, { builder: "coding" });
    const { builder } = world.agents;
    world.pushOff = true;
    await builder.startTool("job");
    await world.refresh();
    await builder.finishTool("job");
    await builder.failed();
    const aborted = await builder.runner.request("/abort", "POST", {});
    assert.match(aborted.body.error, /It was aborted since/);
    // Also not by a runner that starts after the abort, with the login there.
    await builder.pod.admClaude(["credentials"]);
    await builder.restartRunner();
    assert.match((await builder.failed()).error, /It was aborted since/);
    await builder.prompt("SOMETHING ELSE");
    await until(
      async () => /SOMETHING ELSE/.test((await builder.history()).at(-1).text),
      "the newer prompt is answered",
    );

    // A prompt sent after the next failure is the turn the login meets.
    await builder.startTool("second");
    await world.refresh();
    await builder.finishTool("second");
    await builder.failed();
    world.valid = "fake-access-2"; // the login the Pod still has
    let release;
    world.hold = new Promise((resolve) => (release = resolve));
    await builder.prompt("A NEWER TURN");
    await until(
      async () => (await builder.activity()).status === "running",
      "the newer turn",
    );
    world.valid = "fake-access-3";
    world.pushOff = false;
    await world.push();
    assert.equal((await builder.activity()).status, "running");
    release();
    await until(
      async () => /A NEWER TURN/.test((await builder.history()).at(-1).text),
      "the newer turn's own answer",
    );
    assert.equal(resumePrompts(world), 0);
  },
);

test(
  "a runner restarted after the failure still shows it, and resumes when the login is there",
  { skip, timeout: 60000 },
  async (t) => {
    const world = await installation(t, { boss: "bot" });
    const { boss } = world.agents;
    world.pushOff = true;
    await boss.startTool("job");
    await world.refresh();
    await boss.finishTool("job");
    const { error } = await boss.failed();
    await boss.restartRunner();
    assert.equal((await boss.failed()).error, error);
    assert.equal(resumePrompts(world), 0);
    // The login arrives while no runner is up to see it.
    await boss.runner.stop();
    await boss.pod.admClaude(["credentials"]);
    await boss.restartRunner();
    await boss.resumed();
    assert.equal(resumePrompts(world), 1);
    assert.equal(await boss.toolRuns("job"), 1);
  },
);

test(
  "a login that is really revoked ends in a clear message, without a retry loop",
  { skip, timeout: 60000 },
  async (t) => {
    const world = await installation(t, { builder: "coding" });
    const { builder } = world.agents;
    // The refreshed login is refused as well: one resume, then it says so.
    await builder.startTool("job");
    world.pushOff = true;
    await world.refresh();
    world.valid = "nothing";
    await builder.finishTool("job");
    await builder.failed();
    let refusals = 0;
    world.onRefused = async () => void refusals++;
    world.pushOff = false;
    await world.push();
    await until(
      async () =>
        (await builder.history()).filter(
          ({ text }) => text === CLAUDE_LOGIN_RESUME_PROMPT,
        ).length === 1,
      "the one resume",
    );
    const { error } = await builder.failed();
    assert.match(error, /log in again with adm login claude/);
    const afterResume = refusals;
    // Later pushes of the same login, and a refresh the server rejects.
    await world.push();
    world.refreshFails = true;
    const rejected = await world.refresh();
    assert.equal(rejected.status, 400);
    assert.match(await rejected.text(), /run adm login claude/);
    await world.push();
    assert.equal(refusals, afterResume, "Claude is left alone");
    assert.match((await builder.failed()).error, /adm login claude/);

    // Logging in again is a newer login: the turn goes on.
    world.refreshFails = false;
    await world.login();
    await builder.resumed();
    assert.equal(await builder.toolRuns("job"), 1);
  },
);

test(
  "a stop waits for a turn its renewed login resumes, and a start delivers its prompts before one resumes",
  { skip, timeout: 120000 },
  async (t) => {
    const world = await installation(t, { builder: "coding" });
    const { builder } = world.agents;
    const drain = (force) =>
      followDrain(t, `${builder.runner.url}/v1/workspaces/builder`, force, {
        authorization: "Bearer identity-builder",
      });
    world.pushOff = true;
    /** Stopped with a turn its login ended; the start brings the new login. */
    const startAfterLoginFailure = async (job) => {
      await builder.startTool(job);
      await world.refresh();
      await builder.finishTool(job);
      await builder.failed();
      // No newer login may ever come: a stop must not wait for one.
      await drain().drained();
      await builder.runner.stop();
      await builder.pod.admClaude(["credentials"]);
      world.lifecycle.starting = true;
      await builder.restartRunner();
      assert.match((await builder.failed()).error, /about to resume/);
    };

    // A prompt that waited for the start wins, even one that clears.
    await startAfterLoginFailure("first");
    const prompt = await builder.runner.request("/input", "POST", {
      message: "WAITED FOR THE START",
      conversation: "clear",
    });
    assert.equal(prompt.status, 202, JSON.stringify(prompt.body));
    await until(
      async () =>
        /WAITED FOR THE START/.test((await builder.history()).at(-1)?.text) &&
        (await builder.activity()).status === "idle",
      "the waiting prompt is answered",
    );

    // Nothing waited: the turn goes on once the start is over, and a stop
    // waits for all of it.
    await startAfterLoginFailure("second");
    const stop = drain();
    await stop.waitsFor([
      "the current turn, about to resume on the renewed Claude login",
    ]);
    assert.equal(resumePrompts(world), 0);
    world.lifecycle.starting = false;
    await stop.waitsFor(["the current turn"]);
    await stop.drained();
    await builder.resumed();
    assert.equal(resumePrompts(world), 1);
    assert.equal(await builder.toolRuns("second"), 1);

    // --force gives the turn up, for the next start too.
    await startAfterLoginFailure("third");
    await drain(true).drained();
    assert.match((await builder.failed()).error, /It was aborted since/);
    world.lifecycle.starting = false;
    await builder.restartRunner();
    assert.match((await builder.failed()).error, /It was aborted since/);
    assert.equal(resumePrompts(world), 1);
  },
);
