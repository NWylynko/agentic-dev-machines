// A bot's browser tools reach a Playwright MCP server on another machine
// (ADM-403): `adm-browser-mcp OUTPUT_DIR --serve PORT HOST` over Streamable
// HTTP, reached directly by Pi's WorkspaceBrowser and through
// `browser-bridge.ts` by a Claude bot.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, globSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { promisify } from "node:util";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { startFakeAnthropic } from "../../../image/fake-anthropic.mjs";
import {
  BOT_BROWSER_CLAUDE_NOTE,
  BOT_BROWSER_PI_NOTE,
} from "../src/browser.ts";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { unusedFixedPort } from "./fixed-port.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const runFile = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const launcher = new URL("../../../image/adm-browser-mcp", import.meta.url)
  .pathname;
const bridgeSource = new URL("../src/browser-bridge.ts", import.meta.url)
  .pathname;
const mcpCli = new URL(
  "../../../node_modules/@playwright/mcp/cli.js",
  import.meta.url,
).pathname;
const chromium =
  process.env.ADM_BROWSER_CHROMIUM ??
  spawnSync("which", ["chromium"], { encoding: "utf8" }).stdout.trim();
const executable = existsSync(chromium)
  ? chromium
  : globSync(
      join(homedir(), ".cache/ms-playwright/chromium-*/chrome-linux64/chrome"),
    ).at(-1);
const skipBrowser =
  !existsSync(mcpCli) || !executable
    ? "no chromium (set ADM_BROWSER_CHROMIUM) or no @playwright/mcp (npm ci) on this host"
    : false;
const { skip: noClaude } = await claudeUnderTest();
const skipClaudeBrowser = noClaude || skipBrowser;

const plan = (calls, answer = "Browser step complete.") =>
  `/faux ${JSON.stringify({ calls, answer })}`;

/** Start `adm-browser-mcp OUTPUT_DIR --serve PORT HOST` and wait until listening. */
async function startBrowserServer(outputDir, port, host = "127.0.0.1") {
  const child = spawn(launcher, [outputDir, "--serve", String(port), host], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: outputDir,
      ADM_PLAYWRIGHT_MCP_CLI: mcpCli,
      ADM_BROWSER_CHROMIUM: executable,
    },
  });
  let output = "";
  const ready = new Promise((resolve, reject) => {
    const onData = (chunk) => {
      output += chunk;
      if (output.includes("Listening on")) resolve();
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code, signal) =>
      reject(
        new Error(
          `adm-browser-mcp --serve exited (${code ?? signal}): ${output}`,
        ),
      ),
    );
  });
  await ready;
  return {
    child,
    get output() {
      return output;
    },
    async stop(signal = "SIGKILL") {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill(signal);
      await exited;
    },
  };
}

/** Raw HTTP request with an explicit Host header (fetch forbids setting Host). */
function rawHttp(port, hostHeader, path = "/mcp") {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1", () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
      );
    });
    let response = "";
    socket.on("data", (chunk) => (response += chunk));
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

/** Drive a stdio MCP server (browser-bridge.ts or its esbuild bundle). */
function startBridge(scriptPath, env) {
  const child = spawn(process.execPath, [scriptPath], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const replies = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    replies.get(message.id)?.(message);
  });
  let next = 0;
  const exited = new Promise((_, reject) =>
    child.on("exit", (code, signal) =>
      reject(new Error(`browser-bridge exited (${code ?? signal}): ${stderr}`)),
    ),
  );
  exited.catch(() => {});
  return {
    child,
    get stderr() {
      return stderr;
    },
    rpc(method, params) {
      const id = ++next;
      const reply = Promise.race([
        new Promise((resolve) => replies.set(id, resolve)),
        exited,
      ]);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
      return reply;
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, "exit");
      child.stdin.end();
      child.kill("SIGTERM");
      await done;
    },
  };
}

test("the bot browser note differs between Claude and Pi only in the tools prefix", () => {
  assert.equal(
    BOT_BROWSER_CLAUDE_NOTE.replace("`mcp__browser__*`", "`browser_*`"),
    BOT_BROWSER_PI_NOTE,
  );
  assert.match(BOT_BROWSER_CLAUDE_NOTE, /`mcp__browser__\*`/);
  assert.match(BOT_BROWSER_PI_NOTE, /`browser_\*`/);
  assert.match(BOT_BROWSER_PI_NOTE, /`browser_snapshot`/);
});

