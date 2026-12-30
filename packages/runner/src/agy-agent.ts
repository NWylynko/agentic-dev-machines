// Drives Google's Antigravity CLI (`agy acp`) as a child process over
// newline-delimited JSON-RPC 2.0 (Agent Client Protocol) on stdin/stdout
// (ADM-393). Exposes the same core session surface as ClaudeCodeSession
// (input, status, abort, history, historyLength, waitForTurn) so runner routes
// can sit in front of either harness.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import {
  ApiError,
  type HistoryEvent,
  type HistoryPage,
  type InputResult,
  type PendingQuestion,
  type TurnOutcome,
  type WhenBusy,
  type WorkspaceConfig,
} from "./types.ts";

const ABORT_DEADLINE_MS = 15_000;
const STDERR_MAX_LINES = 20;
const STDERR_MAX_LINE_CHARS = 500;
const MAX_ERROR_CHARS = 2_000;
const MAX_NOTED_INPUTS = 64;
const MAX_CACHED_INPUTS = 256;

export type AgyAgentStatus = {
  status: "starting" | "idle" | "running" | "waiting" | "error";
  error?: string;
  waitingFor?: string;
  pendingQuestions?: PendingQuestion[];
  sessionId?: string;
};

export type AgySessionOptions = {
  /** Executable to run (default: process.env.ADM_AGY_BIN ?? "agy"). */
  command?: string;
  /** State directory for session.json and inputs.json. */
  stateDirectory?: string;
  /** Additional environment variables for the child process. */
  env?: NodeJS.ProcessEnv;
  /** Maximum time abort() waits for agy to become idle after session/cancel. */
  abortDeadlineMs?: number;
};

type NotedInput = {
  requestId: string;
  /** SHA-256 hex digest of the trimmed prompt; never the prompt text itself. */
  text: string;
  result: InputResult;
};

type JsonRpcId = number | string;

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type SessionUpdate = {
  sessionUpdate?: string;
  messageId?: string;
  content?: { type?: string; text?: string };
  toolCallId?: string;
  name?: string;
  status?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  used?: number;
  size?: number;
};

type PendingRpc = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
};

type AgyProcess = {
  child: ChildProcess;
  pendingRpc: Map<JsonRpcId, PendingRpc>;
  openPrompts: Set<JsonRpcId>;
  cancelledTurn: boolean;
  stderrLines: string[];
  stderrPartial: string;
  closing: boolean;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveClosed: () => void;
};

export function agyStateDirectory(config: WorkspaceConfig) {
  if (!config.localRoot)
    throw new Error(`Workspace ${config.id} has no localRoot for agy's state`);
  return process.env.ADM_AGY_STATE ?? join(config.localRoot, ".adm", "agy");
}

export class AgySession {
  readonly config: WorkspaceConfig;
  readonly state: string;
  private readonly cwd: string;
  private readonly command: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly abortDeadlineMs: number;
  private readonly stateEvents = new EventEmitter().setMaxListeners(0);

  private proc?: AgyProcess;
  private ready = false;
  private startPromise?: Promise<void>;
  private sessionId?: string;
  private exitError?: string;
  private turnError?: string;
  private nextRpcId = 1;
  private historyState = new HistoryAccumulator();
  private replayTarget?: HistoryAccumulator;
  private deliveredInputs = new Map<string, InputResult>();
  private admission: Promise<unknown> = Promise.resolve();

  constructor(config: WorkspaceConfig, options?: AgySessionOptions) {
    this.config = config;
    const cwd = config.cwd ?? config.localRoot;
    if (!cwd)
      throw new Error(`Workspace ${config.id} has no cwd or localRoot for agy`);
    this.cwd = cwd;
    this.state = options?.stateDirectory ?? agyStateDirectory(config);
    this.command = options?.command ?? process.env.ADM_AGY_BIN ?? "agy";
    this.env = options?.env;
    this.abortDeadlineMs = options?.abortDeadlineMs ?? ABORT_DEADLINE_MS;
  }

