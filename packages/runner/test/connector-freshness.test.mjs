// ADM-177: Pi and Claude Code agents hear about the installation's MCP
// connectors on one cadence: checked on the way into a turn, at most once per
// CONNECTOR_CHECK_INTERVAL_MS. Real connector authority, runners, adm-claude
// and claude; the fake lifecycle, OAuth MCP servers and Anthropic API.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { CONNECTOR_CHECK_INTERVAL_MS } from "../src/connectors.ts";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { claudePod } from "./claude-pod.mjs";
import { signInConnector, startMcpOAuthServer } from "./mcp-oauth-fixture.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

const signedOutLine =
  "- linear: unavailable. MCP connector linear needs sign-in: run adm mcp login linear";

/** The authority, its two connector servers and the lifecycle in front. */
async function startInstallation(holder, directory) {
  holder.linear = await startMcpOAuthServer();
  holder.github = await startMcpOAuthServer();
  holder.authority = await createProviderAuthAuthority({
    authPath: join(directory, "authority", "auth.json"),
  });
  await new Promise((resolve) =>
    holder.authority.server.listen(0, "127.0.0.1", resolve),
  );
  const url = `http://127.0.0.1:${holder.authority.server.address().port}`;
  holder.lifecycle = await startPodLifecycle({ authorityUrl: url });
  const admin = async (path, body) => {
    const response = await fetch(`${url}/v1/connectors${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    assert.ok(response.ok, `${path}: ${response.status}`);
  };
  const signIn = (name) => signInConnector(url, holder[name], name);
  const add = async (name) => {
    await admin("", { name, url: holder[name].url });
    await signIn(name);
  };
  await add("linear");
  return { add, signIn, signOut: (name) => admin(`/${name}/logout`) };
}

async function stopInstallation(holder) {
  await holder.lifecycle?.close();
  await holder.authority?.close();
  await holder.linear?.close();
  await holder.github?.close();
  if (holder.directory)
    await rm(holder.directory, { recursive: true, maxRetries: 10 });
}

/** A Pi agent's connector section and tools, as its next request has them. */
function piReader(runner) {
  let seq = 0;
  let turns = 0;
  return async () => {
    const accepted = await runner.request("/input", "POST", {
      message: "/faux-inspect-system-prompt",
      requestId: `inspect-${++turns}`,
    });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const event = await runner.event(
      (event) =>
        event.kind === "assistant" && event.data.text.includes('"sections"'),
      seq,
    );
    seq = event.seq;
    return Object.values(JSON.parse(event.data.text).at(-1).content).join("\n");
  };
}

test(
  "a signed-out and an added connector reach the next Pi and Claude turn within the interval, with one check for two turns",
  { skip, timeout: 180000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.claude?.stop();
      await holder.pi?.stop();
      await holder.claudeRunner?.stop();
      for (const server of [holder.front, holder.api?.server])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      await stopInstallation(holder);
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-connector-freshness-"),
    ));
    const { add, signOut } = await startInstallation(holder, directory);
    const { lifecycle } = holder;
    // The real interval, as in a Pod.
    holder.pi = await startPodRunner(directory, lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
    });
    const claudeRoot = join(directory, "claude-pod");
    const claudeState = join(claudeRoot, "state");
    const checkout = join(claudeRoot, "checkout");
    await mkdir(checkout, { recursive: true });
    holder.claudeRunner = await startPodRunner(directory, lifecycle, {
      id: "claude",
      name: "claude",
      role: "coding",
      harness: "claude",
      cwd: checkout,
      env: {
        ADM_CLAUDE_STATE: claudeState,
        TMUX_TMPDIR: join(claudeRoot, "tmux"),
      },
    });
    holder.api = startTuiFake();
    await new Promise((resolve) =>
      holder.api.server.listen(0, "127.0.0.1", resolve),
    );
    // Claude's login; everything else is the Pod lifecycle fixture's.
    holder.front = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const headers = { "content-type": "application/json" };
      if (request.url === "/v1/runtime/claude/credentials")
        return response.writeHead(200, headers).end(
          JSON.stringify({
            accessToken: "sk-ant-oat01-fixture",
            expiresAt: Date.now() + 8 * 3600_000,
            scopes: [
              "user:inference",
              "user:profile",
              "user:sessions:claude_code",
            ],
            subscriptionType: "max",
            oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
          }),
        );
      const upstream = await fetch(lifecycle.url + request.url, {
        method: request.method,
        headers: { ...headers, authorization: request.headers.authorization },
        ...(body ? { body } : {}),
      });
      response.writeHead(upstream.status, headers).end(await upstream.text());
    }).listen(0, "127.0.0.1");
    await once(holder.front, "listening");
    const claude = (holder.claude = await claudePod({
      root: claudeRoot,
      apiPort: holder.api.server.address().port,
      env: {
        ADM_LIFECYCLE_URL: `http://127.0.0.1:${holder.front.address().port}`,
        ADM_LIFECYCLE_TOKEN_FILE: holder.claudeRunner.tokenFile,
        ADM_WORKSPACE_CONFIG: holder.claudeRunner.workspaceConfig,
        ADM_CLAUDE_STATE: claudeState,
        ADM_RUNTIME_PORT: new URL(holder.claudeRunner.url).port,
      },
    }));
    const piTurn = piReader(holder.pi);
    const claudeTurn = async (text) => {
      await claude.prompt(text);
      const request = await claude.requestWith(text, text);
      await claude.idle();
      return request;
    };
    const checks = (sourceId) =>
      lifecycle.connectorRequests.filter(
        (request) =>
          request.sourceId === sourceId && request.path.endsWith("/catalog"),
      ).length;

    // Signed in: each harness is told, with its own tool names.
    assert.match(
      await piTurn(),
      /- linear: connected; its tools are named mcp_linear_\*/,
    );
    await claude.admClaude(["start", "--task"], "FIRST JOB");
    assert.match(
      await claude.requestWith("FIRST JOB", "the first prompt"),
      /- linear: signed in; its tools are named mcp__linear__\*/,
    );
    await claude.idle();

    await signOut("linear");
    await add("github");
    // Only the interval passing makes a turn check again; no timer does.
    const before = { pi: checks("pi"), claude: checks("claude") };
    await new Promise((resolve) =>
      setTimeout(resolve, CONNECTOR_CHECK_INTERVAL_MS + 100),
    );
    assert.deepEqual(
      { pi: checks("pi"), claude: checks("claude") },
      before,
      "nothing checks between turns",
    );

    const [pi, second] = await Promise.all([
      piTurn(),
      claudeTurn("SECOND JOB"),
    ]);
    for (const [name, text] of [
      ["Pi", pi],
      ["Claude", second],
    ])
      assert.ok(
        text.split("\n").includes(signedOutLine),
        `${name} is told linear is signed out: ${text.slice(-2000)}`,
      );
    assert.match(pi, /- github: connected; its tools are named mcp_github_\*/);
    // Claude Code only reads its servers at start: the note says so.
    assert.match(
      second,
      /- github: signed in, but added or changed after this Claude Code started: its tools \(mcp__github__\*\) load only when Claude Code restarts/,
    );
    assert.match(second, /ask the user for one: `adm claude`, then `\/exit`/);

    // A second turn inside the interval makes no check of its own.
    await Promise.all([piTurn(), claudeTurn("THIRD JOB")]);
    assert.deepEqual(
      { pi: checks("pi"), claude: checks("claude") },
      { pi: before.pi + 1, claude: before.claude + 1 },
      "two turns, one check",
    );

    // Nobody restarted Claude; once someone does, it has the new connector.
    await claude.restart();
    await claude.idle();
    assert.match(
      await claudeTurn("FOURTH JOB"),
      /- github: signed in; its tools are named mcp__github__\*/,
    );
    assert.ok(
      lifecycle.connectorRequests.some(
        ({ sourceId, path }) =>
          sourceId === "claude" && path.endsWith("/token"),
      ),
      "the restarted Claude connects it",
    );

    // No connector token in a prompt, a transcript, a log or a file. Claude is
    // stopped first: it replaces its files while it runs.
    await claude.stop();
    holder.claude = undefined;
    const files = await readdir(directory, {
      recursive: true,
      withFileTypes: true,
    });
    const kept = [
      ...claude.bodies,
      holder.pi.errors,
      holder.claudeRunner.errors,
    ];
    for (const entry of files)
      if (entry.isFile() && !entry.parentPath.includes("/authority"))
        kept.push(await readFile(join(entry.parentPath, entry.name), "latin1"));
    const tokens = [
      ...holder.linear.issuedTokens,
      ...holder.github.issuedTokens,
    ];
    assert.ok(tokens.length > 0);
    for (const [index, token] of tokens.entries())
      assert.ok(
        !kept.some((text) => text.includes(token)),
        `connector token ${index} was written somewhere`,
      );
  },
);

