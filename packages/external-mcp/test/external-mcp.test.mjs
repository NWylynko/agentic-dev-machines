// TASK-238: the adm CLI as an external MCP for Claude. Real HTTP, the real
// lifecycle, the real `adm` binary inside the server; only the cluster
// (kubectl) and the workspace runner are fakes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import {
  authorize,
  awaitApproval,
  claudeRedirect,
  connect,
  execute,
  mcp,
  pkce,
  register,
  startCluster,
  token,
} from "./fixture.mjs";
import { PNG } from "./fake-browser.mjs";

const run = promisify(execFile);

test("an external MCP without a public URL does not start and says why", async (t) => {
  const cluster = await startCluster(t);
  const { code, log } = await cluster.startServer();
  assert.notEqual(code, 0);
  assert.match(log.stderr, /adm external-mcp url https:\/\/HOST\/mcp/);
});

test("MCP calls without a token get 401 pointing at metadata that meets Claude's connector requirements", async (t) => {
  const cluster = await startCluster(t);
  const { publicUrl, replicas } = await cluster.startServers();
  const origin = new URL(publicUrl).origin;
  const unauthenticated = await mcp(replicas[0].url, undefined, "tools/list");
  assert.equal(unauthenticated.status, 401);
  assert.equal(
    unauthenticated.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  );
  const invalid = await mcp(replicas[0].url, "not-a-token", "tools/list");
  assert.equal(invalid.status, 401, JSON.stringify(invalid.body));
  assert.match(invalid.headers.get("www-authenticate"), /invalid_token/);

  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    const resource = await (await fetch(`${origin}${path}`)).json();
    assert.equal(resource.resource, publicUrl);
    assert.equal(resource.authorization_servers[0], origin);
  }
  const server = await (
    await fetch(`${origin}/.well-known/oauth-authorization-server`)
  ).json();
  assert.equal(server.issuer, origin);
  assert.equal(server.authorization_endpoint, `${origin}/authorize`);
  assert.equal(server.token_endpoint, `${origin}/token`);
  assert.equal(server.registration_endpoint, `${origin}/register`);
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(server.response_types_supported, ["code"]);
  assert.deepEqual(server.grant_types_supported, [
    "authorization_code",
    "refresh_token",
  ]);
  assert.deepEqual(server.token_endpoint_auth_methods_supported, ["none"]);
  // Failed auth is logged with the caller's address and the reason.
  assert.ok(
    replicas[0].log.lines.some(
      (line) =>
        line.event === "auth_failed" &&
        line.ip === "127.0.0.1" &&
        line.reason === "no bearer token",
    ),
    replicas[0].log.stderr,
  );
  assert.doesNotMatch(replicas[0].log.stderr, /not-a-token/);
});

test("Claude connects once the operator approves its code, then runs adm in the cluster from any replica with no client left", async (t) => {
  const cluster = await startCluster(t);
  const seeded = await cluster.client(["create", "seeded", "--no-attach"]);
  assert.equal(seeded.code, 0, seeded.stderr);
  const { publicUrl, replicas } = await cluster.startServers(2);
  const origin = new URL(publicUrl).origin;
  const clientState = join(cluster.root, "laptop");
  const session = await connect(cluster, origin, { clientState });
  assert.match(session.approvedOutput, /Approved Claude/);
  assert.equal(session.token_type, "Bearer");
  assert.equal(session.expires_in, 3600);
  // The operator's machine is gone: no client adm, no client state.
  await rm(clientState, { recursive: true, force: true });

  const listed = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["list","--json"])',
  );
  assert.equal(listed.status, 200, JSON.stringify(listed));
  assert.equal(listed.value.exitCode, 0, listed.value.stderr);
  assert.deepEqual(
    JSON.parse(listed.value.stdout).map((workspace) => workspace.name),
    ["seeded"],
  );
  // Each adm call and the script are logged with the client; tokens never are.
  const logged = replicas[0].log.lines;
  assert.ok(
    logged.some(
      (line) =>
        line.event === "execute" &&
        line.clientId === session.clientId &&
        line.code.includes('adm(["list","--json"])'),
    ),
  );
  assert.ok(
    logged.some(
      (line) =>
        line.event === "adm" &&
        line.clientId === session.clientId &&
        line.args.join(" ") === "list --json" &&
        line.exitCode === 0 &&
        typeof line.durationMs === "number",
    ),
  );
  for (const replica of replicas) {
    assert.doesNotMatch(replica.log.stderr, new RegExp(session.access_token));
    assert.doesNotMatch(replica.log.stderr, new RegExp(session.refresh_token));
  }

  // The server's adm found the lifecycle on its own, with no adm connect:
  // the operator token from the Secret and a port-forward to the Service,
  // both through the in-cluster kubectl.
  const invocations = (
    await readFile(join(cluster.root, "kubectl-invocations"), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).join(" "));
  assert.ok(
    invocations.some((line) =>
      line.startsWith("-n adm-system get secret adm-lifecycle-token"),
    ),
  );
  assert.ok(
    invocations.some((line) =>
      line.startsWith("-n adm-system port-forward service/adm-lifecycle :7433"),
    ),
  );

  // One replica dies mid-session; the same token works on the other.
  replicas[0].child.kill("SIGKILL");
  const again = await execute(
    replicas[1].url,
    session.access_token,
    'return (await adm(["list","--json"])).exitCode',
  );
  assert.equal(again.value, 0);

  // adm external-mcp clients lists the grant.
  const clients = await cluster.client(["external-mcp", "clients", "--json"]);
  assert.equal(clients.code, 0, clients.stderr);
  const [grant] = JSON.parse(clients.stdout);
  assert.equal(grant.clientName, "Claude");
  assert.equal(grant.clientId, session.clientId);
  assert.ok(grant.approvedAt > 0 && grant.lastUsedAt >= grant.approvedAt);
});