  /**
   * Starts the single `agy acp` process for this workspace if not already
   * running. Creates a session on first start and saves its ID; subsequent
   * starts load that session and replay its history via `session/load`.
   */
  async start(): Promise<void> {
    if (this.proc && this.ready && !this.proc.closed) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.ready = false;
    this.exitError = undefined;
    this.turnError = undefined;
    this.emitChange();

    await mkdir(this.state, { recursive: true });
    const proc = this.spawnProcess();
    this.proc = proc;

    try {
      await this.request(proc, "initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
      });

      const saved = await readStateFile<{ sessionId?: string }>(
        join(this.state, "session.json"),
      );
      if (saved?.sessionId) {
        this.replayTarget = new HistoryAccumulator();
        await this.request(proc, "session/load", {
          sessionId: saved.sessionId,
          cwd: this.cwd,
          mcpServers: [],
        });
        this.historyState = this.replayTarget;
        this.replayTarget = undefined;
        this.sessionId = saved.sessionId;
      } else {
        const created = (await this.request(proc, "session/new", {
          cwd: this.cwd,
          mcpServers: [],
        })) as { sessionId?: unknown } | undefined;
        if (typeof created?.sessionId !== "string" || !created.sessionId)
          throw new Error("agy session/new did not return a sessionId");
        this.sessionId = created.sessionId;
        await writeStateFile(join(this.state, "session.json"), {
          sessionId: this.sessionId,
        });
      }

      if (this.config.model?.id) {
        await this.request(proc, "session/set_model", {
          sessionId: this.sessionId,
          modelId: this.config.model.id,
        });
      }

      this.ready = true;
      this.emitChange();
    } catch (error) {
      this.replayTarget = undefined;
      if (!this.exitError && !proc.closing)
        this.exitError = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, MAX_ERROR_CHARS);
      if (this.proc === proc) {
        this.proc = undefined;
        this.terminate(proc);
      }
      this.emitChange();
      throw error;
    }
  }

  /** Stops the child process cleanly without marking an unexpected exit. */
  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = undefined;
    this.ready = false;
    this.replayTarget = undefined;
    if (!proc) return;
    this.terminate(proc);
    await proc.closedPromise;
    this.emitChange();
  }

  async status(): Promise<AgyAgentStatus> {
    const sessionId = this.sessionId;
    if (this.startPromise)
      return { status: "starting", ...(sessionId ? { sessionId } : {}) };
    if (this.exitError)
      return {
        status: "error",
        error: this.exitError,
        ...(sessionId ? { sessionId } : {}),
      };
    if (!this.proc || !this.ready)
      return { status: "starting", ...(sessionId ? { sessionId } : {}) };
    if (this.proc.openPrompts.size > 0)
      return { status: "running", ...(sessionId ? { sessionId } : {}) };
    if (this.turnError)
      return {
        status: "error",
        error: this.turnError,
        ...(sessionId ? { sessionId } : {}),
      };
    if (this.historyState.pendingQuestion)
      return {
        status: "waiting",
        waitingFor: "ask_question",
        ...(this.historyState.pendingQuestion.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    return { status: "idle", ...(sessionId ? { sessionId } : {}) };
  }

  /**
   * Sends a prompt to agy. While a turn is running, a new prompt steers it
   * (unless `whenBusy === "reject"`). A `requestId` already taken is never
   * sent twice, including after a runner restart. If agy had exited, this
   * starts it again on the saved conversation.
   */
  async input(
    text: string,
    requestId?: string,
    whenBusy: WhenBusy = "steer",
  ): Promise<InputResult> {
    if (!text.trim())
      throw new ApiError(400, "INVALID_MESSAGE", "Input requires text");
    return this.serializedAdmission(async () => {
      if (requestId) {
        const cached = this.deliveredInputs.get(requestId);
        if (cached) return cached;
        const beforeRestart = await this.deliveredBeforeRestart(
          requestId,
          text,
        );
        if (beforeRestart) {
          this.rememberInput(requestId, beforeRestart);
          return beforeRestart;
        }
      }

      if (!this.proc || !this.ready || this.proc.closed) await this.start();
      const proc = this.proc;
      if (!proc || !this.sessionId)
        throw new ApiError(
          409,
          "AGY_NOT_READY",
          this.exitError ?? "agy is not running",
        );

      const inTurn = proc.openPrompts.size > 0;
      if (inTurn && whenBusy === "reject")
        throw new ApiError(
          409,
          "AGENT_BUSY",
          "agy is working on a turn; send with whenBusy steer or followUp to steer it",
        );

      this.turnError = undefined;
      this.historyState.addUser(text);
      const result: InputResult = { status: "admitted", queued: inTurn };
      if (requestId) {
        await this.noteInput({ requestId, text: textDigest(text), result });
        this.rememberInput(requestId, result);
      }

      const id = this.nextRpcId++;
      proc.openPrompts.add(id);
      this.emitChange();

      this.requestWithId(proc, id, "session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      }).then(
        (response) => {
          if (this.proc !== proc) return;
          proc.openPrompts.delete(id);
          const stopReason = (response as { stopReason?: string } | undefined)
            ?.stopReason;
          if (stopReason === "cancelled") {
            proc.cancelledTurn = true;
          } else if (stopReason && stopReason !== "end_turn") {
            this.turnError = `agy stopped the turn (${stopReason})`;
          }
          if (proc.openPrompts.size === 0 && proc.cancelledTurn) {
            proc.cancelledTurn = false;
            this.historyState.addInterrupted();
          }
          this.emitChange();
        },
        (error: unknown) => {
          if (this.proc !== proc) return;
          proc.openPrompts.delete(id);
          if (!proc.closed)
            this.turnError = (
              error instanceof Error ? error.message : String(error)
            ).slice(0, MAX_ERROR_CHARS);
          this.emitChange();
        },
      );

      return result;
    });
  }

  /**
   * Cancels the running turn (`session/cancel` notification) and returns once
   * agy is idle (no open `session/prompt` requests remain).
   */
  async abort(): Promise<AgyAgentStatus> {
    const proc = this.proc;
    if (!proc || !this.ready || proc.openPrompts.size === 0) {
      this.historyState.clearPendingQuestion();
      this.turnError = undefined;
      this.emitChange();
      return this.status();
    }
    this.notify(proc, "session/cancel", { sessionId: this.sessionId });
    await this.waitUntil(
      () => this.proc !== proc || proc.openPrompts.size === 0,
      this.abortDeadlineMs,
      () =>
        new ApiError(
          504,
          "AGY_ABORT_UNCONFIRMED",
          `agy is not idle ${this.abortDeadlineMs / 1000} s after session/cancel`,
        ),
    );
    return this.status();
  }

  async historyLength(): Promise<number> {
    return this.historyState.events.length;
  }

  async history(page: HistoryPage) {
    const all = this.historyState.events;
    const total = all.length;
    const from =
      "last" in page
        ? Math.max(0, total - page.last)
        : Math.min(page.after, total);
    const to =
      "last" in page ? total : Math.min(page.after + page.limit, total);
    const events = all
      .slice(from, to)
      .map((event, index) => ({ seq: from + index + 1, ...event }));
    if ("last" in page)
      return {
        harness: "agy" as const,
        events,
        nextAfter: events.at(-1)?.seq ?? 0,
        hasMore: false as const,
        hasEarlier: from > 0,
      };
    const nextAfter = events.at(-1)?.seq ?? page.after;
    return {
      harness: "agy" as const,
      events,
      nextAfter,
      hasMore: nextAfter < total,
    };
  }

  /**
   * Waits for the turn after history position `before` to finish, returning
   * the final reply, pending question, error, or `{ status: "running" }` if
   * `waitMs` elapses first.
   */
  async waitForTurn(before: number, waitMs: number): Promise<TurnOutcome> {
    const initial = this.turnOutcome(before);
    if (initial) return initial;
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome: TurnOutcome) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stateEvents.off("change", check);
        resolve(outcome);
      };
      const check = () => {
        const outcome = this.turnOutcome(before);
        if (outcome) finish(outcome);
      };
      const timer = setTimeout(() => finish({ status: "running" }), waitMs);
      this.stateEvents.on("change", check);
      check();
    });
  }

  private turnOutcome(before: number): TurnOutcome | undefined {
    if (this.startPromise) return undefined;
    if (this.exitError)
      return {
        status: "failed",
        seq: this.historyState.events.length,
        error: this.exitError,
      };
    if (!this.proc || !this.ready) return undefined;
    if (this.proc.openPrompts.size > 0) return undefined;
    if (this.turnError)
      return {
        status: "failed",
        seq: this.historyState.events.length,
        error: this.turnError,
      };
    if (this.historyState.pendingQuestion)
      return {
        status: "waiting",
        ...(this.historyState.pendingQuestion.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
      };
    const events = this.historyState.events;
    if (events.length <= before) return undefined;
    const last = events.at(-1)!;
    if (last.kind === "assistant")
      return { status: "completed", seq: events.length, reply: last.text };
    if (last.kind === "interrupted")
      return {
        status: "failed",
        seq: events.length,
        error: "The turn was interrupted",
      };
    // Turn finished `end_turn` without emitting assistant text.
    return { status: "completed", seq: events.length, reply: "" };
  }

  private spawnProcess(): AgyProcess {
    const child = spawn(
      this.command,
      ["acp", "--dangerously-skip-permissions"],
      {
        cwd: this.cwd,
        env: this.env ? { ...process.env, ...this.env } : process.env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const proc: AgyProcess = {
      child,
      pendingRpc: new Map(),
      openPrompts: new Set(),
      cancelledTurn: false,
      stderrLines: [],
      stderrPartial: "",
      closing: false,
      closed: false,
      closedPromise,
      resolveClosed,
    };

    child.stdin.on("error", () => {
      // EPIPE if agy exited before a write finished; `close` reports the exit.
    });

    let stdoutBuffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newline: number;
      while ((newline = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.trim()) this.handleLine(proc, line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      proc.stderrPartial += chunk;
      let newline: number;
      while ((newline = proc.stderrPartial.indexOf("\n")) >= 0) {
        const line = proc.stderrPartial.slice(0, newline).replace(/\r$/, "");
        proc.stderrPartial = proc.stderrPartial.slice(newline + 1);
        pushStderrLine(proc, line);
      }
    });

    child.on("error", (error: Error) => {
      this.onProcessEnd(proc, `agy failed to start: ${error.message}`);
    });
    child.on("close", (code, signal) => {
      if (proc.stderrPartial.trim()) {
        pushStderrLine(proc, proc.stderrPartial);
        proc.stderrPartial = "";
      }
      const detail =
        code !== null
          ? `agy exited with code ${code}`
          : `agy exited on signal ${signal ?? "unknown"}`;
      const tail = proc.stderrLines.join("\n");
      const message = tail ? `${detail}; stderr:\n${tail}` : detail;
      this.onProcessEnd(proc, message);
    });

    return proc;
  }

  private onProcessEnd(proc: AgyProcess, reason: string) {
    if (proc.closed) return;
    proc.closed = true;
    const message = reason.slice(0, MAX_ERROR_CHARS);
    const error = new Error(message);
    for (const pending of proc.pendingRpc.values()) pending.reject(error);
    proc.pendingRpc.clear();
    proc.openPrompts.clear();
    if (this.proc === proc) {
      this.proc = undefined;
      this.ready = false;
      if (!proc.closing) this.exitError = message;
      this.emitChange();
    }
    proc.resolveClosed();
  }

  private terminate(proc: AgyProcess) {
    proc.closing = true;
    if (proc.closed) return;
    const error = new Error("agy session closed");
    for (const pending of proc.pendingRpc.values()) pending.reject(error);
    proc.pendingRpc.clear();
    proc.openPrompts.clear();
    try {
      proc.child.stdin?.end();
      proc.child.kill();
    } catch {
      // already exited
    }
  }

  private handleLine(proc: AgyProcess, line: string) {
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(line) as JsonRpcMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    // Request from agy: answer with Method Not Found so agy never hangs.
    if (typeof msg.method === "string" && msg.id !== undefined) {
      this.sendMessage(proc, {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
      return;
    }

    // Response to our request.
    if (msg.method === undefined && msg.id !== undefined) {
      const pending = proc.pendingRpc.get(msg.id);
      if (!pending) return;
      proc.pendingRpc.delete(msg.id);
      if (msg.error) {
        const text =
          msg.error.message ?? `JSON-RPC error ${msg.error.code ?? "unknown"}`;
        pending.reject(new Error(text));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Notification from agy.
    if (msg.method === "session/update") {
      if (this.proc !== proc) return;
      const update = msg.params?.update as SessionUpdate | undefined;
      if (!update || typeof update !== "object") return;
      if (this.replayTarget) {
        this.replayTarget.applyUpdate(update, true);
      } else {
        this.historyState.applyUpdate(update, false);
        this.emitChange();
      }
    }
  }

  private request(
    proc: AgyProcess,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return this.requestWithId(proc, this.nextRpcId++, method, params);
  }

  private requestWithId(
    proc: AgyProcess,
    id: JsonRpcId,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (proc.closed)
      return Promise.reject(new Error(this.exitError ?? "agy is not running"));
    return new Promise((resolve, reject) => {
      proc.pendingRpc.set(id, { resolve, reject });
      this.sendMessage(proc, { jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(
    proc: AgyProcess,
    method: string,
    params: Record<string, unknown>,
  ) {
    this.sendMessage(proc, { jsonrpc: "2.0", method, params });
  }

  private sendMessage(proc: AgyProcess, msg: Record<string, unknown>) {
    if (proc.closed || !proc.child.stdin || proc.child.stdin.destroyed) return;
    proc.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private emitChange() {
    this.stateEvents.emit("change");
  }

  private waitUntil(
    condition: () => boolean,
    deadlineMs: number,
    onTimeout: () => Error,
  ): Promise<void> {
    if (condition()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stateEvents.off("change", check);
        fn();
      };
      const check = () => {
        if (condition()) finish(resolve);
      };
      const timer = setTimeout(
        () => finish(() => reject(onTimeout())),
        deadlineMs,
      );
      this.stateEvents.on("change", check);
      check();
    });
  }

  private serializedAdmission<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.admission.then(fn);
    this.admission = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private rememberInput(requestId: string, result: InputResult) {
    this.deliveredInputs.set(requestId, result);
    if (this.deliveredInputs.size > MAX_CACHED_INPUTS)
      this.deliveredInputs.delete(this.deliveredInputs.keys().next().value!);
  }

  private async deliveredBeforeRestart(requestId: string, text: string) {
    const digest = textDigest(text);
    const noted = (await this.notedInputs()).find(
      (entry) => entry.requestId === requestId && entry.text === digest,
    );
    return noted?.result;
  }

  private async notedInputs(): Promise<NotedInput[]> {
    return (
      (await readStateFile<NotedInput[]>(join(this.state, "inputs.json"))) ?? []
    );
  }

  private async noteInput(input: NotedInput) {
    await mkdir(this.state, { recursive: true });
    const inputs = [
      ...(await this.notedInputs()).filter(
        ({ requestId }) => requestId !== input.requestId,
      ),
      input,
    ].slice(-MAX_NOTED_INPUTS);
    await writeStateFile(join(this.state, "inputs.json"), inputs);
  }
}

class HistoryAccumulator {
  readonly events: HistoryEvent[] = [];
  pendingQuestion?: { toolCallId: string; questions?: PendingQuestion[] };
  private lastUserMessageId?: string;
  private lastAssistantMessageId?: string;
  private sawBreakSinceAssistant = false;

  addUser(text: string, messageId?: string) {
    this.pendingQuestion = undefined;
    this.lastAssistantMessageId = undefined;
    this.sawBreakSinceAssistant = false;
    const last = this.events.at(-1);
    if (
      messageId !== undefined &&
      messageId === this.lastUserMessageId &&
      last?.kind === "user"
    ) {
      last.text += text;
      return;
    }
    this.events.push({ kind: "user", text });
    this.lastUserMessageId = messageId;
  }

  addAssistantChunk(text: string, messageId?: string) {
    if (!text) return;
    this.lastUserMessageId = undefined;
    const last = this.events.at(-1);
    const sameMessage =
      last?.kind === "assistant" &&
      (messageId !== undefined
        ? messageId === this.lastAssistantMessageId
        : this.lastAssistantMessageId === undefined &&
          !this.sawBreakSinceAssistant);
    if (sameMessage) {
      last.text += text;
      return;
    }
    // Keep only the latest assistant reply of a turn, matching ClaudeCodeSession.
    if (last?.kind === "assistant") {
      this.events[this.events.length - 1] = { kind: "assistant", text };
    } else {
      this.events.push({ kind: "assistant", text });
    }
    this.lastAssistantMessageId = messageId;
    this.sawBreakSinceAssistant = false;
  }

  addInterrupted() {
    this.lastUserMessageId = undefined;
    this.lastAssistantMessageId = undefined;
    this.sawBreakSinceAssistant = false;
    if (this.events.at(-1)?.kind !== "interrupted")
      this.events.push({ kind: "interrupted" });
  }

  clearPendingQuestion() {
    this.pendingQuestion = undefined;
  }

  applyUpdate(update: SessionUpdate, isReplay: boolean) {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk") {
      if (!isReplay) return;
      const text =
        update.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && text.length > 0)
        this.addUser(text, update.messageId);
      return;
    }
    if (kind === "agent_message_chunk") {
      const text =
        update.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && text.length > 0)
        this.addAssistantChunk(text, update.messageId);
      return;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.sawBreakSinceAssistant = true;
      const toolCallId = update.toolCallId;
      if (update.name === "ask_question" && update.status === "pending") {
        this.pendingQuestion = {
          toolCallId: toolCallId ?? "",
          questions: parsePendingQuestions(update.rawInput ?? update.args),
        };
      } else if (
        this.pendingQuestion &&
        toolCallId &&
        toolCallId === this.pendingQuestion.toolCallId &&
        update.status !== "in_progress" &&
        update.status !== "pending"
      ) {
        this.pendingQuestion = undefined;
      }
    }
  }
}

function parsePendingQuestions(
  input: Record<string, unknown> | undefined,
): PendingQuestion[] | undefined {
  const raw = input?.questions;
  if (!Array.isArray(raw)) return undefined;
  const parsed: PendingQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Record<string, unknown>;
    if (
      typeof candidate.question !== "string" ||
      !Array.isArray(candidate.options)
    )
      continue;
    const options = candidate.options.flatMap((option) => {
      if (typeof option === "string") return [{ label: option }];
      if (
        option &&
        typeof option === "object" &&
        typeof (option as { label?: unknown }).label === "string"
      ) {
        const obj = option as { label: string; description?: unknown };
        return [
          {
            label: obj.label,
            ...(typeof obj.description === "string"
              ? { description: obj.description }
              : {}),
          },
        ];
      }
      return [];
    });
    const multiSelect =
      typeof candidate.multiSelect === "boolean"
        ? candidate.multiSelect
        : typeof candidate.is_multi_select === "boolean"
          ? candidate.is_multi_select
          : undefined;
    parsed.push({
      ...(typeof candidate.header === "string"
        ? { header: candidate.header }
        : {}),
      question: candidate.question,
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      options,
    });
  }
  return parsed.length ? parsed : undefined;
}

function pushStderrLine(proc: AgyProcess, raw: string) {
  const line = raw.trimEnd();
  if (!line) return;
  proc.stderrLines.push(line.slice(0, STDERR_MAX_LINE_CHARS));
  if (proc.stderrLines.length > STDERR_MAX_LINES) proc.stderrLines.shift();
}

const textDigest = (text: string) =>
  createHash("sha256").update(text.trim()).digest("hex");