test(
  "a lifecycle that fails or hangs neither fails nor holds up a turn, and the agent keeps what it knew",
  { timeout: 90000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      holder.release?.();
      await holder.pi?.stop();
      await holder.bot?.stop();
      await stopInstallation(holder);
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-connector-outage-"),
    ));
    const { signOut } = await startInstallation(holder, directory);
    // Every turn checks, so every turn meets the outage.
    const env = { ADM_CONNECTOR_CHECK_INTERVAL_MS: "0" };
    holder.pi = await startPodRunner(directory, holder.lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
      env,
    });
    // A Claude bot's runner: bots get the same note.
    holder.bot = await startPodRunner(directory, holder.lifecycle, {
      id: "bot",
      name: "bot",
      role: "bot",
      harness: "claude",
      model: false,
      env: { ...env, ADM_CLAUDE_STATE: join(directory, "bot-claude") },
    });
    const piTurn = piReader(holder.pi);
    const note = async () => {
      const answer = await holder.bot.request("/notes");
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body.notes["mcp-connectors"];
    };
    const known = await note();
    assert.match(known, /- linear: signed in/);

    holder.lifecycle.failConnectors = true;
    assert.match(await piTurn(), /- linear: connected/);
    assert.equal(await note(), known);
    assert.match(
      holder.bot.errors,
      /"connectors_unavailable".*connectors are down/,
    );
    holder.lifecycle.failConnectors = false;

    await signOut("linear");
    holder.lifecycle.holdConnectors = new Promise((resolve) => {
      holder.release = resolve;
    });
    const started = performance.now();
    const [pi, held] = await Promise.all([piTurn(), note()]);
    // The check waits 5 s; the lifecycle request itself gives up after 15 s.
    const seconds = (performance.now() - started) / 1000;
    assert.ok(seconds < 12, `the turns waited ${seconds} s`);
    assert.match(pi, /- linear: connected/);
    assert.equal(held, known);

    // The lifecycle is back: the next turns are told.
    holder.lifecycle.holdConnectors = undefined;
    holder.release();
    assert.ok((await piTurn()).includes(signedOutLine));
    assert.ok((await note()).includes(signedOutLine));
  },
);