test(
  "browser-bridge bundle lists tools without a server, passes images unchanged, and never retries on refused, reset or 404",
  { timeout: 60000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-browser-bridge-"));
    // ESM resolves packages by walking up from the bundle, as /opt/adm/browser-bridge.mjs
    // sits beside /opt/adm/node_modules in the image.
    await symlink(
      new URL("../../../node_modules", import.meta.url).pathname,
      join(directory, "node_modules"),
    );
    const bundle = join(directory, "browser-bridge.mjs");
    // Build with the Dockerfile's own esbuild command so browser-tools.json
    // must be inlined in the bundle.
    await runFile(
      new URL("../../../node_modules/.bin/esbuild", import.meta.url).pathname,
      [
        bridgeSource,
        "--bundle",
        "--platform=node",
        "--format=esm",
        "--packages=external",
        `--outfile=${bundle}`,
      ],
      { cwd: new URL("../../..", import.meta.url).pathname },
    );

    const port = await unusedFixedPort();
    const workspace = join(directory, "workspace.json");
    await writeFile(
      workspace,
      JSON.stringify({
        id: "bot-1",
        name: "browser-bot",
        role: "bot",
        environment: "pod",
        browserUrl: `http://127.0.0.1:${port}/mcp`,
      }),
    );

    let mode = "ok";
    let initializations = 0;
    const toolCalls = [];
    let session = "session-1";
    let server;
    const startFakeMcp = async () => {
      server = createServer(async (request, response) => {
        let raw = "";
        for await (const chunk of request) raw += chunk;
        if (request.method === "DELETE") return response.writeHead(200).end();
        const message = JSON.parse(raw);
        if (message.id === undefined) return response.writeHead(202).end();
        if (message.method === "initialize") {
          initializations++;
          session = `session-${initializations}`;
          return response
            .writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": session,
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  protocolVersion: "2025-11-25",
                  capabilities: { tools: {} },
                  serverInfo: { name: "fake-browser", version: "1" },
                },
              }),
            );
        }
        if (message.method === "tools/call") {
          toolCalls.push({
            name: message.params.name,
            args: message.params.arguments,
            session: request.headers["mcp-session-id"],
          });
          if (mode === "reset") return request.socket.destroy();
          if (mode === "404")
            return response
              .writeHead(404, { "content-type": "text/plain" })
              .end("Session not found");
          if (message.params.name === "browser_take_screenshot") {
            return response
              .writeHead(200, {
                "content-type": "application/json",
                "mcp-session-id": session,
              })
              .end(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: {
                    content: [
                      { type: "text", text: "screenshot taken" },
                      {
                        type: "image",
                        data: "iVBORw0KGgo=",
                        mimeType: "image/png",
                      },
                    ],
                  },
                }),
              );
          }
          return response
            .writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": session,
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: {
                  content: [
                    {
                      type: "text",
                      text: `ok:${message.params.arguments?.tag ?? ""}`,
                    },
                  ],
                },
              }),
            );
        }
        response.writeHead(404).end();
      });
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    };

    const bridge = startBridge(bundle, {
      ADM_WORKSPACE_CONFIG: workspace,
    });
    t.after(async () => {
      await bridge.stop();
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await rm(directory, { recursive: true });
    });

    const init = await bridge.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.ok(init.result?.capabilities?.tools);

    // Server is not running yet: tools/list answers at once from the inlined snapshot.
    const listed = await bridge.rpc("tools/list", {});
    const names = listed.result.tools.map((tool) => tool.name);
    assert.ok(names.includes("browser_navigate"));
    assert.ok(names.includes("browser_snapshot"));
    assert.ok(names.includes("browser_take_screenshot"));

    // First call while server is down fails readably (connection refused).
    const refused = await bridge.rpc("tools/call", {
      name: "browser_snapshot",
      arguments: { tag: "down" },
    });
    assert.equal(refused.result.isError, true);
    assert.match(
      refused.result.content[0].text,
      /unavailable|refused|fetch failed/i,
    );

    // Start the server: next call connects and returns text + image unchanged.
    await startFakeMcp();
    const shot = await bridge.rpc("tools/call", {
      name: "browser_take_screenshot",
      arguments: {},
    });
    assert.ok(!shot.result.isError, JSON.stringify(shot));
    assert.deepEqual(shot.result.content, [
      { type: "text", text: "screenshot taken" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ]);
    assert.equal(initializations, 1);

    // Connection reset mid-call: fails once, never retried, next call reconnects.
    mode = "reset";
    const reset = await bridge.rpc("tools/call", {
      name: "browser_click",
      arguments: { tag: "reset-once" },
    });
    assert.equal(reset.result.isError, true);
    assert.match(reset.result.content[0].text, /lost|reconnect/i);
    assert.equal(
      toolCalls.filter((call) => call.args?.tag === "reset-once").length,
      1,
      "reset call must never be repeated",
    );

    mode = "ok";
    const afterReset = await bridge.rpc("tools/call", {
      name: "browser_click",
      arguments: { tag: "after-reset" },
    });
    assert.ok(!afterReset.result.isError, JSON.stringify(afterReset));
    assert.equal(afterReset.result.content[0].text, "ok:after-reset");
    assert.equal(initializations, 2);

    // 404 Session not found: fails once, never retried, next call reconnects.
    mode = "404";
    const expired = await bridge.rpc("tools/call", {
      name: "browser_click",
      arguments: { tag: "expired-once" },
    });
    assert.equal(expired.result.isError, true);
    assert.match(expired.result.content[0].text, /lost|reconnect|expired/i);
    assert.equal(
      toolCalls.filter((call) => call.args?.tag === "expired-once").length,
      1,
      "404 call must never be repeated",
    );

    mode = "ok";
    const after404 = await bridge.rpc("tools/call", {
      name: "browser_click",
      arguments: { tag: "after-404" },
    });
    assert.ok(!after404.result.isError, JSON.stringify(after404));
    assert.equal(after404.result.content[0].text, "ok:after-404");
    assert.equal(initializations, 3);
  },
);