test("through MCP Claude creates, prompts, reads and destroys a workspace with the CLI's real output, and sees refusals and failures", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const origin = new URL(replicas[0].url).origin;
  const session = await connect(cluster, origin);
  const call = async (code) => {
    const result = await execute(replicas[0].url, session.access_token, code);
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.value;
  };

  const created = await call(
    'return await adm(["create","--json","from-claude"])',
  );
  assert.equal(created.exitCode, 0, created.stderr);
  const workspace = JSON.parse(created.stdout);
  assert.equal(workspace.name, "from-claude");

  const prompted = await call(
    'return await adm(["prompt","from-claude","fix the build","--json"])',
  );
  assert.equal(prompted.exitCode, 0, prompted.stderr);
  assert.equal(JSON.parse(prompted.stdout).accepted, true);

  const history = await call('return await adm(["history","from-claude"])');
  assert.equal(history.exitCode, 0, history.stderr);
  assert.deepEqual(
    JSON.parse(history.stdout).events.map((event) => event.text),
    ["fix the build"],
  );

  const destroyed = await call(
    'return await adm(["destroy","from-claude","--wait"])',
  );
  assert.equal(destroyed.exitCode, 0, destroyed.stderr);
  // One line, not the whole record, goes into Claude's context (ADM-82).
  assert.equal(destroyed.stdout, `Destroyed from-claude (${workspace.id})\n`);
  const listed = await call('return await adm(["list","--json"])');
  assert.deepEqual(JSON.parse(listed.stdout), []);

  // Blocked commands are refused with their reason, never run.
  const attach = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["attach","from-claude"])',
  );
  assert.equal(attach.result.isError, true);
  assert.match(attach.result.content[0].text, /attach is blocked: interactive/);
  const shell = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["shell","from-claude"])',
  );
  assert.match(shell.result.content[0].text, /shell needs a command after --/);
  const override = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["list","--kubectl","/bin/sh"])',
  );
  assert.match(
    override.result.content[0].text,
    /--kubectl is set by the server/,
  );

  // A failing command returns its exit code and the CLI's own stderr.
  const missing = await call(
    'return await adm(["status","no-such-workspace"])',
  );
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /workspace not found: no-such-workspace/);
});

// TASK-241: the in-Pod adm has no setup config, so the installation's
// default timezone and model from adm settings (TASK-255, ADM-153) fill the create.
test("a workspace Claude creates gets the installation's timezone and default model, not the server Pod's", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const set = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["settings","set","default-model-pi","anthropic/claude-sonnet-5-5"])',
  );
  assert.equal(set.value.exitCode, 0, set.value.stderr);
  const zone = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["settings","set","default-timezone","America/Toronto"])',
  );
  assert.equal(zone.value.exitCode, 0, zone.value.stderr);
  const created = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["create","--json","defaults"])',
  );
  assert.equal(created.value.exitCode, 0, created.value.stderr);
  const workspace = JSON.parse(created.value.stdout);
  assert.equal(workspace.timezone, "America/Toronto");
  assert.deepEqual(workspace.model, {
    provider: "anthropic",
    id: "claude-sonnet-5-5",
  });

  // An explicit choice still wins over the installation's defaults.
  const chosen = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["create","--json","chosen","--timezone","Europe/Berlin","--model","openai/gpt-6"])',
  );
  assert.equal(chosen.value.exitCode, 0, chosen.value.stderr);
  const explicit = JSON.parse(chosen.value.stdout);
  assert.equal(explicit.timezone, "Europe/Berlin");
  assert.deepEqual(explicit.model, { provider: "openai", id: "gpt-6" });

  // A zone that doesn't exist is refused, for one workspace and as the default (ADM-153).
  for (const args of [
    ["create", "--json", "lost", "--timezone", "Mars/Base"],
    ["settings", "set", "default-timezone", "Mars/Base"],
  ]) {
    const refused = await execute(
      replicas[0].url,
      session.access_token,
      `return await adm(${JSON.stringify(args)})`,
    );
    assert.notEqual(refused.value.exitCode, 0);
    assert.match(refused.value.stderr, /no timezone "Mars\/Base"/);
  }

  // The same connector rule as any create (ADM-218): the default ones, and an
  // opt-in one only when asked for.
  assert.deepEqual(workspace.connectors, ["notify"]);
  const withOptIn = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["create","--json","with-cloudflare","--with-mcp","cloudflare"])',
  );
  assert.equal(withOptIn.value.exitCode, 0, withOptIn.value.stderr);
  assert.deepEqual(JSON.parse(withOptIn.value.stdout).connectors, [
    "notify",
    "cloudflare",
  ]);
});