test(
  "a slow connector server keeps its connector in the turn, and a sign-out shows at once",
  { timeout: 90000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      holder.release?.();
      await holder.pi?.stop();
      await stopInstallation(holder);
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-connector-slow-"),
    ));
    const { add, signIn, signOut } = await startInstallation(holder, directory);
    await add("github");
    holder.pi = await startPodRunner(directory, holder.lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
      env: { ADM_CONNECTOR_CHECK_INTERVAL_MS: "0" },
    });
    const piTurn = piReader(holder.pi);
    const tools = async () =>
      (await holder.pi.request()).body.tools.filter((name) =>
        name.startsWith("mcp_"),
      );
    assert.match(await piTurn(), /- linear: connected/);

    // Signed in again, so its session is opened anew, which the server holds.
    await signIn("linear");
    holder.linear.holdSessions = new Promise((resolve) => {
      holder.release = resolve;
    });
    await signOut("github");
    const during = await piTurn();
    assert.match(during, /- linear: connected/);
    assert.match(during, /- github: unavailable\..*needs sign-in/);
    assert.deepEqual(await tools(), ["mcp_linear_lookup", "mcp_linear_hang"]);
    // The session from before still serves its calls.
    await holder.pi.request("/input", "POST", {
      message: `/faux ${JSON.stringify({ calls: [{ tool: "mcp_linear_lookup", args: { query: "meanwhile" } }] })}`,
      requestId: "lookup-meanwhile",
    });
    const looked = await holder.pi.event(
      (event) =>
        event.kind === "tool" &&
        event.data.name === "mcp_linear_lookup" &&
        event.data.text.includes("issue meanwhile"),
    );
    assert.equal(looked.data.isError, false);

    // Signed out while its new session is still being opened.
    await signOut("linear");
    const started = performance.now();
    assert.ok((await piTurn()).includes(signedOutLine));
    const seconds = (performance.now() - started) / 1000;
    assert.ok(seconds < 4, `the turn waited ${seconds} s`);
    assert.deepEqual(await tools(), []);

    // The held session is answered at last: it doesn't bring the tools back.
    holder.linear.holdSessions = undefined;
    holder.release();
    assert.ok((await piTurn()).includes(signedOutLine));
    assert.deepEqual(await tools(), []);

    await signIn("linear");
    assert.match(await piTurn(), /- linear: connected/);
    assert.equal((await tools()).length, 2);
  },
);

test(
  "one failed fetch on a normal connector leaves its session up for the next call in the same turn",
  { timeout: 60000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.pi?.stop();
      await stopInstallation(holder);
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-connector-hiccup-"),
    ));
    await startInstallation(holder, directory);
    holder.pi = await startPodRunner(directory, holder.lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
    });

    holder.linear.dropNextCall = true;
    await holder.pi.request("/input", "POST", {
      message: `/faux ${JSON.stringify({
        calls: [
          { tool: "mcp_linear_lookup", args: { query: "hiccup" } },
          { tool: "mcp_linear_lookup", args: { query: "recovered" } },
        ],
        answer: "Both calls done.",
      })}`,
      requestId: "hiccup-turn",
    });
    const first = await holder.pi.event(
      (event) =>
        event.kind === "tool" && event.data.name === "mcp_linear_lookup",
    );
    assert.equal(first.data.isError, true, first.data.text);
    const second = await holder.pi.event(
      (event) =>
        event.kind === "tool" &&
        event.data.name === "mcp_linear_lookup" &&
        event.seq > first.seq,
      first.seq,
    );
    assert.equal(second.data.isError, false, second.data.text);
    assert.match(second.data.text, /issue recovered: fixture backlog item/);
    const status = (await holder.pi.request()).body.connectors.find(
      (connector) => connector.name === "linear",
    );
    assert.equal(status?.status, "connected", JSON.stringify(status));
  },
);