test(
  "a Pi bot with browserUrl reads a JS-rendered page through --serve, rejects another Host with 403, recovers after server restart without retrying, and a bot without browserUrl gets none",
  { timeout: 120000, skip: skipBrowser },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.withBrowser?.stop();
      await holder.withoutBrowser?.stop();
      await holder.browserServer?.stop();
      await holder.lifecycle?.close();
      holder.site?.closeAllConnections();
      holder.site?.close();
      if (holder.directory) await rm(holder.directory, { recursive: true });
    });
    holder.directory = await mkdtemp(join(tmpdir(), "adm-pi-bot-browser-"));
    const hits = new Map();
    holder.site = createServer((request, response) => {
      hits.set(request.url, (hits.get(request.url) ?? 0) + 1);
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><title>JS Page</title><main id="out">loading</main><script>document.getElementById("out").textContent = "JS-RENDERED-PI-403 ${request.url}";</script>`,
        );
    });
    holder.site.listen(0, "127.0.0.1");
    await once(holder.site, "listening");
    const site = `http://127.0.0.1:${holder.site.address().port}`;

    const browserPort = await unusedFixedPort();
    const browserDir = join(holder.directory, "browser-server");
    holder.browserServer = await startBrowserServer(
      browserDir,
      browserPort,
      "127.0.0.1",
    );

    // Another Host header gets 403.
    const forbidden = await rawHttp(browserPort, `evil.example:${browserPort}`);
    assert.match(forbidden, /^HTTP\/1\.1 403 /);

    holder.lifecycle = await startPodLifecycle({ authorityUrl: site });
    holder.withBrowser = await startPodRunner(
      holder.directory,
      holder.lifecycle,
      {
        id: "bot-with-browser",
        name: "browser-bot",
        role: "bot",
        browserUrl: `http://127.0.0.1:${browserPort}/mcp`,
      },
    );
    holder.withoutBrowser = await startPodRunner(
      holder.directory,
      holder.lifecycle,
      {
        id: "bot-no-browser",
        name: "plain-bot",
        role: "bot",
      },
    );

    const { withBrowser, withoutBrowser } = holder;
    const browserTools = async (agent) =>
      (await agent.request()).body.tools.filter((name) =>
        name.startsWith("browser_"),
      );
    assert.ok((await browserTools(withBrowser)).includes("browser_navigate"));
    assert.ok((await browserTools(withBrowser)).includes("browser_snapshot"));
    assert.equal((await withBrowser.request()).body.browser.status, "idle");

    // A bot without browserUrl has no browser tools and isn't told about one.
    assert.deepEqual(await browserTools(withoutBrowser), []);
    assert.equal((await withoutBrowser.request()).body.browser, undefined);
    await withoutBrowser.request("/input", "POST", {
      message: "/faux-inspect-system-prompt",
      requestId: "inspect-plain",
    });
    const plainPrompt = await withoutBrowser.event(
      (event) =>
        event.kind === "assistant" && event.data.text.includes("sections"),
    );
    assert.ok(!plainPrompt.data.text.includes("You have a browser"));
    assert.ok(!plainPrompt.data.text.includes("browser_snapshot"));

    // The bot with browserUrl is told the exact Pi note.
    await withBrowser.request("/input", "POST", {
      message: "/faux-inspect-system-prompt",
      requestId: "inspect-browser-bot",
    });
    const botPrompt = await withBrowser.event(
      (event) =>
        event.kind === "assistant" && event.data.text.includes("sections"),
    );
    assert.ok(
      botPrompt.data.text.includes(BOT_BROWSER_PI_NOTE),
      `expected BOT_BROWSER_PI_NOTE in:\n${botPrompt.data.text}`,
    );

    // Navigate to a JS-rendered page and read its text via browser_snapshot.
    await withBrowser.request("/input", "POST", {
      message: plan([
        { tool: "browser_navigate", args: { url: `${site}/js` } },
        { tool: "browser_snapshot", args: {} },
      ]),
      requestId: "js-page",
    });
    const snap = await withBrowser.event(
      (event) =>
        event.kind === "tool" && event.data.name === "browser_snapshot",
      botPrompt.seq,
    );
    assert.equal(snap.data.isError, false, snap.data.text);
    assert.match(snap.data.text, /JS-RENDERED-PI-403 \/js/);
    assert.equal(
      (await withBrowser.request()).body.browser.status,
      "connected",
    );

    // Kill and restart the browser server: one call fails, the next works,
    // and no call reached the server twice.
    await holder.browserServer.stop("SIGKILL");
    holder.browserServer = await startBrowserServer(
      browserDir,
      browserPort,
      "127.0.0.1",
    );

    await withBrowser.request("/input", "POST", {
      message: plan([
        { tool: "browser_navigate", args: { url: `${site}/after-restart` } },
      ]),
      requestId: "fail-after-restart",
    });
    const failed = await withBrowser.event(
      (event) =>
        event.kind === "tool" &&
        event.data.name === "browser_navigate" &&
        event.seq > snap.seq,
      snap.seq,
    );
    assert.equal(failed.data.isError, true, failed.data.text);
    assert.match(
      failed.data.text,
      /Browser tools stopped; they restart on the next browser call/,
    );
    assert.equal(
      hits.get("/after-restart") ?? 0,
      0,
      "failed call must not be retried onto the new server",
    );

    await withBrowser.request("/input", "POST", {
      message: plan([
        { tool: "browser_navigate", args: { url: `${site}/after-restart` } },
        { tool: "browser_snapshot", args: {} },
      ]),
      requestId: "works-after-restart",
    });
    const recovered = await withBrowser.event(
      (event) =>
        event.kind === "tool" &&
        event.data.name === "browser_snapshot" &&
        event.seq > failed.seq,
      failed.seq,
    );
    assert.equal(recovered.data.isError, false, recovered.data.text);
    assert.match(recovered.data.text, /JS-RENDERED-PI-403 \/after-restart/);
    assert.equal(hits.get("/after-restart"), 1);
  },
);

