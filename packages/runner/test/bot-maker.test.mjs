// Bots that a service makes with a bot maker's key (ADM-386): real Pi and real
// Claude Code read their first message and use the one connector that only
// they have, also after a restart of the lifecycle and the runner. And its
// token never goes along when the connector's server sends them elsewhere.
// Real lifecycle and runner; the cluster, the model logins, Anthropic and the
// connector's server are fakes. What the key can't do is in
// tests/lifecycle/bot_maker.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { startCluster } from "../../external-mcp/test/fixture.mjs";
import { until } from "./claude-pod.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import { fauxTurn, startRunner } from "./http-fixture.mjs";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const botMcp = new URL("../src/bot-mcp.ts", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });
const POD_UID = "8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a";
const PREFIX = "https://bots.example.com/mcp/";
const madeUp = (what) => createHash("sha256").update(what).digest("hex");

const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};

/** The service's MCP server: one tool, for whoever has the token. */
function mcpServer(token) {
  const calls = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const json = (status, value) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (server.redirectTo)
      return response.writeHead(307, { location: server.redirectTo }).end();
    if (!request.url.startsWith("/mcp/")) return json(404, {});
    if (request.headers.authorization !== `Bearer ${token}`)
      return json(401, { error: "invalid_token" });
    if (request.method !== "POST") return response.writeHead(405).end();
    const { id, method, params } = JSON.parse(raw);
    if (id === undefined) return response.writeHead(202).end();
    const reply = (result) => json(200, { jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return reply({
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "recipes", version: "1" },
      });
    if (method === "tools/list")
      return reply({
        tools: [
          {
            name: "lookup",
            description: "Look up a recipe",
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
        ],
      });
    if (method === "tools/call") {
      calls.push(params.arguments.query);
      return reply({ content: [{ type: "text", text: "with garlic" }] });
    }
    json(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } });
  });
  return { server, calls };
}

