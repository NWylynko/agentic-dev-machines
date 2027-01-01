#!/usr/bin/env node
// Small fake `agy acp` server for packages/runner/test/agy-agent.test.mjs.
// Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout, persists sessions
// under FAKE_AGY_STORE so session/load replays them (leaving out interruptions
// like real agy 1.6.6), and supports deterministic steering, cancel, slow
// SIGTERM/ignored SIGTERM, hung init, ask_question, error, crash, and
// server-to-client requests.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { connect as tlsConnect } from "node:tls";
import readline from "node:readline";
import { runScreen } from "./fake-agy-screen.mjs";

const store = process.env.FAKE_AGY_STORE;
if (!store) throw new Error("FAKE_AGY_STORE is required");
mkdirSync(store, { recursive: true });

function record(entry) {
  appendFileSync(join(store, "log.jsonl"), `${JSON.stringify(entry)}\n`);
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function notify(sessionId, update) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

function sessionFile(sessionId) {
  return join(store, `session-${sessionId}.json`);
}

function readSession(sessionId) {
  const file = sessionFile(sessionId);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeSession(sessionId, data) {
  writeFileSync(sessionFile(sessionId), JSON.stringify(data));
}

// Track live fake-agy processes so tests can assert zero overlap.
const aliveFile = join(store, `alive-${process.pid}`);
const concurrentAlive = readdirSync(store)
  .filter((name) => name.startsWith("alive-"))
  .map((name) => Number(name.slice("alive-".length)))
  // A signal can end one before it removes its file; a dead one is no overlap.
  .filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "";
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes(error.code)) return false;
      throw error;
    }
  });
writeFileSync(aliveFile, String(process.pid));
function cleanupAlive() {
  try {
    rmSync(aliveFile, { force: true });
  } catch {
    // ignore
  }
}
process.on("exit", () => {
  cleanupAlive();
  record({ event: "exit", pid: process.pid });
});

// Record --add-dir directories and the AGENTS.md instruction files fake-agy
// would read on session/new, session/load, and session/prompt.
const addDirs = [];
const cliArgs = process.argv.slice(2);
for (let i = 0; i < cliArgs.length; i++) {
  if (cliArgs[i] === "--add-dir" && cliArgs[i + 1]) {
    addDirs.push(cliArgs[i + 1]);
    i++;
  }
}
function readInstructions() {
  return addDirs.map((dir) => {
    const file = join(dir, "AGENTS.md");
    const exists = existsSync(file);
    return {
      dir,
      path: file,
      exists,
      content: exists ? readFileSync(file, "utf8") : undefined,
    };
  });
}

let currentMcpServers = [];

async function mcpHttpRpc(server, method, params) {
  const headers = { "content-type": "application/json" };
  for (const h of server.headers ?? []) headers[h.name] = h.value;
  const response = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: response.status, body: await response.json() };
}

record({
  event: "spawn",
  pid: process.pid,
  argv: cliArgs,
  cwd: process.cwd(),
  addDirs,
  envKeys: Object.keys(process.env),
  ...(process.env.FAKE_AGY_RECORD_ENV === "1"
    ? { env: Object.fromEntries(Object.entries(process.env)) }
    : {}),
  concurrentAlive,
});
writeFileSync(join(store, "pid"), String(process.pid));

// agy's own screen in a terminal (ADM-406), not the ACP server.
if (cliArgs[0] !== "acp")
  await runScreen({ args: cliArgs, store, record, readSession, writeSession });

let heldInit = null;
/** @type {{ id: number | string; sessionId: string; text: string }[]} */
let openPrompts = [];
let pendingClientRequest = null;
let heldCancel = null;
let holdingSigterm = false;

