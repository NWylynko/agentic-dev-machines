#!/usr/bin/env node
// Spike (ADM-204): an ACP v1 agent on stdio whose every session is one ADM
// Claude agent. It only runs `adm`, so it needs no ADM change. See README.md.
//
// ADM_ACP_ADM     the adm to run (default: adm)
// ADM_ACP_STREAM  transcript (default, tool calls too) or history
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const ADM = process.env.ADM_ACP_ADM ?? "adm";
const STREAM = process.env.ADM_ACP_STREAM ?? "transcript";
const POLL_MS = 2000;
// The longest `adm prompt --wait` takes.
const TURN_LIMIT = "1h";
const log = (...parts) => console.error("adm acp:", ...parts);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- JSON-RPC over lines on stdio ----

const calls = new Map();
let nextCall = 0;
let clientCapabilities = {};
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const callClient = (method, params) =>
  new Promise((resolve, reject) => {
    const id = `adm-${nextCall++}`;
    calls.set(id, { resolve, reject });
    send({ id, method, params });
  });
class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---- adm ----

function adm(args, { signal, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ADM, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text) => {
      stderr += text;
      onStderr?.(text);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ code, stdout, stderr: stderr.trim() }),
    );
  });
}
async function admJson(args, options) {
  const { code, stdout, stderr } = await adm(args, options);
  if (code !== 0)
    throw new RpcError(-32603, stderr || `adm ${args[0]} exited ${code}`);
  return JSON.parse(stdout);
}

/** undefined: there never was such an agent. */
async function agentStatus(name) {
  const { code, stdout, stderr } = await adm(["status", name, "--json"]);
  if (code === 0) return JSON.parse(stdout);
  if (/workspace not found/.test(stderr)) return undefined;
  throw new RpcError(-32603, stderr);
}

const isGone = (status) =>
  !status || ["deleting", "deleted"].includes(status.workspace.phase);