// TASK-255: the installation's default-harness reaches the in-Pod adm like any
// client's; a Claude create from Claude has nobody to type to it, so it needs
// its task, and --harness pi still wins.
test("a workspace Claude creates follows the installation's default-harness and needs a task for Claude", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const call = async (code) =>
    (await execute(replicas[0].url, session.access_token, code)).value;
  const set = await call(
    'return await adm(["settings","set","default-harness","claude"])',
  );
  assert.equal(set.exitCode, 0, set.stderr);
  const got = await call(
    'return await adm(["settings","get","default-harness"])',
  );
  assert.equal(got.stdout.trim(), "claude");

  const untasked = await call('return await adm(["create","no-task"])');
  assert.equal(untasked.exitCode, 1);
  assert.match(untasked.stderr, /needs its task as prompt/);
  assert.match(untasked.stderr, /default-harness/);

  const created = await call(
    'return await adm(["create","--json","claude-agent","--prompt","Fix the build."])',
  );
  assert.equal(created.exitCode, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout).harness, "claude");

  const pi = await call(
    'return await adm(["create","--json","pi-agent","--harness","pi"])',
  );
  assert.equal(pi.exitCode, 0, pi.stderr);
  assert.equal(JSON.parse(pi.stdout).harness ?? null, null);

  // A model Claude can't run is refused by the lifecycle, whoever asks.
  const grok = await call(
    'return await adm(["create","--json","claude-grok","--prompt","Fix it.","--model","xai/grok-4.7"])',
  );
  assert.equal(grok.exitCode, 1);
  assert.match(
    grok.stderr,
    /model xai\/grok-4\.7 can't run on harness claude; claude takes opus, sonnet, haiku or a claude-\* model id/,
  );
});

// ADM-84: templates are saved, used and refused as on a client.
test("Claude saves a template and creates a workspace from it", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const call = async (code) =>
    (await execute(replicas[0].url, session.access_token, code)).value;
  const set = await call(
    'return await adm(["template","set","small","--harness","pi","--cpu","1","--memory","2Gi"])',
  );
  assert.equal(set.exitCode, 0, set.stderr);
  const created = await call(
    'return await adm(["create","--json","from-small","--template","small","--memory","3Gi"])',
  );
  assert.equal(created.exitCode, 0, created.stderr);
  const workspace = JSON.parse(created.stdout);
  assert.deepEqual(
    [workspace.template, workspace.cpu, workspace.memory],
    ["small", "1", "3Gi"],
  );
  const unknown = await call(
    'return await adm(["create","--json","from-none","--template","nope"])',
  );
  assert.equal(unknown.exitCode, 1);
  assert.match(
    unknown.stderr,
    /unknown template nope; this installation's templates are: small/,
  );
  const listed = await call('return await adm(["list","--json"])');
  assert.deepEqual(
    JSON.parse(listed.stdout).map(({ name }) => name),
    ["from-small"],
  );
});

// TASK-244: adm prompt --wait must answer inside the call's timeoutSeconds,
// so the server gives it a --timeout that fits unless the script set one.
test("adm prompt --wait through MCP waits only as long as the call may run", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const call = async (code) =>
    (await execute(replicas[0].url, session.access_token, code)).value;
  const created = await call('return await adm(["create","--json","waiter"])');
  assert.equal(created.exitCode, 0, created.stderr);
  const fitted = await call(
    'return await adm(["prompt","waiter","hi","--wait"],{timeoutSeconds:60})',
  );
  assert.equal(fitted.exitCode, 0, fitted.stderr);
  assert.equal(fitted.stdout, "waited 45000\n");
  const chosen = await call(
    'return await adm(["prompt","waiter","hi","--wait","--timeout","5s"])',
  );
  assert.equal(chosen.stdout, "waited 5000\n");
});