if (
  process.env.FAKE_AGY_HOLD_SIGTERM === "1" ||
  process.env.FAKE_AGY_IGNORE_SIGTERM === "1"
) {
  // Keep the process alive after stdin EOF so slow/ignored SIGTERM is real.
  setInterval(() => {}, 60_000);
  process.on("SIGTERM", () => {
    if (process.env.FAKE_AGY_IGNORE_SIGTERM === "1") {
      writeFileSync(join(store, `sigterm-ignored-${process.pid}`), "1");
      record({ event: "sigterm_ignored", pid: process.pid });
      return;
    }
    holdingSigterm = true;
    writeFileSync(join(store, `sigterm-received-${process.pid}`), "1");
    record({ event: "sigterm_held", pid: process.pid });
  });
}

function finishCancel(cancelled) {
  for (const prompt of cancelled) {
    notify(prompt.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      name: "run_command",
      status: "failed",
    });
    send({
      jsonrpc: "2.0",
      id: prompt.id,
      result: { stopReason: "cancelled" },
    });
  }
}

process.on("SIGUSR2", () => {
  if (heldCancel) {
    const cancelled = heldCancel;
    heldCancel = null;
    finishCancel(cancelled);
    return;
  }
  if (holdingSigterm) {
    process.exit(0);
  }
});

