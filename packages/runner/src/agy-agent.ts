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

const START_DEADLINE_MS = Number(
  process.env.ADM_AGY_START_DEADLINE_MS ?? 60_000,
);
const ABORT_DEADLINE_MS = 15_000;
const KILL_GRACE_MS = 5_000;
const STDERR_MAX_LINES = 20;
const STDERR_MAX_LINE_CHARS = 500;
const MAX_ERROR_CHARS = 2_000;
const MAX_NOTED_INPUTS = 64;
const MAX_CACHED_INPUTS = 256;
const MAX_TRACKED_TURNS = 64;

export type AgyAgentStatus = {
  status: "starting" | "idle" | "running" | "waiting" | "error";
  error?: string;
  waitingFor?: string;
  pendingQuestions?: PendingQuestion[];
  sessionId?: string;
};

export type AgyInputResult = InputResult & {
  /** Identifies the turn this prompt started or steered, for `waitForTurn()`. */
  turnId: number;
};

export type AgySessionOptions = {
  /** Executable to run (default: process.env.ADM_AGY_BIN ?? "agy"). */
  command?: string;
  /** State directory for session.json and inputs.json. */
  stateDirectory?: string;
  /** Additional environment variables for the child process. */
  env?: NodeJS.ProcessEnv;
  /** Maximum time start() waits for agy to finish initialize + load/new + set_model. */
  startDeadlineMs?: number;
  /** Maximum time abort() waits for agy to become idle after session/cancel. */
  abortDeadlineMs?: number;
  /** Grace period after SIGTERM before close()/failure escalates to SIGKILL. */
  killGraceMs?: number;
};

type NotedInput = {
  requestId: string;
  sessionId: string;
  /** SHA-256 hex digest of the trimmed prompt; never the prompt text itself. */
  text: string;
  /** Number of user prompts already in the session before this prompt. */
  userOffset: number;
  result: InputResult;
};

type TurnRecord = {
  id: number;
  openPrompts: Set<JsonRpcId>;
  cancelled: boolean;
  error?: string;
  hasReply: boolean;
  outcome?: TurnOutcome;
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
  stderrLines: string[];
  stderrPartial: string;
  closing: boolean;
  closed: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  closedPromise: Promise<void>;
  resolveClosed: () => void;
};