// ADM-188: a script can start an agent on a new conversation.
test("adm prompt --conversation clear through MCP reaches the agent", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const call = async (code) =>
    (await execute(replicas[0].url, session.access_token, code)).value;
  const created = await call('return await adm(["create","--json","fresh"])');
  assert.equal(created.exitCode, 0, created.stderr);
  const cleared = await call(
    'return await adm(["prompt","fresh","brief","--conversation","clear","--json"])',
  );
  assert.equal(cleared.exitCode, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).conversation, "clear");
  const shorthand = await call(
    'return await adm(["prompt","fresh","brief","--clear","--json"])',
  );
  assert.equal(shorthand.exitCode, 0, shorthand.stderr);
  assert.equal(JSON.parse(shorthand.stdout).conversation, "clear");
});

// ADM-131: an agent's own schedule, from the operator's terminal and through
// MCP: the real adm and lifecycle, a stand-in runner holding the schedule.
test("adm loops lists an agent's goals, loops and wakeup and stops them, from a terminal and through MCP", async (t) => {
  const cluster = await startCluster(t);
  const adm = (...args) => cluster.client(args, { env: { TZ: "UTC" } });
  const created = await adm("create", "--json", "busy", "--no-attach");
  assert.equal(created.code, 0, created.stderr);
  const { id } = JSON.parse(created.stdout);

  const none = await adm("loops", "list", "busy");
  assert.equal(none.stdout, "busy has no active goals, loops or wakeup\n");

  const at = Date.UTC(2027, 0, 2, 15, 4);
  const longPrompt = `look at every open ticket\n${"and its PR ".repeat(40)}`;
  const loop = (id, prompt, status = "active") => ({
    id,
    prompt,
    intervalMs: 3_600_000,
    nextAt: at,
    status,
  });
  const schedule = {
    goals: [
      { id: "goal-1", description: "ship it", status: "active", createdAt: 1 },
      { id: "goal-0", description: "old", status: "completed", createdAt: 0 },
    ],
    loops: [
      loop("loop-1", "check CI"),
      loop("loop-2", longPrompt),
      loop("loop-0", "gone", "cancelled"),
    ],
    wakeup: {
      id: "5b8f",
      prompt: "see if the review came",
      reason: "waiting on a review",
      at: at + 60_000,
      target: "claude",
      status: "pending",
    },
  };
  cluster.schedules.set(id, schedule);

  const listed = await adm("loops", "list", "busy");
  assert.equal(listed.code, 0, listed.stderr);
  const lines = listed.stdout.trimEnd().split("\n");
  assert.deepEqual(
    lines.map((line) => line.trim().split(/ {2,}/)).slice(0, 3),
    [
      ["KIND", "ID", "STATUS", "WHEN", "NEXT", "PROMPT"],
      ["goal", "goal-1", "active", "-", "-", "ship it"],
      [
        "loop",
        "loop-1",
        "active",
        "every 1h",
        "2027-01-02 15:04 UTC",
        "check CI",
      ],
    ],
  );
  assert.match(
    lines[3],
    /^loop +loop-2 .* look at every open ticket and its PR .*…$/,
  );
  assert.ok(lines[3].length <= 160, lines[3]);
  assert.deepEqual(
    lines.slice(4).map((line) => line.trim().split(/ {2,}/)),
    [
      [
        "wakeup",
        "wakeup",
        "pending",
        "wakeup",
        "2027-01-02 15:05 UTC",
        "see if the review came",
      ],
      ["reason: waiting on a review"],
      ["target: claude"],
      ["1 stopped; --all shows them, and adm loops resume starts a loop again"],
    ],
  );
  const everything = await adm("loops", "list", "busy", "--all");
  assert.match(everything.stdout, /goal-0 +completed +- +- +old/);
  assert.match(everything.stdout, /loop-0 +stopped +every 1h +- +gone/);
  const json = JSON.parse(
    (await adm("loops", "list", "busy", "--json")).stdout,
  );
  assert.deepEqual(
    json.map(({ kind, id }) => [kind, id]),
    [
      ["goal", "goal-1"],
      ["loop", "loop-1"],
      ["loop", "loop-2"],
      ["wakeup", "wakeup"],
    ],
  );
  assert.equal(json[2].prompt, longPrompt);

  // An ID that isn't active, a cancelled one included, changes nothing.
  for (const unknown of ["nope", "loop-0"]) {
    const refused = await adm("loops", "stop", "busy", unknown);
    assert.equal(refused.code, 1);
    assert.match(
      refused.stderr,
      new RegExp(
        `no active goal, loop or wakeup ${unknown}; it has: goal goal-1, loop loop-1, loop loop-2, wakeup`,
      ),
    );
  }
  // Neither does a stop that doesn't say what.
  assert.equal((await adm("loops", "stop", "busy")).code, 2);
  assert.deepEqual(cluster.scheduleChanges, []);

  // Through MCP, as Claude does it.
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const call = async (code) =>
    (await execute(replicas[0].url, session.access_token, code)).value;
  const seen = await call('return await adm(["loops","list","busy","--json"])');
  assert.equal(JSON.parse(seen.stdout).length, 4, seen.stderr);
  const one = await call('return await adm(["loops","stop","busy","loop-1"])');
  assert.equal(one.stdout, "Stopped loop loop-1\n", one.stderr);
  const wakeup = await call(
    'return await adm(["loops","stop","busy","wakeup"])',
  );
  assert.equal(wakeup.stdout, "Stopped the wakeup\n", wakeup.stderr);
  assert.deepEqual(cluster.scheduleChanges.splice(0), [
    ["loops", { id: "loop-1", status: "cancelled" }],
    ["wakeup", { stop: true }],
  ]);

  // The delivery that failed stays listed, with why, and can be stopped.
  schedule.wakeup = {
    ...json[3],
    status: "failed",
    error: "Claude Code is waiting on a question",
  };
  const failed = await adm("loops", "list", "busy");
  assert.match(failed.stdout, /wakeup +wakeup +failed +wakeup +- /);
  assert.match(failed.stdout, /error: Claude Code is waiting on a question/);

  const rest = await adm("loops", "stop", "busy", "--all");
  assert.equal(
    rest.stdout,
    "Stopped goal goal-1\nStopped loop loop-2\nStopped the wakeup\n",
    rest.stderr,
  );
  assert.deepEqual(cluster.scheduleChanges, [
    ["goals", { id: "goal-1", status: "cancelled" }],
    ["loops", { id: "loop-2", status: "cancelled" }],
    ["wakeup", { stop: true }],
  ]);
  const again = await adm("loops", "stop", "busy", "--all");
  assert.equal(again.stdout, "busy has nothing to stop\n");
  assert.equal(again.code, 0);
});