/** An installation whose service has a key, and one bot that it makes. */
async function madeBot(t, harness, firstPrompt) {
  const holder = { servers: [] };
  const directory = await mkdtemp(join(tmpdir(), "adm-bot-maker-"));
  const env = {
    PATH: `${imageDir}:${process.env.PATH}`,
    HOME: join(directory, "home"),
    TMUX_TMPDIR: join(directory, "tmux"),
  };
  t.after(async () => {
    if (!t.passed)
      console.log(
        `runner:\n${holder.runner?.errors}\nlifecycle:\n${holder.cluster?.lifecycleLog.stderr}`,
      );
    await run("tmux", ["kill-server"], { env }).catch(() => {});
    await holder.runner?.stop();
    for (const server of holder.servers) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await rm(directory, { recursive: true, maxRetries: 10 });
  });
  await mkdir(env.HOME);
  await mkdir(env.TMUX_TMPDIR);
  const model = startTuiFake();
  // The installation's model logins.
  const logins = createServer((request, response) => {
    request.resume();
    const answers = {
      "/v1/provider-auth/providers": ["claude", "openai"].map((provider) => ({
        provider,
        status: "authenticated",
      })),
      "/v1/provider-auth/catalog": { openai: { models: ["some-model"] } },
      "/v1/runtime/claude/credentials": {
        accessToken: "fake-access",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference"],
        subscriptionType: "max",
        oauthAccount: { accountUuid: "account", organizationUuid: "org" },
      },
    };
    const answer = answers[request.url];
    response
      .writeHead(answer ? 200 : 404, { "content-type": "application/json" })
      .end(JSON.stringify(answer ?? {}));
  });
  const token = madeUp(`connector ${harness}`);
  const site = mcpServer(token);
  holder.servers.push(model.server, logins, site.server);
  const modelPort = await listen(model.server);
  const loginsPort = await listen(logins);
  const sitePort = await listen(site.server);
  const lifecyclePort = await unusedFixedPort();
  const runtimePort = await unusedFixedPort();
  const lifecycleUrl = `http://127.0.0.1:${lifecyclePort}`;
  const image = (name) => `ghcr.io/example/${name}:v1`;
  const cluster = (holder.cluster = await startCluster(t, {
    lifecycleEnv: {
      ADM_PROVIDER_AUTH_URL: `http://127.0.0.1:${loginsPort}`,
      ADM_CODE_IMAGE: image("adm-code"),
      ADM_BOT_IMAGE: image("adm-bot"),
      ADM_WORKSPACE_IMAGE: image("adm-workspace"),
      ADM_REPOSITORIES_IMAGE: image("adm-repositories"),
    },
    lifecyclePort,
    runtimeStatusPort: runtimePort,
  }));

  const made = await cluster.client([
    ...["bot-maker-key", "create", "bots", "--connector-url", PREFIX],
  ]);
  assert.equal(made.code, 0, made.stderr);
  const makerKey = made.stdout.trim();
  const botKey = `admbot_${madeUp(`key ${harness}`)}`;
  const ask = async (key, method, path, body) => {
    const response = await fetch(lifecycleUrl + path, {
      method,
      headers: { authorization: `Bearer ${key}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  // The Pod comes up once the test has started its runner.
  const podWaits = join(cluster.root, "hold-wait");
  await writeFile(podWaits, "");
  const created = await ask(makerKey, "POST", "/v1/bot-maker/bots", {
    requestId: "first",
    name: "recipes",
    harness,
    model: harness === "claude" ? "sonnet" : "openai/some-model",
    timezone: "Europe/Paris",
    prompt: firstPrompt,
    botKey,
    connector: { url: `${PREFIX}recipes`, token },
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const { id } = created.body;
  // The creation refuses a stored bot that differs from the one asked for.
  await until(
    () => existsSync(join(cluster.root, "waiting")),
    "the creation waits for the Pod",
  );
  // No test can listen at the service's https address: its server is here.
  const { stdout } = await run("python3", [
    "-c",
    `import json,sqlite3,sys
db=sqlite3.connect(sys.argv[1],timeout=10); db.execute('BEGIN IMMEDIATE')
bot=json.loads(db.execute('SELECT spec FROM workspaces WHERE id=?',(sys.argv[2],)).fetchone()[0])
assert bot['own_connector']['url']=='${PREFIX}recipes'
bot['own_connector']['url']=sys.argv[3]
db.execute('UPDATE workspaces SET spec=? WHERE id=?',(json.dumps(bot),sys.argv[2])); db.commit()
print(bot['namespace'])`,
    ...[cluster.database, id, `http://127.0.0.1:${sitePort}/mcp/recipes`],
  ]);
  const namespace = stdout.trim();

  const tokenFile = join(directory, "token");
  const workspaceConfig = join(directory, "workspace.json");
  const state = join(directory, "claude");
  await mkdir(state);
  // The lifecycle starts a new agent's Claude in its Pod; here its boot does.
  await writeFile(join(state, "enabled"), "");
  await writeFile(tokenFile, `pod-of:${namespace}\n`, { mode: 0o600 });
  await writeFile(
    workspaceConfig,
    JSON.stringify({
      id,
      name: "recipes",
      role: "bot",
      environment: "pod",
      localRoot: directory,
      cwd: env.HOME,
      noControl: true,
      onboarding: false,
      model: { provider: "faux", id: "faux-1" },
      ...(harness === "claude" ? { harness } : {}),
    }),
  );
  Object.assign(env, {
    ADM_LIFECYCLE_URL: lifecycleUrl,
    ADM_LIFECYCLE_TOKEN_FILE: tokenFile,
    ADM_WORKSPACE_CONFIG: workspaceConfig,
    ADM_RUNTIME_PORT: String(runtimePort),
    ADM_CLAUDE_STATE: state,
    ADM_BOT_MCP: botMcp,
    ADM_CONNECTOR_CHECK_INTERVAL_MS: "0",
    ADM_GIT_IDENTITY_FILE: join(directory, "gitconfig"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
  const podStarts = async () => {
    holder.runner = await startRunner(join(directory, "state"), env, {
      port: runtimePort,
      tokenFile,
      workspaceConfigFile: workspaceConfig,
      lifecycleUrl,
      podUid: POD_UID,
      ...(harness === "claude"
        ? { afterLeaseCommand: join(imageDir, "adm-after-lease") }
        : {}),
    });
  };
  const podDies = async () => {
    await run("tmux", ["kill-server"], { env }).catch(() => {});
    await holder.runner.stop();
  };
  await podStarts();
  await rm(podWaits);
  return {
    cluster,
    site,
    env,
    token,
    model,
    podStarts,
    podDies,
    listed: async () =>
      (await ask(makerKey, "GET", "/v1/bot-maker/bots")).body.bots[0],
    makerKey,
    ask,
    id,
    send: async (requestId, text) => {
      const sent = await ask(botKey, "POST", "/v1/bot-key/messages", {
        requestId,
        text,
      });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
    },
    /** What the service reads once the bot's turn on it is over. */
    answerTo: (requestId) =>
      until(
        async () => {
          const { body } = await ask(
            botKey,
            "GET",
            `/v1/bot-key/messages/${requestId}`,
          );
          assert.notEqual(body.turn?.state, "failed", JSON.stringify(body));
          return body.turn?.state === "finished" && body.turn;
        },
        `the turn of ${requestId}`,
        45_000,
      ),
  };
}

const harnesses = {
  pi: {
    prompt: (query) =>
      fauxTurn("Done.", [
        { tool: "mcp_bots_lookup", args: { query } },
        { tool: "sendMessage", args: { text: `Looked up ${query}.` } },
      ]),
    answer: (query) => `Looked up ${query}.`,
  },
  claude: {
    prompt: (query) => `CALL:mcp__bots__lookup ${JSON.stringify({ query })}`,
    answer: () => /ECHO/,
  },
};

describe(
  "a bot that a service made with a bot maker's key",
  { skip, concurrency: 4 },
  () => {
    for (const [harness, { prompt, answer }] of Object.entries(harnesses)) {
      test(
        `${harness} reads its first message and uses its connector, also after a restart`,
        { timeout: 150_000 },
        async (t) => {
          const bot = await madeBot(t, harness, prompt("aioli"));
          const first = await bot.answerTo("first");
          assert.deepEqual(first.requestIds, ["first"]);
          const expected = answer("aioli");
          if (typeof expected === "string") assert.equal(first.text, expected);
          else assert.match(first.text, expected);
          assert.deepEqual(bot.site.calls, ["aioli"]);
          await until(
            async () => (await bot.listed()).status === "idle",
            "the service sees it idle",
          );

          await bot.podDies();
          await bot.cluster.restartLifecycle();
          await bot.podStarts();
          await until(
            async () => (await bot.listed()).status === "idle",
            "the bot is back",
            60_000,
          );
          await bot.send("second", prompt("pesto"));
          await bot.answerTo("second");
          assert.deepEqual(bot.site.calls, ["aioli", "pesto"]);

          const gone = `/v1/bot-maker/bots/${bot.id}`;
          assert.equal(
            (await bot.ask(bot.makerKey, "DELETE", gone)).status,
            202,
          );
          await until(
            async () =>
              (await bot.ask(bot.makerKey, "DELETE", gone)).body.status ===
              "deleted",
            "the bot is deleted",
          );
        },
      );

      test(
        `${harness} never sends the connector's token where its server redirects to`,
        { timeout: 150_000 },
        async (t) => {
          const seen = [];
          const elsewhere = createServer((request, response) => {
            request.resume();
            seen.push(request.headers.authorization ?? null);
            response.writeHead(404).end();
          });
          t.after(() => {
            elsewhere.closeAllConnections();
            elsewhere.close();
          });
          const port = await listen(elsewhere);
          const bot = await madeBot(t, harness, "Say hello.");
          await bot.answerTo("first");
          await bot.podDies();
          bot.site.server.redirectTo = `http://localhost:${port}/mcp/recipes`;
          await bot.podStarts();
          await until(
            async () => (await bot.listed()).status === "idle",
            "the bot is back",
            60_000,
          );
          await bot.send("second", "Say hello again.");
          await bot.answerTo("second");
          console.log(
            `${harness}: requests after the redirect: ${seen.length}`,
          );
          assert.ok(
            seen.every((sent) => !sent?.includes(bot.token)),
            "the token went to another server",
          );
        },
      );
    }
  },
);