function repositoryOf(cwd) {
  let origin;
  try {
    origin = execFileSync("git", ["-C", cwd, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
  return /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(origin)?.[1];
}

// ---- sessions ----

// The session's ID is the create's operation ID, and the agent's name comes
// from it: nothing is stored here, and a create sent twice makes one agent.
// An agent that ADM has already is the session `agent:NAME`.
const EXISTING = "agent:";
const sessions = new Map();
function openSession(sessionId, cwd) {
  const session = {
    id: sessionId,
    agent: sessionId.startsWith(EXISTING)
      ? sessionId.slice(EXISTING.length)
      : `t3-${sessionId.replaceAll("-", "").slice(0, 10)}`,
    cwd,
  };
  sessions.set(sessionId, session);
  return session;
}
const sessionOf = (sessionId) => {
  const session = sessions.get(sessionId);
  if (!session) throw new RpcError(-32602, `unknown session ${sessionId}`);
  return session;
};
const update = (session, value) =>
  send({
    method: "session/update",
    params: { sessionId: session.id, update: value },
  });
const say = (session, text) =>
  update(session, {
    sessionUpdate: "agent_message_chunk",
    messageId: randomUUID(),
    content: { type: "text", text },
  });
const textBlock = (text) => [
  { type: "content", content: { type: "text", text } },
];

// ---- what Claude does, as session updates ----

const TOOL_KINDS = {
  Bash: "execute",
  Read: "read",
  Edit: "edit",
  Write: "edit",
  Glob: "search",
  Grep: "search",
};
function toolCall({ id, name, input }) {
  const path = input.file_path ?? input.path;
  const what = input.command ?? path ?? input.pattern;
  const diff =
    name === "Edit"
      ? { path, oldText: input.old_string, newText: input.new_string }
      : name === "Write"
        ? { path, oldText: null, newText: input.content }
        : undefined;
  return {
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: what ? `${name}: ${what}` : name,
    kind: TOOL_KINDS[name] ?? "other",
    status: "in_progress",
    rawInput: input,
    ...(path ? { locations: [{ path }] } : {}),
    ...(diff ? { content: [{ type: "diff", ...diff }] } : {}),
  };
}

// t3code ends the bridge at any time; what follows a transcript ends with it.
const followers = new Set();
process.on("exit", () => followers.forEach((child) => child.kill()));
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
  process.on(signal, () => process.exit(0));

/** Claude's own transcript, followed in the agent's Pod. */
function followTranscript(session) {
  // A new Claude makes its transcript a second or two after it started.
  const script =
    'cd "${ADM_CLAUDE_STATE:-/workspace/.adm/claude}/config" && ' +
    'until f=$(ls -t projects/*/*.jsonl 2>/dev/null | head -n 1); [ "$f" ]; ' +
    'do sleep 0.2; done; exec tail -n "$1" -F "$f"';
  // The first turn is all of the transcript; a later one is what comes now.
  const from = session.seen ? "0" : "+1";
  const child = spawn(
    ADM,
    ["exec", session.agent, "--", "sh", "-c", script, "follow", from],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  followers.add(child);
  child.on("close", () => followers.delete(child));
  session.seen = true;
  const open = new Set();
  createInterface({ input: child.stdout }).on("line", (line) => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry.isSidechain || !Array.isArray(entry.message?.content)) return;
    for (const block of entry.message.content) {
      if (block.type === "text" && entry.type === "assistant" && block.text) {
        session.said = true;
        say(session, block.text);
      }
      if (block.type === "tool_use" && block.name !== "AskUserQuestion") {
        open.add(block.id);
        update(session, toolCall(block));
      }
      if (block.type === "tool_result" && open.delete(block.tool_use_id)) {
        const output =
          typeof block.content === "string"
            ? block.content
            : (block.content ?? []).map((part) => part.text ?? "").join("");
        update(session, {
          sessionUpdate: "tool_call_update",
          toolCallId: block.tool_use_id,
          status: block.is_error ? "failed" : "completed",
          rawOutput: output,
          // An edit keeps its diff.
          ...(entry.toolUseResult?.structuredPatch
            ? {}
            : { content: textBlock(output) }),
        });
      }
    }
  });
  return async () => {
    // What Claude wrote last may still be on its way.
    await pause(1000);
    child.kill();
  };
}

/** `adm history`: prompts and the newest text of each turn, no tool calls. */
function followHistory(session, after) {
  let stopped = false;
  let shown;
  const read = async () => {
    const { events } = await admJson([
      "history",
      session.agent,
      "--after",
      String(after),
    ]);
    // A turn has one assistant event, and its text is replaced as Claude goes
    // on: a page after its `seq` would never show the later text.
    const text = events.findLast(({ kind }) => kind === "assistant")?.text;
    if (text && text !== shown) {
      shown = text;
      session.said = true;
      say(session, text);
    }
  };
  const polling = (async () => {
    while (!stopped) {
      await read().catch((error) => log("history:", error.message));
      await pause(POLL_MS);
    }
  })();
  return async () => {
    stopped = true;
    await polling;
    await read();
  };
}

// ---- a turn ----

/** Claude's question as a form. Its answers go back as a prompt. */
async function askPerson(session, questions) {
  if (!clientCapabilities.elicitation?.form) {
    say(session, `The agent asks:\n\n${JSON.stringify(questions, null, 2)}`);
    return undefined;
  }
  const properties = Object.fromEntries(
    questions.map((question, index) => {
      const choices = (question.options ?? []).map((option) => ({
        const: option.label,
        title: option.label,
        ...(option.description ? { description: option.description } : {}),
      }));
      const field = !choices.length
        ? { type: "string" }
        : question.multiSelect
          ? { type: "array", items: { anyOf: choices } }
          : { type: "string", oneOf: choices };
      return [
        `q${index}`,
        {
          ...field,
          title: question.header ?? `Question ${index + 1}`,
          description: question.question,
        },
      ];
    }),
  );
  const answer = await callClient("elicitation/create", {
    sessionId: session.id,
    mode: "form",
    message: "The agent has a question",
    requestedSchema: {
      type: "object",
      properties,
      required: Object.keys(properties),
    },
  });
  if (answer.action !== "accept") return undefined;
  return questions
    .map(
      (question, index) =>
        `${question.question}\n${[answer.content[`q${index}`]].flat().join(", ")}`,
    )
    .join("\n\n");
}

/** Waits for a turn no `adm prompt --wait` waits for: the create's, or a long one. */
async function turnEnd(session) {
  for (;;) {
    const status = await agentStatus(session.agent);
    if (isGone(status)) throw new RpcError(-32603, `${session.agent} is gone`);
    const activity = status.agent;
    if (activity.status === "error")
      return { status: "failed", error: activity.error };
    if (activity.status === "waiting")
      return { status: "waiting", pendingQuestions: activity.pendingQuestions };
    if (activity.status === "idle") {
      const { events } = await admJson(["history", session.agent]);
      if (events.length && events.at(-1).kind !== "user")
        return { status: "completed", reply: events.at(-1).text };
    }
    await pause(POLL_MS);
  }
}

async function createAgent(session, text, signal, operationId) {
  const repository = repositoryOf(session.cwd);
  // t3code writes titles and commit messages with a hidden session in an empty
  // folder. Without this, each of those would be a Pod.
  if (!repository)
    throw new RpcError(
      -32602,
      `${session.cwd} has no GitHub origin, so there is no repository for an ADM agent`,
    );
  const toolCallId = `create-${session.id}`;
  update(session, {
    sessionUpdate: "tool_call",
    toolCallId,
    title: `Start ADM agent ${session.agent} on ${repository}`,
    kind: "other",
    status: "in_progress",
  });
  // t3code shows a call's title, and its text only when it is opened.
  const show = (status, words) =>
    update(session, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      title: `ADM agent on ${repository}: ${words.split("\n")[0]}`,
      content: textBlock(words),
    });
  try {
    const args = ["create", session.agent, "--operation-id", operationId];
    args.push("--harness", "claude", "--repo", repository, "--prompt", text);
    const workspace = await admJson([...args, "--no-attach", "--json"], {
      onStderr: (words) => show("in_progress", words.trim()),
    });
    let phase = workspace.phase;
    while (phase !== "ready") {
      if (signal.aborted) {
        show("failed", "stopped before the agent started");
        return false;
      }
      if (["failed", "deleting", "deleted"].includes(phase))
        throw new RpcError(-32603, `${session.agent} is ${phase}`);
      show("in_progress", `${session.agent} is ${phase}`);
      await pause(POLL_MS);
      phase = (await agentStatus(session.agent))?.workspace.phase ?? "failed";
    }
    show(
      "completed",
      `${session.agent} is ready. Open it with adm ${session.agent}`,
    );
    return true;
  } catch (error) {
    show("failed", error.message);
    throw error;
  }
}

async function runTurn(session, text, signal) {
  session.said = false;
  let following;
  // Once, also when the turn fails.
  const stopFollowing = async () => {
    const stop = following;
    following = undefined;
    await stop?.();
  };
  try {
    await followTurn();
  } finally {
    await stopFollowing();
  }

  async function followTurn() {
    let turn;
    const status = await agentStatus(session.agent);
    if (isGone(status)) {
      if (session.id.startsWith(EXISTING))
        throw new RpcError(-32603, `${session.agent} is gone`);
      // The create of an agent that is gone would only be answered again.
      const operationId = status ? randomUUID() : session.id;
      session.seen = false;
      session.creating = true;
      try {
        if (!(await createAgent(session, text, signal, operationId))) return;
      } finally {
        session.creating = false;
      }
      following =
        STREAM === "history"
          ? followHistory(session, 0)
          : followTranscript(session);
      turn = await turnEnd(session);
    } else {
      session.seen = true;
      turn = { status: "prompt", text };
    }
    for (;;) {
      if (turn.status === "prompt") {
        const { nextAfter } =
          STREAM === "history"
            ? await admJson(["history", session.agent])
            : { nextAfter: 0 };
        following ??=
          STREAM === "history"
            ? followHistory(session, nextAfter)
            : followTranscript(session);
        const args = ["prompt", session.agent, turn.text, "--wait"];
        ({ turn } = await promptAgent(args));
        if (turn.status === "running") turn = await turnEnd(session);
      }
      if (
        turn.status === "waiting" &&
        turn.pendingQuestions &&
        !signal.aborted
      ) {
        const answer = await askPerson(session, turn.pendingQuestions);
        // ADM can't answer Claude's question: close it, then say the answer.
        await admJson(["abort", session.agent, "--json"]);
        if (answer === undefined) break;
        turn = {
          status: "prompt",
          text: `My answer to your question:\n\n${answer}`,
        };
        continue;
      }
      break;
    }
    await stopFollowing();
    if (signal.aborted) return;
    if (turn.status === "failed") throw new RpcError(-32603, turn.error);
    if (!session.said && turn.reply) say(session, turn.reply);
  }
}

/** With --json, adm prints the turn and exits 1 for one that is not over. */
async function promptAgent(args) {
  const { stdout, stderr } = await adm([
    ...args,
    "--timeout",
    TURN_LIMIT,
    "--json",
  ]);
  if (!stdout.trim()) throw new RpcError(-32603, stderr);
  return JSON.parse(stdout);
}

/**
 * t3code puts how to use its own MCP tools before a session's first prompt,
 * 6.7k characters. They run on its host, where the agent in the Pod can't
 * reach them.
 */
const withoutClientTools = (text) =>
  text
    .replace(
      /<(t3_code_instructions|runtime_info|pull_request_linking)>[\s\S]*?<\/\1>/g,
      "",
    )
    .replace(/<\/?user_request>/g, "")
    .trim();

// ---- what the client calls ----

const methods = {
  initialize(params) {
    clientCapabilities = params.clientCapabilities ?? {};
    return {
      protocolVersion: 1,
      agentInfo: { name: "adm-acp", title: "ADM", version: "0.0.0-spike" },
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      authMethods: [],
    };
  },
  // No agent yet: t3code opens sessions it never prompts, to look at them.
  "session/new"({ cwd }) {
    return { sessionId: openSession(randomUUID(), cwd).id };
  },
  "session/resume"({ sessionId, cwd }) {
    openSession(sessionId, cwd);
    return {};
  },
  async "session/list"({ cwd }) {
    const agents = await admJson(["list", "--json"]);
    return {
      sessions: agents
        .filter(({ harness }) => harness === "claude")
        .map(({ name, role, phase }) => ({
          sessionId: EXISTING + name,
          cwd: cwd ?? process.cwd(),
          title: `${name} (${role}, ${phase})`,
        })),
    };
  },
  // Also sent when a thread is idle for 2 minutes, so it can't mean "delete".
  // The agent goes on without a client. `adm destroy` ends it.
  "session/close"({ sessionId }) {
    sessions.delete(sessionId);
    return {};
  },
  async "session/prompt"({ sessionId, prompt }) {
    const session = sessionOf(sessionId);
    const text = withoutClientTools(
      prompt
        .map((block) =>
          block.type === "text"
            ? block.text
            : block.type === "resource_link"
              ? block.uri
              : (block.resource?.text ?? ""),
        )
        .join("\n"),
    );
    session.turn = new AbortController();
    const { signal } = session.turn;
    try {
      await runTurn(session, text, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    return { stopReason: signal.aborted ? "cancelled" : "end_turn" };
  },
  async "session/cancel"({ sessionId }) {
    const session = sessionOf(sessionId);
    session.turn?.abort();
    const status = await agentStatus(session.agent);
    if (isGone(status)) return;
    if (status.workspace.phase === "ready")
      await admJson(["abort", session.agent, "--json"]);
    // One that waits for a slot would still start on its task later. Only one
    // this turn creates: any other that isn't ready has work to lose.
    else if (session.creating)
      await admJson(["destroy", session.agent, "--json"]);
  },
};

const lines = createInterface({ input: process.stdin });
lines.on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined) {
    const call = calls.get(id);
    calls.delete(id);
    if (error) call?.reject(new RpcError(error.code, error.message));
    else call?.resolve(result);
    return;
  }
  try {
    if (!Object.hasOwn(methods, method))
      throw new RpcError(-32601, `${method} is not supported`);
    const answer = await methods[method](params ?? {});
    if (id !== undefined) send({ id, result: answer });
  } catch (failure) {
    log(`${method}: ${failure.message}`);
    if (id !== undefined)
      send({
        id,
        error: { code: failure.code ?? -32603, message: failure.message },
      });
  }
});
lines.on("close", () => process.exit(0));