// ADM-202: a person sets, runs and pauses a bot's schedule, and sees every
// bot's in one list. What the bot does with it is in
// packages/runner/test/bot-loops.test.mjs.
test(
  "adm loops sets, runs, resumes and changes a bot's loop, and lists every bot",
  { timeout: 45000 },
  async (t) => {
    const cluster = await startCluster(t);
    const adm = (...args) => cluster.client(args, { env: { TZ: "UTC" } });
    const bots = {};
    for (const name of ["morning", "quiet"]) {
      const made = await adm("create", "--json", name, "--role", "bot");
      assert.equal(made.code, 0, made.stderr);
      bots[name] = JSON.parse(made.stdout).id;
      cluster.schedules.set(bots[name], { goals: [], loops: [], wakeup: null });
    }
    const changes = () => cluster.scheduleChanges.splice(0);

    const set = await adm(
      ...["loops", "set", "morning", "--daily", "07:00", "--new-chat"],
      "write the report",
    );
    assert.equal(set.code, 0, set.stderr);
    assert.equal(
      set.stdout,
      "Set loop new-1 (daily 07:00, new chat), next run 2027-01-02 15:04 UTC\n",
    );
    await adm("loops", "set", "morning", "--every", "90m", "look at the queue");
    assert.deepEqual(changes(), [
      ["loops", { prompt: "write the report", daily: "07:00", newChat: true }],
      ["loops", { prompt: "look at the queue", intervalMs: 5_400_000 }],
    ]);
    for (const args of [
      ["morning", "no time"],
      ["morning", "--daily", "07:00"],
      ["morning", "--daily", "07:00", "--every", "1h", "both"],
      ["morning", "--every", "soon", "no number"],
    ])
      assert.equal(
        (await adm("loops", "set", ...args)).code,
        2,
        args.join(" "),
      );

    await adm("loops", "run", "morning", "new-1");
    await adm("loops", "stop", "morning", "new-2");
    const resumed = await adm("loops", "resume", "morning", "new-2");
    assert.match(
      resumed.stdout,
      /^Resumed loop new-2 \(every 90m\), next run /,
    );
    await adm(
      ...["loops", "set", "morning", "--id", "new-1"],
      ...["--daily", "08:15", "--new-chat=false"],
    );
    assert.deepEqual(changes(), [
      ["loops", { id: "new-1", run: true }],
      ["loops", { id: "new-2", status: "cancelled" }],
      ["loops", { id: "new-2", status: "active" }],
      ["loops", { id: "new-1", daily: "08:15", newChat: false }],
    ]);

    const [first] = cluster.schedules.get(bots.morning).loops;
    first.lastAt = Date.UTC(2027, 0, 1, 8, 15);
    first.waitingFor = "an answer to the bot's question";
    const every = await adm("loops", "list");
    assert.equal(every.code, 0, every.stderr);
    assert.deepEqual(
      every.stdout
        .trimEnd()
        .split("\n")
        .map((line) => line.trim().split(/ {2,}/)),
      [
        ["BOT", "WHEN", "LAST", "NEXT", "STATUS", "PROMPT"],
        [
          ...["morning", "daily 08:15", "2027-01-01 08:15 UTC"],
          ...["2027-01-02 15:04 UTC", "active", "write the report"],
        ],
        ["waits for: an answer to the bot's question"],
        [
          ...["morning", "every 90m", "-"],
          ...["2027-01-02 15:04 UTC", "active", "look at the queue"],
        ],
        ["quiet", "-", "-", "-", "nothing scheduled"],
      ],
    );
    const json = JSON.parse((await adm("loops", "list", "--json")).stdout);
    assert.deepEqual(
      json.map(({ bot, loops }) => [bot, loops?.length]),
      [
        ["morning", 2],
        ["quiet", 0],
      ],
    );

    // ADM-387: a deleted loop is gone, a stopped one only hidden.
    await adm("loops", "stop", "morning", "new-1");
    const all = async () => (await adm("loops", "list", "--all")).stdout;
    assert.match(await all(), /stopped +write the report/);
    changes();
    const deleted = await adm("loops", "delete", "morning", "--id", "new-1");
    assert.equal(deleted.stdout, "Deleted loop new-1\n", deleted.stderr);
    assert.deepEqual(changes(), [["loops/delete", { id: "new-1" }]]);
    assert.doesNotMatch(await all(), /write the report/);
    assert.match(await all(), /look at the queue/);
    const again = await adm("loops", "delete", "morning", "--id", "new-1");
    assert.equal(again.code, 1);
    assert.match(again.stderr, /Loop not found/);
    assert.equal((await adm("loops", "delete", "morning")).code, 2);
  },
);