process.on("SIGUSR1", () => {
  if (heldInit) {
    const req = heldInit;
    heldInit = null;
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "Fake Agy", version: "1.6.6" },
      },
    });
    return;
  }
  if (openPrompts.length) {
    const current = openPrompts.pop();
    const session = readSession(current.sessionId);
    if (current.failToolCallId) {
      const toolFail = {
        sessionUpdate: "tool_call_update",
        toolCallId: current.failToolCallId,
        name: "run_command",
        rawInput: { command: "long-cmd" },
        status: "failed",
        rawOutput: { error: "exit code 1 after steer" },
      };
      const replyChunk = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "tool failed after steer" },
        messageId: `step-${session.updates.length + 1}`,
      };
      session.updates.push(
        {
          sessionUpdate: "tool_call",
          toolCallId: current.failToolCallId,
          name: "run_command",
          rawInput: { command: "long-cmd" },
          status: "failed",
          rawOutput: { error: "exit code 1 after steer" },
        },
        replyChunk,
      );
      writeSession(current.sessionId, session);
      notify(current.sessionId, toolFail);
      notify(current.sessionId, replyChunk);
      send({
        jsonrpc: "2.0",
        id: current.id,
        result: { stopReason: "end_turn" },
      });
      return;
    }
    const reply =
      current.text === "steer-hold"
        ? "steered-done"
        : current.text === "stream-hold"
          ? "part 2"
          : `done: ${current.text}`;
    const msgId =
      current.streamMessageId ?? `step-${session.updates.length + 1}`;
    const chunk = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reply },
      messageId: msgId,
    };
    session.updates.push(chunk);
    writeSession(current.sessionId, session);
    notify(current.sessionId, chunk);
    send({
      jsonrpc: "2.0",
      id: current.id,
      result: { stopReason: "end_turn" },
    });
  }
});

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // Reply from the client to a request we sent (point 8).
  if (msg.method === undefined && msg.id !== undefined) {
    if (pendingClientRequest && pendingClientRequest.id === msg.id) {
      const { promptId, sessionId } = pendingClientRequest;
      pendingClientRequest = null;
      record({
        event: "client_reply",
        id: msg.id,
        error: msg.error,
        result: msg.result,
      });
      const text = `got-error:${msg.error?.code ?? "none"}`;
      const session = readSession(sessionId);
      const chunk = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        messageId: "srv-reply",
      };
      session.updates.push(chunk);
      writeSession(sessionId, session);
      notify(sessionId, chunk);
      send({
        jsonrpc: "2.0",
        id: promptId,
        result: { stopReason: "end_turn" },
      });
    }
    return;
  }

  record({
    event: "rpc",
    method: msg.method,
    hasId: msg.id !== undefined,
    params: msg.params,
  });

  if (msg.method === "initialize") {
    if (process.env.FAKE_AGY_HANG_INIT === "1") {
      writeFileSync(join(store, "init-hung"), "1");
      return;
    }
    if (process.env.FAKE_AGY_HOLD_INIT === "1") {
      heldInit = msg;
      writeFileSync(join(store, "init-held"), "1");
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        agentInfo: { name: "Fake Agy", version: "1.6.6" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    currentMcpServers = msg.params.mcpServers ?? [];
    record({
      event: "instructions",
      when: "session/new",
      instructions: readInstructions(),
    });
    const sessionId = randomUUID();
    writeSession(sessionId, {
      cwd: msg.params.cwd,
      modelId: "default-model",
      updates: [],
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: {
          currentModelId: "default-model",
          availableModels: [
            { modelId: "default-model", name: "Default" },
            { modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
          ],
        },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    currentMcpServers = msg.params.mcpServers ?? [];
    record({
      event: "instructions",
      when: "session/load",
      instructions: readInstructions(),
    });
    const session = readSession(msg.params.sessionId);
    if (!session) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32002,
          message: `Session not found: ${msg.params.sessionId}`,
        },
      });
      return;
    }
    for (const update of session.updates) notify(msg.params.sessionId, update);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        models: { currentModelId: "default-model", availableModels: [] },
      },
    });
    return;
  }

  if (msg.method === "session/set_model") {
    const session = readSession(msg.params.sessionId);
    if (!session) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Session not found" },
      });
      return;
    }
    const failOnceFlag = join(store, "fail-model-once-done");
    if (
      msg.params.modelId === "bad-model" ||
      (process.env.FAKE_AGY_FAIL_MODEL_ONCE === "1" &&
        !existsSync(failOnceFlag))
    ) {
      if (process.env.FAKE_AGY_FAIL_MODEL_ONCE === "1")
        writeFileSync(failOnceFlag, "1");
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32602,
          message: `Unknown model ID: ${msg.params.modelId}`,
        },
      });
      return;
    }
    session.modelId = msg.params.modelId;
    writeSession(msg.params.sessionId, session);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const cancelled = openPrompts.splice(0);
    if (process.env.FAKE_AGY_HOLD_CANCEL === "1") {
      heldCancel = cancelled;
      writeFileSync(join(store, "cancel-held"), "1");
      return;
    }
    finishCancel(cancelled);
    return;
  }

  if (msg.method === "session/prompt") {
    const { sessionId, prompt } = msg.params;
    const text = (prompt ?? []).map((part) => part.text ?? "").join("");
    record({
      event: "instructions",
      when: "session/prompt",
      text,
      instructions: readInstructions(),
    });
    const session = readSession(sessionId);
    if (!session) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32002, message: "Session not found" },
      });
      return;
    }

    // Steering: if a prompt is already open, answer the first with end_turn at once!
    let inheritedFailToolCallId;
    if (openPrompts.length) {
      const first = openPrompts.shift();
      inheritedFailToolCallId = first.failToolCallId;
      send({
        jsonrpc: "2.0",
        id: first.id,
        result: { stopReason: "end_turn" },
      });
      record({
        event: "steered_first_answered",
        firstId: first.id,
        secondId: msg.id,
      });
    }

    if (text === "crash") {
      process.stderr.write("line one before crash\nfatal: fake agy crashed\n");
      process.exit(42);
    }

    session.updates.push({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text },
    });
    writeSession(sessionId, session);

    if (text === "fail") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: "model quota exceeded" },
      });
      return;
    }

    // Like a command agy runs (`sleep 60`): a grandchild that keeps agy's
    // stdout and stderr open after agy itself is gone.
    if (text === "hold-stdout") {
      const holder = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 60_000)"],
        { stdio: ["ignore", "inherit", "inherit"] },
      );
      writeFileSync(join(store, "holder-pid"), String(holder.pid));
      openPrompts.push({ id: msg.id, sessionId, text });
      record({ event: "prompt_held", id: msg.id, text, holder: holder.pid });
      return;
    }

    if (
      text === "hold" ||
      text === "steer-hold" ||
      (process.env.FAKE_AGY_HOLD_RESUME === "1" &&
        text.startsWith("[ADM] Your workspace restarted"))
    ) {
      openPrompts.push({
        id: msg.id,
        sessionId,
        text,
        ...(inheritedFailToolCallId
          ? { failToolCallId: inheritedFailToolCallId }
          : {}),
      });
      record({ event: "prompt_held", id: msg.id, text });
      return;
    }

    if (text === "tool-text-then-fail") {
      const callId = `tc-ttf-${session.updates.length + 1}`;
      const toolStart = {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: "check-build" },
        status: "in_progress",
      };
      const midText = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "still checking build..." },
        messageId: `mid-${session.updates.length + 1}`,
      };
      const toolFail = {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: "check-build" },
        status: "failed",
        rawOutput: { error: "build failed with exit 2" },
      };
      const endText = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "build failed" },
        messageId: `end-${session.updates.length + 2}`,
      };
      session.updates.push(
        {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          name: "run_command",
          rawInput: { command: "check-build" },
          status: "failed",
          rawOutput: { error: "build failed with exit 2" },
        },
        midText,
        endText,
      );
      writeSession(sessionId, session);
      notify(sessionId, toolStart);
      notify(sessionId, midText);
      notify(sessionId, toolFail);
      notify(sessionId, endText);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text === "tool-hold-then-fail") {
      const callId = `tc-htf-${session.updates.length + 1}`;
      const toolStart = {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: "long-cmd" },
        status: "in_progress",
      };
      notify(sessionId, toolStart);
      openPrompts.push({
        id: msg.id,
        sessionId,
        text,
        failToolCallId: callId,
      });
      record({ event: "prompt_held", id: msg.id, text });
      return;
    }

    if (text === "stream-hold") {
      const streamMessageId = `stream-${session.updates.length + 1}`;
      const pieces = [
        "streaming ",
        ...Array.from({ length: 12 }, (_, i) => `c${i} `),
      ];
      for (const piece of pieces) {
        const chunk = {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: piece },
          messageId: streamMessageId,
        };
        session.updates.push(chunk);
        notify(sessionId, chunk);
      }
      writeSession(sessionId, session);
      openPrompts.push({ id: msg.id, sessionId, text, streamMessageId });
      record({ event: "prompt_held", id: msg.id, text });
      return;
    }

    if (text.startsWith("tool-call:") || text.startsWith("tool-fail:")) {
      const failed = text.startsWith("tool-fail:");
      const arg = text.slice(text.indexOf(":") + 1).trim();
      const callId = `tc-${session.updates.length + 1}`;
      const toolStart = {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: arg },
        status: "in_progress",
      };
      const toolEnd = {
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: arg },
        status: failed ? "failed" : "completed",
        ...(failed ? { rawOutput: { error: `command failed: ${arg}` } } : {}),
      };
      const replayedTool = {
        sessionUpdate: "tool_call",
        toolCallId: callId,
        name: "run_command",
        rawInput: { command: arg },
        status: failed ? "failed" : "completed",
        ...(failed ? { rawOutput: { error: `command failed: ${arg}` } } : {}),
      };
      const replyChunk = {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: failed ? `saw failure: ${arg}` : `ran: ${arg}`,
        },
        messageId: `tool-reply-${session.updates.length + 1}`,
      };
      session.updates.push(replayedTool, replyChunk);
      writeSession(sessionId, session);
      notify(sessionId, toolStart);
      notify(sessionId, toolEnd);
      notify(sessionId, replyChunk);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (
      text.startsWith("google-call:") ||
      text.startsWith("google-answer-then-call:") ||
      text.startsWith("google-call-silent-end:")
    ) {
      const mode = text.startsWith("google-answer-then-call:")
        ? "answer-then-call"
        : text.startsWith("google-call-silent-end:")
          ? "silent-end"
          : "call";
      const target = text.slice(text.indexOf(":") + 1).trim();
      const slash = target.indexOf("/");
      const targetHost = slash === -1 ? target : target.slice(0, slash);
      const targetPath = slash === -1 ? "/" : target.slice(slash);
      (async () => {
        try {
          if (mode === "answer-then-call") {
            const chunk = {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "The build is green" },
              messageId: `ans-${session.updates.length}`,
            };
            session.updates.push(chunk);
            writeSession(sessionId, session);
            notify(sessionId, chunk);
          }
          const proxyUrl = process.env.HTTPS_PROXY;
          if (!proxyUrl) throw new Error("HTTPS_PROXY is not set");
          const parsedProxy = new URL(proxyUrl);
          const ca = process.env.SSL_CERT_FILE
            ? readFileSync(process.env.SSL_CERT_FILE, "utf8")
            : undefined;
          let token = "adm-placeholder";
          try {
            const loginPath = join(
              process.env.HOME ?? "",
              ".gemini",
              "antigravity-cli",
              "antigravity-oauth-token-unified",
            );
            const parsedLogin = JSON.parse(readFileSync(loginPath, "utf8"));
            if (parsedLogin?.token?.access_token)
              token = parsedLogin.token.access_token;
          } catch {
            // use placeholder
          }
          const result = await new Promise((resolve, reject) => {
            const connectReq = httpRequest({
              hostname: parsedProxy.hostname,
              port: Number(parsedProxy.port),
              method: "CONNECT",
              path: `${targetHost}:443`,
            });
            connectReq.on("error", reject);
            connectReq.on("connect", (res, socket) => {
              if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error(`proxy CONNECT returned ${res.statusCode}`));
                return;
              }
              const tlsSocket = tlsConnect({
                socket,
                servername: targetHost,
                ...(ca ? { ca } : {}),
                rejectUnauthorized: true,
              });
              tlsSocket.on("error", reject);
              const req = httpRequest(
                {
                  createConnection: () => tlsSocket,
                  hostname: targetHost,
                  port: 443,
                  method: "POST",
                  path: targetPath,
                  headers: {
                    host: targetHost,
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                  },
                },
                (response) => {
                  const chunks = [];
                  response.on("data", (chunk) => chunks.push(chunk));
                  response.on("end", () =>
                    resolve({
                      status: response.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    }),
                  );
                  response.on("error", reject);
                },
              );
              req.on("error", reject);
              req.end(JSON.stringify({ prompt: text }));
            });
            connectReq.end();
          });
          if (mode === "answer-then-call" || mode === "silent-end") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
            return;
          }
          if (result.status >= 400) {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32000,
                message: `google returned HTTP ${result.status}`,
              },
            });
            return;
          }
          const chunk = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: result.body },
            messageId: `goog-${session.updates.length}`,
          };
          session.updates.push(chunk);
          writeSession(sessionId, session);
          notify(sessionId, chunk);
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        } catch (error) {
          if (mode === "answer-then-call" || mode === "silent-end") {
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { stopReason: "end_turn" },
            });
            return;
          }
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return;
    }

    if (text.startsWith("mcp-list:") || text.startsWith("mcp-call:")) {
      (async () => {
        try {
          let replyText;
          if (text.startsWith("mcp-list:")) {
            const serverName = text.slice("mcp-list:".length).trim();
            const server = currentMcpServers.find((s) => s.name === serverName);
            if (!server) throw new Error(`no mcpServer named ${serverName}`);
            if (server.type !== "http")
              throw new Error(`mcpServer ${serverName} is not http`);
            await mcpHttpRpc(server, "initialize", {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "fake-agy", version: "1" },
            });
            const listed = await mcpHttpRpc(server, "tools/list", {});
            replyText = JSON.stringify(listed.body.result ?? listed.body);
          } else {
            const rest = text.slice("mcp-call:".length);
            const firstColon = rest.indexOf(":");
            const secondColon = rest.indexOf(":", firstColon + 1);
            const serverName = rest.slice(0, firstColon);
            const toolName = rest.slice(firstColon + 1, secondColon);
            const toolArgs = JSON.parse(rest.slice(secondColon + 1));
            const server = currentMcpServers.find((s) => s.name === serverName);
            if (!server) throw new Error(`no mcpServer named ${serverName}`);
            if (server.type !== "http")
              throw new Error(`mcpServer ${serverName} is not http`);
            await mcpHttpRpc(server, "initialize", {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "fake-agy", version: "1" },
            });
            const called = await mcpHttpRpc(server, "tools/call", {
              name: toolName,
              arguments: toolArgs,
            });
            replyText = JSON.stringify(called.body.result ?? called.body);
          }
          const chunk = {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: replyText },
            messageId: `mcp-${session.updates.length}`,
          };
          session.updates.push(chunk);
          writeSession(sessionId, session);
          notify(sessionId, chunk);
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: "end_turn" },
          });
        } catch (error) {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          });
        }
      })();
      return;
    }

    if (text === "unknown-request") {
      pendingClientRequest = { id: "srv-1", promptId: msg.id, sessionId };
      send({
        jsonrpc: "2.0",
        id: "srv-1",
        method: "fs/read_text_file",
        params: { path: "/tmp/nope" },
      });
      return;
    }

    if (text === "ask-two") {
      const longQuestion =
        "Which deployment strategy should we use for the workspace rollout when multiple nodes are under heavy memory pressure and Longhorn replicas are still rebuilding across availability zones?";
      const questions = [
        {
          header: "Rollout",
          question: longQuestion,
          options: [
            {
              label: "Rolling update",
              description: "Replace one Pod at a time with zero downtime",
            },
            {
              label: "Recreate",
              description: "Stop the old Pod before starting the replacement",
            },
          ],
          is_multi_select: false,
        },
        {
          header: "Verification",
          question: "Which checks should run afterwards?",
          options: [
            {
              label: "Smoke suite",
              description: "Fast health and readiness verification",
            },
            {
              label: "Full cluster tests",
              description: "Run workspaces, queue, and storage suites",
            },
          ],
          is_multi_select: true,
        },
        { question: "What should the change note say?" },
      ];
      const tc = {
        sessionUpdate: "tool_call",
        toolCallId: "ask-two-1",
        name: "ask_question",
        args: { questions },
        rawInput: { questions },
        status: "in_progress",
      };
      const tcu = {
        ...tc,
        sessionUpdate: "tool_call_update",
        status: "pending",
      };
      session.updates.push(tcu);
      writeSession(sessionId, session);
      notify(sessionId, tc);
      notify(sessionId, tcu);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text === "ask") {
      const questions = [
        {
          question: "Pick A or B",
          options: ["A", "B"],
          is_multi_select: false,
        },
      ];
      const tc = {
        sessionUpdate: "tool_call",
        toolCallId: "ask-1",
        name: "ask_question",
        args: { questions },
        rawInput: { questions },
        status: "in_progress",
      };
      const tcu = {
        ...tc,
        sessionUpdate: "tool_call_update",
        status: "pending",
      };
      const msgChunk = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "\nPick A or B\n- [1] A\n- [2] B\n" },
      };
      session.updates.push(tcu, msgChunk);
      writeSession(sessionId, session);
      notify(sessionId, tc);
      notify(sessionId, tcu);
      notify(sessionId, msgChunk);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("multi-step:")) {
      const suffix = text.slice("multi-step:".length).trim();
      const updates = [
        {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "secret thought" },
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "intermediate" },
          messageId: "m-pre",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "t-1",
          name: "run_command",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t-1",
          name: "run_command",
          status: "completed",
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "final: " },
          messageId: "m-post",
        },
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: suffix },
          messageId: "m-post",
        },
        { sessionUpdate: "usage_update", used: 100, size: 1048576 },
      ];
      for (const u of updates) {
        if (
          u.sessionUpdate !== "tool_call_update" &&
          u.sessionUpdate !== "usage_update"
        )
          session.updates.push(u);
        notify(sessionId, u);
      }
      writeSession(sessionId, session);
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    // Default: split across two agent_message_chunk notifications with the same messageId.
    const msgId = `m-${session.updates.length}`;
    const c1 = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "echo: " },
      messageId: msgId,
    };
    const c2 = {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text },
      messageId: msgId,
    };
    session.updates.push(c1, c2);
    writeSession(sessionId, session);
    notify(sessionId, c1);
    notify(sessionId, c2);
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
});