test(
  "a Claude bot with browserUrl lists browser tools before the server starts, fails once when down, reads a JS page once up, and recovers after server restart in the same conversation",
  { timeout: 120000, skip: skipClaudeBrowser },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-bot-browser-"));
    const authority = await createProviderAuthAuthority({
      authPath: join(directory, "authority", "auth.json"),
    });
    const hits = new Map();
    const site = createServer((request, response) => {
      hits.set(request.url, (hits.get(request.url) ?? 0) + 1);
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><title>Claude JS Page</title><main id="out">loading</main><script>document.getElementById("out").textContent = "JS-RENDERED-CLAUDE-403 ${request.url}";</script>`,
        );
    });
    for (const server of [authority.server, site])
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const siteUrl = `http://127.0.0.1:${site.address().port}`;
    const browserPort = await unusedFixedPort();
    const browserDir = join(directory, "browser-server");
    let browserServer;

    const navigate = "mcp__browser__browser_navigate";
    const snapshot = "mcp__browser__browser_snapshot";
    const results = new Map();
    let listedWhenDown = [];
    let mainSystemPrompt = "";

    // One conversation driven across:
    // 1. server down -> call navigate (fails readably)
    // 2. start server -> call navigate /js (succeeds)
    // 3. call snapshot (reads JS text)
    // 4. kill & restart server -> call navigate /after-restart (fails once)
    // 5. call navigate /after-restart (reconnects & succeeds)
    // 6. call snapshot (reads JS text)
    const model = startFakeAnthropic(async (body) => {
      // Ignore auxiliary Claude requests (e.g. title generation) without MCP tools.
      if (!body.tools?.some((tool) => tool.name === navigate))
        return [{ type: "text", text: "ok" }];
      const lastUser = body.messages.findLast((m) => m.role === "user");
      const toolResult = Array.isArray(lastUser?.content)
        ? lastUser.content.find((part) => part.type === "tool_result")
        : undefined;
      if (toolResult) results.set(toolResult.tool_use_id, toolResult);
      if (!toolResult) {
        listedWhenDown = body.tools.map((tool) => tool.name);
        mainSystemPrompt = JSON.stringify(body.system);
        return [
          {
            type: "tool_use",
            id: "toolu_down",
            name: navigate,
            input: { url: `${siteUrl}/while-down` },
          },
        ];
      }
      if (toolResult.tool_use_id === "toolu_down") {
        browserServer ??= await startBrowserServer(
          browserDir,
          browserPort,
          "127.0.0.1",
        );
        return [
          {
            type: "tool_use",
            id: "toolu_nav1",
            name: navigate,
            input: { url: `${siteUrl}/js` },
          },
        ];
      }
      if (toolResult.tool_use_id === "toolu_nav1") {
        return [
          {
            type: "tool_use",
            id: "toolu_snap1",
            name: snapshot,
            input: {},
          },
        ];
      }
      if (toolResult.tool_use_id === "toolu_snap1") {
        await browserServer.stop("SIGKILL");
        browserServer = await startBrowserServer(
          browserDir,
          browserPort,
          "127.0.0.1",
        );
        return [
          {
            type: "tool_use",
            id: "toolu_after_kill_fail",
            name: navigate,
            input: { url: `${siteUrl}/after-restart` },
          },
        ];
      }
      if (toolResult.tool_use_id === "toolu_after_kill_fail") {
        return [
          {
            type: "tool_use",
            id: "toolu_after_kill_ok",
            name: navigate,
            input: { url: `${siteUrl}/after-restart` },
          },
        ];
      }
      if (toolResult.tool_use_id === "toolu_after_kill_ok") {
        return [
          {
            type: "tool_use",
            id: "toolu_snap2",
            name: snapshot,
            input: {},
          },
        ];
      }
      return [{ type: "text", text: "done" }];
    });
    await new Promise((resolve) =>
      model.server.listen(0, "127.0.0.1", resolve),
    );

    t.after(async () => {
      await browserServer?.stop();
      for (const server of [authority.server, model.server, site]) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
      await rm(directory, { recursive: true });
    });

    const state = join(directory, "state");
    await mkdir(state);
    const workspace = join(directory, "workspace.json");
    await writeFile(
      workspace,
      JSON.stringify({
        id: "claude-browser-bot",
        name: "claude-browser-bot",
        role: "bot",
        harness: "claude",
        cwd: directory,
        repositories: false,
        browserUrl: `http://127.0.0.1:${browserPort}/mcp`,
      }),
    );
    const identity = join(directory, "identity-token");
    await writeFile(identity, "pod-identity\n");
    const botMcp = new URL("../src/bot-mcp.ts", import.meta.url).pathname;
    const baseEnv = {
      PATH: `${imageDir}:${process.env.PATH}`,
      HOME: directory,
      ADM_LIFECYCLE_URL: `http://127.0.0.1:${authority.server.address().port}`,
      ADM_LIFECYCLE_TOKEN_FILE: identity,
      ADM_CLAUDE_STATE: state,
      ADM_WORKSPACE_CONFIG: workspace,
      ADM_BOT_MCP: botMcp,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.server.address().port}`,
      ANTHROPIC_API_KEY: "sk-ant-fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    };

    const run = async (command, args, extraEnv = {}) => {
      const child = spawn(command, args, {
        cwd: directory,
        env: { ...baseEnv, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      const [code] = await once(child, "close");
      return { code, output };
    };

    // Default adm-claude-mcp config path is /opt/adm/browser-bridge.mjs.
    const defaultConfigFile = join(directory, "default-mcp.json");
    const defaultConfig = await run(join(imageDir, "adm-claude-mcp"), [
      "config",
      defaultConfigFile,
    ]);
    assert.equal(defaultConfig.code, 0, defaultConfig.output);
    assert.deepEqual(
      JSON.parse(await readFile(defaultConfigFile, "utf8")).mcpServers.browser,
      {
        type: "stdio",
        command: "node",
        args: ["/opt/adm/browser-bridge.mjs"],
      },
    );

    // Override with ADM_BROWSER_BRIDGE for running from source.
    const config = await run(
      join(imageDir, "adm-claude-mcp"),
      ["config", join(state, "mcp.json")],
      { ADM_BROWSER_BRIDGE: bridgeSource },
    );
    assert.equal(config.code, 0, config.output);
    assert.deepEqual(
      JSON.parse(await readFile(join(state, "mcp.json"), "utf8")).mcpServers
        .browser,
      {
        type: "stdio",
        command: "node",
        args: [bridgeSource],
      },
    );

    const turn = await run(
      join(imageDir, "adm-claude"),
      [
        "run",
        "-p",
        "check the page",
        "--allowedTools",
        `${navigate},${snapshot}`,
      ],
      { ADM_BROWSER_BRIDGE: bridgeSource },
    );
    assert.equal(turn.code, 0, turn.output);

    // Listed tools before the browser server was running.
    assert.ok(listedWhenDown.includes(navigate), `${listedWhenDown}`);
    assert.ok(listedWhenDown.includes(snapshot), `${listedWhenDown}`);

    // System prompt matches BOT_BROWSER_CLAUDE_NOTE word for word.
    assert.ok(
      mainSystemPrompt.includes(
        JSON.stringify(BOT_BROWSER_CLAUDE_NOTE).slice(1, -1),
      ),
      `expected BOT_BROWSER_CLAUDE_NOTE in:\n${mainSystemPrompt}`,
    );

    // 6 tool calls in one conversation:
    assert.equal(results.size, 6, JSON.stringify([...results.entries()]));
    // 1: server down -> readable error
    const down = results.get("toolu_down");
    assert.equal(down.is_error, true, JSON.stringify(down));
    assert.match(JSON.stringify(down), /unavailable|refused|fetch failed/i);
    // 2: server up -> navigate succeeds
    assert.ok(
      !results.get("toolu_nav1").is_error,
      JSON.stringify(results.get("toolu_nav1")),
    );
    // 3: snapshot contains JS-rendered text
    const snap1 = results.get("toolu_snap1");
    assert.ok(!snap1.is_error, JSON.stringify(snap1));
    assert.match(JSON.stringify(snap1), /JS-RENDERED-CLAUDE-403 \/js/);
    // 4: server killed & restarted -> one call fails, not retried
    const afterKillFail = results.get("toolu_after_kill_fail");
    assert.equal(afterKillFail.is_error, true, JSON.stringify(afterKillFail));
    assert.match(JSON.stringify(afterKillFail), /lost|reconnect/i);
    // 5 & 6: next call reconnects and reads JS-rendered text; /after-restart hit once
    assert.ok(
      !results.get("toolu_after_kill_ok").is_error,
      JSON.stringify(results.get("toolu_after_kill_ok")),
    );
    const snap2 = results.get("toolu_snap2");
    assert.ok(!snap2.is_error, JSON.stringify(snap2));
    assert.match(
      JSON.stringify(snap2),
      /JS-RENDERED-CLAUDE-403 \/after-restart/,
    );
    assert.equal(
      hits.get("/after-restart"),
      1,
      "failed call after restart must not have reached the server twice",
    );
  },
);