// TASK-245: screenshots and files come back as MCP content blocks, so Claude
// sees the picture or the file instead of base64 text, capped, and nothing
// is written on the server's disk.
test("screenshot() and attachFile() return MCP image and resource blocks, refuse oversized files and leave nothing on the server", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const created = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["create","--json","shots"])',
  );
  assert.equal(created.value.exitCode, 0, created.value.stderr);
  const screenshotsBefore = (await readdir(tmpdir())).filter((name) =>
    name.startsWith("adm-mcp-screenshot"),
  );

  const shot = await execute(
    replicas[0].url,
    session.access_token,
    'return await screenshot("shots", "http://localhost:3000/")',
  );
  assert.equal(shot.result.isError, undefined, JSON.stringify(shot.result));
  const images = shot.result.content.filter((block) => block.type === "image");
  assert.equal(images.length, 1, JSON.stringify(shot.result.content));
  assert.equal(images[0].mimeType, "image/png");
  assert.deepEqual(Buffer.from(images[0].data, "base64"), PNG);
  assert.deepEqual(shot.value, {
    url: "http://localhost:3000/",
    mimeType: "image/png",
    bytes: PNG.length,
  });

  const files = await mkdtemp(join(tmpdir(), "adm-mcp-files-"));
  t.after(() => rm(files, { recursive: true, force: true }));
  await writeFile(join(files, "notes.md"), "# Notes\nhello\n");
  await writeFile(join(files, "logo.png"), PNG);
  await writeFile(join(files, "big.log"), Buffer.alloc(5 * 1024 * 1024, 97));
  const attached = await execute(
    replicas[0].url,
    session.access_token,
    `await attachFile("shots", ${JSON.stringify(join(files, "notes.md"))});
     return await attachFile("shots", ${JSON.stringify(join(files, "logo.png"))})`,
  );
  assert.equal(
    attached.result.isError,
    undefined,
    JSON.stringify(attached.result),
  );
  const [resource] = attached.result.content.filter(
    (block) => block.type === "resource",
  );
  assert.equal(resource.resource.text, "# Notes\nhello\n");
  assert.equal(resource.resource.mimeType, "text/markdown");
  assert.equal(resource.resource.uri, `adm://shots${join(files, "notes.md")}`);
  const [logo] = attached.result.content.filter(
    (block) => block.type === "image",
  );
  assert.deepEqual(Buffer.from(logo.data, "base64"), PNG);
  assert.equal(attached.value.mimeType, "image/png");

  const big = await execute(
    replicas[0].url,
    session.access_token,
    `return await attachFile("shots", ${JSON.stringify(join(files, "big.log"))})`,
  );
  assert.equal(big.result.isError, true);
  assert.match(
    big.result.content[0].text,
    /big\.log is 5\.0 MiB; the external MCP returns files up to 4 MiB/,
  );
  assert.equal(
    big.result.content.filter((block) => block.type !== "text").length,
    0,
    "an oversized file is refused, not cut off",
  );
  const missing = await execute(
    replicas[0].url,
    session.access_token,
    'return await attachFile("shots", "/no/such/file")',
  );
  assert.equal(missing.result.isError, true);
  assert.match(
    missing.result.content[0].text,
    /\/no\/such\/file is not a regular file/,
  );

  // Nothing written on the server: not in its home, nor left in /tmp.
  const leftovers = (await readdir(tmpdir())).filter(
    (name) =>
      name.startsWith("adm-mcp-screenshot") &&
      !screenshotsBefore.includes(name),
  );
  assert.deepEqual(leftovers, []);
  const serverFiles = await readdir(join(cluster.root, "replica-1"), {
    recursive: true,
  }).catch(() => []);
  assert.ok(
    !serverFiles.some((name) => /\.(png|md|log)$/.test(name)),
    JSON.stringify(serverFiles),
  );
});

