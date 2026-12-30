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
import readline from "node:readline";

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
  .map((name) => Number(name.slice("alive-".length)));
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

record({
  event: "spawn",
  pid: process.pid,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  concurrentAlive,
});
writeFileSync(join(store, "pid"), String(process.pid));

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
    const reply =
      current.text === "steer-hold" ? "steered-done" : `done: ${current.text}`;
    const msgId = `step-${session.updates.length + 1}`;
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
    if (openPrompts.length) {
      const first = openPrompts.shift();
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

    if (text === "hold" || text === "steer-hold") {
      openPrompts.push({ id: msg.id, sessionId, text });
      record({ event: "prompt_held", id: msg.id, text });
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