class SessionClosedError extends Error {
  constructor() {
    super("agy session closed");
  }
}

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
  private readonly startDeadlineMs: number;
  private readonly abortDeadlineMs: number;
  private readonly killGraceMs: number;
  private readonly stateEvents = new EventEmitter().setMaxListeners(0);

  private proc?: AgyProcess;
  private exiting?: Promise<void>;
  private epoch = 0;
  private ready = false;
  private startPromise?: Promise<void>;
  private startEpoch = -1;
  private sessionId?: string;
  private exitError?: string;
  private turnError?: string;
  private nextRpcId = 1;
  private nextTurnId = 1;
  private activeTurn?: TurnRecord;
  private turns = new Map<number, TurnRecord>();
  private historyState = new HistoryAccumulator();
  private replayTarget?: HistoryAccumulator;
  private replayedUsers: { digest: string; eventIndex: number }[] = [];
  private deliveredInputs = new Map<string, AgyInputResult>();
  private operationQueue: Promise<unknown> = Promise.resolve();

  constructor(config: WorkspaceConfig, options?: AgySessionOptions) {
    this.config = config;
    const cwd = config.cwd ?? config.localRoot;
    if (!cwd)
      throw new Error(`Workspace ${config.id} has no cwd or localRoot for agy`);
    this.cwd = cwd;
    this.state = options?.stateDirectory ?? agyStateDirectory(config);
    this.command = options?.command ?? process.env.ADM_AGY_BIN ?? "agy";
    this.env = options?.env;
    this.startDeadlineMs = options?.startDeadlineMs ?? START_DEADLINE_MS;
    this.abortDeadlineMs = options?.abortDeadlineMs ?? ABORT_DEADLINE_MS;
    this.killGraceMs = options?.killGraceMs ?? KILL_GRACE_MS;
  }

  /**
   * Starts the single `agy acp` process for this workspace if not already
   * running. Waits for any previous process to exit before spawning a new one.
   * Creates a session on first start and saves its ID; subsequent starts load
   * that session and replay its history via `session/load`.
   */
  async start(): Promise<void> {
    for (;;) {
      if (this.proc && this.ready && !this.proc.closed) return;
      if (this.startPromise) {
        if (this.startEpoch === this.epoch) return this.startPromise;
        await this.startPromise.catch(() => {});
        continue;
      }
      const myEpoch = this.epoch;
      this.startEpoch = myEpoch;
      const promise = this.doStart(myEpoch).finally(() => {
        if (this.startPromise === promise) this.startPromise = undefined;
      });
      this.startPromise = promise;
      return promise;
    }
  }

  private async doStart(myEpoch: number): Promise<void> {
    this.ready = false;
    this.exitError = undefined;
    this.turnError = undefined;
    this.emitChange();

    let proc: AgyProcess | undefined;
    let rejectAbort!: (error: Error) => void;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    abortPromise.catch(() => {});

    const onClose = () => {
      if (this.epoch !== myEpoch) rejectAbort(new SessionClosedError());
    };
    this.stateEvents.on("close", onClose);

    const deadline = setTimeout(() => {
      const message = `agy did not become ready within ${this.startDeadlineMs / 1000} s`;
      const timeoutError = new ApiError(504, "AGY_START_TIMEOUT", message);
      if (this.epoch === myEpoch) this.exitError = message;
      rejectAbort(timeoutError);
      if (proc) {
        if (this.proc === proc) this.proc = undefined;
        this.trackExiting(this.terminate(proc, timeoutError));
      }
    }, this.startDeadlineMs);

    const checkAlive = () => {
      if (this.epoch !== myEpoch) throw new SessionClosedError();
    };
    const guarded = async <T>(work: Promise<T>): Promise<T> => {
      const value = await Promise.race([work, abortPromise]);
      checkAlive();
      return value;
    };

    try {
      await guarded(this.waitForExiting());
      await guarded(mkdir(this.state, { recursive: true }));
      checkAlive();

      proc = this.spawnProcess();
      this.proc = proc;

      await guarded(
        this.request(proc, "initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
        }),
      );

      const saved = await guarded(
        readStateFile<{ sessionId?: string }>(join(this.state, "session.json")),
      );
      if (saved?.sessionId) {
        const target = new HistoryAccumulator();
        this.replayTarget = target;
        await guarded(
          this.request(proc, "session/load", {
            sessionId: saved.sessionId,
            cwd: this.cwd,
            mcpServers: [],
          }),
        );
        this.historyState = target;
        this.replayedUsers = target.replayedUsers.slice();
        this.replayTarget = undefined;
        this.sessionId = saved.sessionId;
      } else {
        const created = (await guarded(
          this.request(proc, "session/new", {
            cwd: this.cwd,
            mcpServers: [],
          }),
        )) as { sessionId?: unknown } | undefined;
        if (typeof created?.sessionId !== "string" || !created.sessionId)
          throw new Error("agy session/new did not return a sessionId");
        this.sessionId = created.sessionId;
        this.replayedUsers = [];
        await guarded(
          writeStateFile(join(this.state, "session.json"), {
            sessionId: this.sessionId,
          }),
        );
      }

      if (this.config.model?.id) {
        await guarded(
          this.request(proc, "session/set_model", {
            sessionId: this.sessionId,
            modelId: this.config.model.id,
          }),
        );
      }

      if (this.proc !== proc || proc.closed)
        throw new Error(this.exitError ?? "agy exited during startup");
      this.ready = true;
      this.emitChange();
    } catch (error) {
      this.replayTarget = undefined;
      if (proc) {
        if (this.proc === proc) this.proc = undefined;
        this.trackExiting(this.terminate(proc));
      }
      if (this.epoch === myEpoch && !this.exitError) {
        this.exitError = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, MAX_ERROR_CHARS);
      }
      this.emitChange();
      throw error;
    } finally {
      clearTimeout(deadline);
      this.stateEvents.off("close", onClose);
    }
  }

  /**
   * Stops any in-flight start and terminates the child process (SIGTERM, then
   * SIGKILL after `killGraceMs`), returning only once no process remains alive.
   */
  async close(): Promise<void> {
    this.epoch++;
    const proc = this.proc;
    this.proc = undefined;
    this.ready = false;
    this.replayTarget = undefined;
    if (this.activeTurn) {
      this.settleTurn(this.activeTurn, {
        status: "failed",
        seq: this.historyState.events.length,
        error: "agy session closed",
      });
    }
    if (proc) this.trackExiting(this.terminate(proc));
    this.stateEvents.emit("close");
    if (this.startPromise) await this.startPromise.catch(() => {});
    await this.waitForExiting();
    this.emitChange();
  }

  async status(): Promise<AgyAgentStatus> {
    const sessionId = this.sessionId;
    if (this.startPromise && this.startEpoch === this.epoch)
      return { status: "starting", ...(sessionId ? { sessionId } : {}) };
    if (this.exitError)
      return {
        status: "error",
        error: this.exitError,
        ...(sessionId ? { sessionId } : {}),
      };
    if (!this.proc || !this.ready)
      return { status: "starting", ...(sessionId ? { sessionId } : {}) };
    if (this.activeTurn || this.proc.openPrompts.size > 0)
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
   * sent twice, including after a runner restart (verified against the
   * replayed conversation). If agy had exited, this starts it again on the
   * saved conversation. Returns `turnId` for `waitForTurn()`.
   */
  async input(
    text: string,
    requestId?: string,
    whenBusy: WhenBusy = "steer",
  ): Promise<AgyInputResult> {
    if (!text.trim())
      throw new ApiError(400, "INVALID_MESSAGE", "Input requires text");
    return this.serialized(async () => {
      if (requestId) {
        const cached = this.deliveredInputs.get(requestId);
        if (cached) return cached;
      }

      if (!this.proc || !this.ready || this.proc.closed) await this.start();
      const callEpoch = this.epoch;
      const proc = this.proc;
      if (!proc || !this.ready || proc.closed || !this.sessionId)
        throw new ApiError(
          409,
          "AGY_NOT_READY",
          this.exitError ?? "agy is not running",
        );

      if (requestId) {
        const beforeRestart = await this.deliveredBeforeRestart(
          requestId,
          text,
        );
        if (beforeRestart) {
          this.rememberInput(requestId, beforeRestart);
          return beforeRestart;
        }
        if (this.epoch !== callEpoch || this.proc !== proc || proc.closed)
          throw new ApiError(
            409,
            "AGY_NOT_READY",
            this.exitError ?? "agy exited before the prompt could be sent",
          );
      }

      const inTurn = this.activeTurn !== undefined || proc.openPrompts.size > 0;
      if (inTurn && whenBusy === "reject")
        throw new ApiError(
          409,
          "AGENT_BUSY",
          "agy is working on a turn; send with whenBusy steer or followUp to steer it",
        );

      const result: InputResult = { status: "admitted", queued: inTurn };
      if (requestId) {
        await this.noteInput({
          requestId,
          sessionId: this.sessionId,
          text: textDigest(text),
          userOffset: this.historyState.userCount(),
          result,
        });
        if (
          this.epoch !== callEpoch ||
          this.proc !== proc ||
          proc.closed ||
          !proc.child.stdin ||
          proc.child.stdin.destroyed
        ) {
          await this.unnoteInput(requestId);
          throw new ApiError(
            409,
            "AGY_NOT_READY",
            this.exitError ?? "agy exited before the prompt could be sent",
          );
        }
      }

      const rpcId = this.nextRpcId++;
      const payload = {
        jsonrpc: "2.0",
        id: rpcId,
        method: "session/prompt",
        params: {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        },
      };
      if (!this.sendMessage(proc, payload)) {
        if (requestId) await this.unnoteInput(requestId);
        throw new ApiError(
          409,
          "AGY_NOT_READY",
          this.exitError ?? "agy exited before the prompt could be sent",
        );
      }

      this.turnError = undefined;
      this.historyState.addUser(text);
      const turn = this.activeTurn ?? this.createTurn();
      proc.openPrompts.add(rpcId);
      turn.openPrompts.add(rpcId);
      const admitted: AgyInputResult = { ...result, turnId: turn.id };
      if (requestId) this.rememberInput(requestId, admitted);
      this.emitChange();

      new Promise<unknown>((resolve, reject) => {
        proc.pendingRpc.set(rpcId, { resolve, reject });
      }).then(
        (response) => {
          if (this.proc !== proc) return;
          proc.openPrompts.delete(rpcId);
          turn.openPrompts.delete(rpcId);
          const stopReason = (response as { stopReason?: string } | undefined)
            ?.stopReason;
          if (stopReason === "cancelled") {
            turn.cancelled = true;
          } else if (stopReason && stopReason !== "end_turn") {
            turn.error = `agy stopped the turn (${stopReason})`;
          }
          if (turn.openPrompts.size === 0) this.finishTurn(turn);
          this.emitChange();
        },
        (error: unknown) => {
          if (this.proc !== proc) return;
          proc.openPrompts.delete(rpcId);
          turn.openPrompts.delete(rpcId);
          if (!proc.closed) {
            turn.error = (
              error instanceof Error ? error.message : String(error)
            ).slice(0, MAX_ERROR_CHARS);
          }
          if (turn.openPrompts.size === 0 && !proc.closed)
            this.finishTurn(turn);
          this.emitChange();
        },
      );

      return admitted;
    });
  }

  /**
   * Cancels the running turn (`session/cancel` notification) and returns once
   * agy is idle. Serialized with `input()` so a prompt cannot interleave with
   * an in-flight abort.
   */
  async abort(): Promise<AgyAgentStatus> {
    return this.serialized(async () => {
      const proc = this.proc;
      const turn = this.activeTurn;
      if (!proc || !this.ready || !turn || turn.openPrompts.size === 0) {
        this.historyState.clearPendingQuestion();
        this.turnError = undefined;
        this.emitChange();
        return this.status();
      }
      this.notify(proc, "session/cancel", { sessionId: this.sessionId });
      await this.waitUntil(
        () =>
          this.proc !== proc ||
          this.activeTurn !== turn ||
          turn.openPrompts.size === 0,
        this.abortDeadlineMs,
        () =>
          new ApiError(
            504,
            "AGY_ABORT_UNCONFIRMED",
            `agy is not idle ${this.abortDeadlineMs / 1000} s after session/cancel`,
          ),
      );
      return this.status();
    });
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
   * Waits for the turn identified by `turnId` (returned by `input()`) to
   * finish, returning its final reply, pending question, error, or
   * `{ status: "running" }` if `waitMs` elapses first.
   */
  async waitForTurn(turnId: number, waitMs: number): Promise<TurnOutcome> {
    const turn = this.turns.get(turnId);
    if (!turn)
      return {
        status: "failed",
        seq: this.historyState.events.length,
        error: `Unknown agy turn ${turnId}`,
      };
    if (turn.outcome) return turn.outcome;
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
        if (turn.outcome) finish(turn.outcome);
      };
      const timer = setTimeout(() => finish({ status: "running" }), waitMs);
      this.stateEvents.on("change", check);
      check();
    });
  }

  private createTurn(settled?: TurnOutcome): TurnRecord {
    const turn: TurnRecord = {
      id: this.nextTurnId++,
      openPrompts: new Set(),
      cancelled: false,
      hasReply: false,
      ...(settled ? { outcome: settled } : {}),
    };
    this.turns.set(turn.id, turn);
    if (this.turns.size > MAX_TRACKED_TURNS)
      this.turns.delete(this.turns.keys().next().value!);
    if (!settled) this.activeTurn = turn;
    return turn;
  }

  private finishTurn(turn: TurnRecord) {
    if (turn.outcome) return;
    if (turn.error) {
      this.turnError = turn.error;
      this.settleTurn(turn, {
        status: "failed",
        seq: this.historyState.events.length,
        error: turn.error,
      });
      return;
    }
    if (turn.cancelled) {
      this.historyState.addInterrupted();
      this.settleTurn(turn, {
        status: "failed",
        seq: this.historyState.events.length,
        error: "The turn was interrupted",
      });
      return;
    }
    if (this.historyState.pendingQuestion) {
      this.settleTurn(turn, {
        status: "waiting",
        ...(this.historyState.pendingQuestion.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
      });
      return;
    }
    const last = this.historyState.events.at(-1);
    const reply = turn.hasReply && last?.kind === "assistant" ? last.text : "";
    this.settleTurn(turn, {
      status: "completed",
      seq: this.historyState.events.length,
      reply,
    });
  }

  private settleTurn(turn: TurnRecord, outcome: TurnOutcome) {
    if (!turn.outcome) turn.outcome = outcome;
    if (this.activeTurn === turn) this.activeTurn = undefined;
  }

  private trackExiting(promise: Promise<void>) {
    const previous = this.exiting;
    const next = previous
      ? Promise.all([previous, promise]).then(() => {})
      : promise;
    this.exiting = next;
    void next.finally(() => {
      if (this.exiting === next) this.exiting = undefined;
    });
  }

  private async waitForExiting() {
    while (this.exiting) {
      const pending = this.exiting;
      await pending;
      if (this.exiting === pending) this.exiting = undefined;
    }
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
    if (proc.killTimer) {
      clearTimeout(proc.killTimer);
      proc.killTimer = undefined;
    }
    const message = reason.slice(0, MAX_ERROR_CHARS);
    const error = new Error(message);
    for (const pending of proc.pendingRpc.values()) pending.reject(error);
    proc.pendingRpc.clear();
    proc.openPrompts.clear();
    if (this.proc === proc) {
      this.proc = undefined;
      this.ready = false;
      if (!proc.closing) this.exitError = message;
      if (this.activeTurn) {
        this.settleTurn(this.activeTurn, {
          status: "failed",
          seq: this.historyState.events.length,
          error: proc.closing ? "agy session closed" : message,
        });
      }
      this.emitChange();
    }
    proc.resolveClosed();
  }

  private terminate(
    proc: AgyProcess,
    reason: Error = new Error("agy session closed"),
  ): Promise<void> {
    proc.closing = true;
    if (proc.closed) return proc.closedPromise;
    for (const pending of proc.pendingRpc.values()) pending.reject(reason);
    proc.pendingRpc.clear();
    proc.openPrompts.clear();
    try {
      proc.child.kill("SIGTERM");
      proc.child.stdin?.end();
    } catch {
      // already exited
    }
    if (!proc.killTimer) {
      proc.killTimer = setTimeout(() => {
        if (!proc.closed) {
          try {
            proc.child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }
      }, this.killGraceMs);
      proc.killTimer.unref();
    }
    return proc.closedPromise;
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
        const addedAssistant = this.historyState.applyUpdate(update, false);
        if (addedAssistant && this.activeTurn) this.activeTurn.hasReply = true;
        this.emitChange();
      }
    }
  }

  private request(
    proc: AgyProcess,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (proc.closed)
      return Promise.reject(new Error(this.exitError ?? "agy is not running"));
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      proc.pendingRpc.set(id, { resolve, reject });
      if (!this.sendMessage(proc, { jsonrpc: "2.0", id, method, params })) {
        proc.pendingRpc.delete(id);
        reject(new Error(this.exitError ?? "agy is not running"));
      }
    });
  }

  private notify(
    proc: AgyProcess,
    method: string,
    params: Record<string, unknown>,
  ) {
    this.sendMessage(proc, { jsonrpc: "2.0", method, params });
  }

  private sendMessage(proc: AgyProcess, msg: Record<string, unknown>): boolean {
    if (proc.closed || !proc.child.stdin || proc.child.stdin.destroyed)
      return false;
    try {
      proc.child.stdin.write(`${JSON.stringify(msg)}\n`);
      return true;
    } catch {
      return false;
    }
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

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(fn);
    this.operationQueue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private rememberInput(requestId: string, result: AgyInputResult) {
    this.deliveredInputs.set(requestId, result);
    if (this.deliveredInputs.size > MAX_CACHED_INPUTS)
      this.deliveredInputs.delete(this.deliveredInputs.keys().next().value!);
  }

  private async deliveredBeforeRestart(
    requestId: string,
    text: string,
  ): Promise<AgyInputResult | undefined> {
    const digest = textDigest(text);
    const noted = (await this.notedInputs()).find(
      (entry) =>
        entry.requestId === requestId &&
        entry.sessionId === this.sessionId &&
        entry.text === digest &&
        typeof entry.userOffset === "number",
    );
    if (!noted) return undefined;
    // Trust a saved requestId only if session/load replayed this prompt at or
    // after the user-message position recorded right before sending.
    const match = this.replayedUsers
      .slice(noted.userOffset)
      .find((entry) => entry.digest === digest);
    if (!match) return undefined;
    const events = this.historyState.events;
    const next = events[match.eventIndex + 1];
    const outcome: TurnOutcome =
      next?.kind === "assistant"
        ? { status: "completed", seq: match.eventIndex + 2, reply: next.text }
        : match.eventIndex === events.length - 1 &&
            this.historyState.pendingQuestion
          ? {
              status: "waiting",
              ...(this.historyState.pendingQuestion.questions
                ? {
                    pendingQuestions:
                      this.historyState.pendingQuestion.questions,
                  }
                : {}),
            }
          : { status: "completed", seq: match.eventIndex + 1, reply: "" };
    const turn = this.createTurn(outcome);
    return { ...noted.result, turnId: turn.id };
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

  private async unnoteInput(requestId: string) {
    const inputs = (await this.notedInputs()).filter(
      (entry) => entry.requestId !== requestId,
    );
    await writeStateFile(join(this.state, "inputs.json"), inputs);
  }
}

class HistoryAccumulator {
  readonly events: HistoryEvent[] = [];
  readonly replayedUsers: { digest: string; eventIndex: number }[] = [];
  pendingQuestion?: { toolCallId: string; questions?: PendingQuestion[] };
  private lastUserMessageId?: string;
  private lastAssistantMessageId?: string;
  private sawBreakSinceAssistant = false;

  userCount() {
    let count = 0;
    for (const event of this.events) if (event.kind === "user") count++;
    return count;
  }

  addUser(text: string, messageId?: string, fromReplay = false) {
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
      if (fromReplay && this.replayedUsers.length)
        this.replayedUsers.at(-1)!.digest = textDigest(last.text);
      return;
    }
    const eventIndex = this.events.length;
    this.events.push({ kind: "user", text });
    if (fromReplay)
      this.replayedUsers.push({ digest: textDigest(text), eventIndex });
    this.lastUserMessageId = messageId;
  }

  addAssistantChunk(text: string, messageId?: string) {
    if (!text) return false;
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
      return true;
    }
    // Keep only the latest assistant reply of a turn, matching ClaudeCodeSession.
    if (last?.kind === "assistant") {
      this.events[this.events.length - 1] = { kind: "assistant", text };
    } else {
      this.events.push({ kind: "assistant", text });
    }
    this.lastAssistantMessageId = messageId;
    this.sawBreakSinceAssistant = false;
    return true;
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

  /** Returns true when an assistant message chunk was applied. */
  applyUpdate(update: SessionUpdate, isReplay: boolean): boolean {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk") {
      if (!isReplay) return false;
      const text =
        update.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && text.length > 0)
        this.addUser(text, update.messageId, true);
      return false;
    }
    if (kind === "agent_message_chunk") {
      const text =
        update.content?.type === "text" ? update.content.text : undefined;
      if (typeof text === "string" && text.length > 0)
        return this.addAssistantChunk(text, update.messageId);
      return false;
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
    return false;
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