test("screenshot() and attachFile() refuse a workspace argument that is an adm option, and never start adm", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const before = await cluster.admRuns();
  for (const [call, option] of [
    ['screenshot("--kubectl=/bin/false", "http://x")', "--kubectl=/bin/false"],
    [
      'attachFile("--lifecycle-url=http://evil", "/etc/hostname")',
      "--lifecycle-url=http://evil",
    ],
    ['attachFile("-n", "/etc/hostname")', "-n"],
    ['screenshot("Not A Name", "http://x")', "Not A Name"],
  ]) {
    const refused = await execute(
      replicas[0].url,
      session.access_token,
      `return await ${call}`,
    );
    assert.equal(refused.result.isError, true, JSON.stringify(refused.result));
    assert.match(refused.result.content[0].text, /workspace name or ID/, call);
    assert.ok(
      refused.result.content[0].text.includes(JSON.stringify(option)),
      refused.result.content[0].text,
    );
  }
  assert.deepEqual(
    await cluster.admRuns(),
    before,
    "adm must never start for a refused workspace argument",
  );
});

test("an adm call that hangs is killed at its timeoutSeconds with its whole process tree and reported as a timeout", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const created = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["create","--json","sleepy"])',
  );
  assert.equal(created.value.exitCode, 0, created.value.stderr);
  const started = Date.now();
  const hung = await execute(
    replicas[0].url,
    session.access_token,
    'return await adm(["exec","sleepy","--","sleep","37.25"],{timeoutSeconds:2})',
  );
  assert.ok(Date.now() - started < 15_000);
  assert.equal(hung.value.timedOut, true);
  assert.equal(hung.value.exitCode, null);
  assert.match(hung.value.stderr, /killed after 2 seconds/);
  const { stdout } = await run("ps", ["-eo", "args"]);
  assert.doesNotMatch(stdout, /sleep 37\.25/);
});

test("wrong PKCE verifiers, unknown codes, expired approvals and redirects outside the allowlist all fail", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const origin = new URL(replicas[0].url).origin;

  for (const redirect of [
    "https://evil.example/callback",
    "http://example.com/callback",
    "https://claude.ai/api/mcp/auth_callback/extra",
  ]) {
    const refused = await register(origin, {
      client_name: "Mallory",
      redirect_uris: [redirect],
    });
    assert.equal(refused.status, 400, redirect);
    assert.equal(refused.body.error, "invalid_redirect_uri");
  }
  for (const loopback of [
    "http://localhost/callback",
    "http://127.0.0.1:43123/callback",
  ]) {
    const accepted = await register(origin, {
      client_name: "Claude Code",
      redirect_uris: [loopback],
    });
    assert.equal(accepted.status, 201, loopback);
  }

  const registered = await register(origin, {
    client_name: "Claude",
    redirect_uris: [claudeRedirect],
  });
  const clientId = registered.body.client_id;
  const { verifier, challenge } = pkce();
  const query = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: claudeRedirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
  };
  // A redirect the client did not register is refused at authorize too.
  const elsewhere = await authorize(origin, {
    ...query,
    redirect_uri: "https://evil.example/callback",
  });
  assert.equal(elsewhere.status, 400);
  assert.equal(elsewhere.code, undefined);
  const plain = await authorize(origin, {
    ...query,
    code_challenge_method: "plain",
  });
  assert.equal(plain.status, 400);

  // An unknown code approves nothing.
  const unknown = await cluster.client([
    "external-mcp",
    "approve",
    "ZZZZ-ZZZZ",
  ]);
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr, /no pending approval has code ZZZZ-ZZZZ/);

  // A wrong verifier cannot redeem an approved code.
  const page = await authorize(origin, query);
  const waiting = awaitApproval(origin, page.approval);
  assert.equal(
    (await cluster.client(["external-mcp", "approve", page.code.toLowerCase()]))
      .code,
    0,
  );
  const code = new URL((await waiting).redirect).searchParams.get("code");
  const wrong = await token(origin, {
    grant_type: "authorization_code",
    code,
    redirect_uri: claudeRedirect,
    client_id: clientId,
    code_verifier: pkce().verifier,
  });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "invalid_grant");
  // The code was spent on the failed attempt.
  const retried = await token(origin, {
    grant_type: "authorization_code",
    code,
    redirect_uri: claudeRedirect,
    client_id: clientId,
    code_verifier: verifier,
  });
  assert.equal(retried.body.error, "invalid_grant");
  const madeUp = await token(origin, {
    grant_type: "authorization_code",
    code: "made-up",
    redirect_uri: claudeRedirect,
    client_id: clientId,
    code_verifier: verifier,
  });
  assert.equal(madeUp.body.error, "invalid_grant");

  // An approval left for more than 10 minutes expires.
  const stale = await authorize(origin, query);
  const database = new DatabaseSync(cluster.database);
  database
    .prepare("UPDATE external_mcp_approvals SET expires_at=?1 WHERE id=?2")
    .run(Math.floor(Date.now() / 1000) - 1, stale.approval);
  database.close();
  const late = await cluster.client(["external-mcp", "approve", stale.code]);
  assert.notEqual(late.code, 0);
  assert.match(late.stderr, /expired/);
  const expired = await awaitApproval(origin, stale.approval);
  assert.equal(expired.httpStatus, 410);
  assert.equal(expired.status, "expired");
  assert.equal(expired.redirect, undefined);
});

test("a refresh rotates the token, and reusing an old refresh token revokes the whole grant", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const origin = new URL(replicas[0].url).origin;
  const session = await connect(cluster, origin);
  const refreshed = await token(origin, {
    grant_type: "refresh_token",
    refresh_token: session.refresh_token,
    client_id: session.clientId,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.notEqual(refreshed.body.refresh_token, session.refresh_token);
  assert.notEqual(refreshed.body.access_token, session.access_token);
  assert.equal(refreshed.body.expires_in, 3600);
  const fresh = await execute(
    replicas[0].url,
    refreshed.body.access_token,
    "return 1",
  );
  assert.equal(fresh.value, 1);

  const reused = await token(origin, {
    grant_type: "refresh_token",
    refresh_token: session.refresh_token,
    client_id: session.clientId,
  });
  assert.equal(reused.status, 400);
  assert.equal(reused.body.error, "invalid_grant");
  const revoked = await execute(
    replicas[0].url,
    refreshed.body.access_token,
    "return 1",
  );
  assert.equal(revoked.status, 401);
  const rotated = await token(origin, {
    grant_type: "refresh_token",
    refresh_token: refreshed.body.refresh_token,
    client_id: session.clientId,
  });
  assert.equal(rotated.body.error, "invalid_grant");
});

test("adm external-mcp revoke cuts a client off at its next call", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  assert.equal(
    (await execute(replicas[0].url, session.access_token, "return 2")).value,
    2,
  );
  const clients = await cluster.client(["external-mcp", "clients", "--json"]);
  const [grant] = JSON.parse(clients.stdout);
  const revoked = await cluster.client(["external-mcp", "revoke", grant.id]);
  assert.equal(revoked.code, 0, revoked.stderr);
  const after = await execute(
    replicas[0].url,
    session.access_token,
    "return 2",
  );
  assert.equal(after.status, 401);
  const listed = await cluster.client(["external-mcp", "clients", "--json"]);
  assert.deepEqual(JSON.parse(listed.stdout), []);
});

test("scripts run sandboxed: no fetch, no process, only adm()", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const session = await connect(cluster, new URL(replicas[0].url).origin);
  const tools = await mcp(replicas[0].url, session.access_token, "tools/list");
  const [tool] = tools.body.result.tools;
  assert.equal(tool.name, "execute");
  assert.match(tool.description, /declare function adm\(/);
  assert.match(tool.description, /no TTY/);
  assert.match(tool.description, /adm help <command>/);
  assert.match(tool.description, /--json/);
  for (const code of [
    'return await fetch("http://127.0.0.1/")',
    "return process.env",
    'return require("child_process")',
  ]) {
    const result = await execute(replicas[0].url, session.access_token, code);
    assert.equal(result.result.isError, true, code);
    assert.match(result.result.content[0].text, /is not defined/, code);
  }
});

test("register, authorize and token are rate limited per client address", async (t) => {
  const cluster = await startCluster(t);
  const { replicas } = await cluster.startServers();
  const origin = new URL(replicas[0].url).origin;
  const statuses = [];
  for (let index = 0; index < 11; index++)
    statuses.push(
      (
        await register(
          origin,
          { client_name: "Claude", redirect_uris: [claudeRedirect] },
          { "cf-connecting-ip": "203.0.113.9" },
        )
      ).status,
    );
  assert.deepEqual(statuses, [...Array(10).fill(201), 429]);
  // Another address is not affected.
  const other = await register(
    origin,
    { client_name: "Claude", redirect_uris: [claudeRedirect] },
    { "cf-connecting-ip": "203.0.113.10" },
  );
  assert.equal(other.status, 201);
});
