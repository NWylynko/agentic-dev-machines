// Drives Google's Antigravity CLI (`agy acp`) as a child process over
// newline-delimited JSON-RPC 2.0 (Agent Client Protocol) on stdin/stdout
// (ADM-393). Exposes the same core session surface as ClaudeCodeSession
// (input, status, abort, history, historyLength, waitForTurn) so runner routes
// can sit in front of either harness.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceAgentsFile } from "./agents-file.ts";
import {
  agyGoogleGatewayFromEnvironment,
  AgyGoogleProxy,
  type AgyGoogleGatewayConfig,
  writePlaceholderAgyLogin,
} from "./agy-google-proxy.ts";
import type {
  ConversationView,
  EntryId,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { AgyMcpProxy, type AgyMcpServerConfig } from "./agy-mcp-proxy.ts";
import { AgyScreen, type AgyScreenLook } from "./agy-screen.ts";
import {
  AgyViewTracker,
  nextAgyConversationId,
  parsePendingQuestions,
  type AgySessionUpdate,
} from "./agy-view.ts";
import { CODING_BROWSER_NOTE } from "./browser.ts";
import { CLAUDE_RESUME_LIMIT, CLAUDE_RESUME_PROMPT } from "./claude-resume.ts";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import type { ConnectorLifecycle, WorkspaceConnectors } from "./connectors.ts";
import { diskFullNote } from "./disk-full.ts";
import { dockerResetNote } from "./docker-reset.ts";
import { shortReason } from "./drain.ts";
import { IGNORED_FILES_NOTE } from "./ignored-files.ts";
import { MANAGED_AGENT_NOTE } from "./manager-messages.ts";
import { sharedAgentsFileBlock } from "./resources.ts";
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
import {
  WORKSPACE_DOCKER_STORAGE_NOTE,
  WORKSPACE_STORAGE_NOTE,
} from "./workspace-storage.ts";

const START_DEADLINE_MS = Number(
  process.env.ADM_AGY_START_DEADLINE_MS ?? 60_000,
);
const ABORT_DEADLINE_MS = 15_000;
const KILL_GRACE_MS = 5_000;
/**
 * After agy exits, how long its output may still arrive before the process
 * counts as gone even though a command it started holds stdout open.
 */
const EXIT_GRACE_MS = 1_000;
const STDERR_MAX_LINES = 20;
const STDERR_MAX_LINE_CHARS = 500;
const MAX_ERROR_CHARS = 2_000;
const MAX_NOTED_INPUTS = 64;
const MAX_CACHED_INPUTS = 256;
const MAX_TRACKED_TURNS = 64;
const CUT_OFF_RESUME_MAX_ATTEMPTS = 3;
const CUT_OFF_RESUME_RETRY_DELAY_MS = 500;
/** Heartbeats and agy's own state only show on a look, so an open screen gets one this often. */
const SCREEN_LOOK_MS = 1_000;
const GATEWAY_VARIABLES = ["ADM_AGY_GATEWAY_URL", "ADM_AGY_GATEWAY_TOKEN_FILE"];

export type AgyAgentStatus = {
  status: "starting" | "idle" | "running" | "waiting" | "error";
  error?: string;
  waitingFor?: string;
  pendingQuestions?: PendingQuestion[];
  sessionId?: string;
  /** agy's own screen has the conversation (ADM-406). */
  screen?: "attached" | "detached";
  /** Why the last screen ended, when it ended badly. */
  screenError?: string;
};

export type AgyInputResult = InputResult & {
  /** Identifies the turn this prompt started or steered, for `waitForTurn()`. */
  turnId: number;
};

/** Pi-only routes an agy agent refuses (ADM-393). */
export const agyAgentUnsupportedActions = new Set([
  "bash",
  "goals",
  "loops",
  "loops/delete",
  "wakeup",
  "model",
  "models",
  "resume",
  "retry",
  "compact",
  "new",
  "reset",
  "import",
  "branch",
  "branches",
  "tree",
  "queue",
  "queue/clear",
  "settings",
  "tools",
  "resources",
  "resources/reload",
  "trust",
  "extensions",
  "extensions/commands",
  "extensions/shortcuts",
]);

export function agyAgentUnsupported(action: string): ApiError {
  return new ApiError(
    409,
    "AGY_AGENT",
    `${action} is not supported for agy agents: they run agy over ACP, not Pi. Prompt, monitor or abort them instead`,
  );
}

const HISTORY_WITHOUT_SCREEN =
  "agy's own screen is open; what is said there is added once it is closed";
const HISTORY_NOT_RELOADED =
  "What was said on agy's own screen is missing, because agy could not load the conversation";
const CUT_OFF =
  "The turn was cut off: agy stopped before it finished, and it was not carried on";

export type AgySessionOptions = {
  /** Executable to run (default: process.env.ADM_AGY_BIN ?? "agy"). */
  command?: string;
  /** State directory for session.json, inputs.json, and instructions/. */
  stateDirectory?: string;
  /** Runner-owned 0700 state directory for ephemeral proxy TLS keys and CA bundle. */
  runnerStateDirectory?: string;
  /** Google gateway URL + Pod token file (defaults to ADM_AGY_GATEWAY_URL + ADM_AGY_GATEWAY_TOKEN_FILE). */
  googleGateway?: AgyGoogleGatewayConfig;
  /** Override certificate renewal delay for tests (default: 25 days). */
  googleProxyRenewAfterMs?: number;
  /** Optional system CA bundle override for the Google proxy. */
  googleProxySystemCaFile?: string;
  /** Additional environment variables for the child process. */
  env?: NodeJS.ProcessEnv;
  /** Maximum time start() waits for agy to finish initialize + load/new + set_model. */
  startDeadlineMs?: number;
  /** Maximum time abort() waits for agy to become idle after session/cancel. */
  abortDeadlineMs?: number;
  /** Grace period after SIGTERM before close()/failure escalates to SIGKILL. */
  killGraceMs?: number;
  /** How long output may still arrive after agy exits (see EXIT_GRACE_MS). */
  exitGraceMs?: number;
  /** Installation MCP connectors for this workspace. */
  connectors?: WorkspaceConnectors;
  /** Shared installation AGENTS.md source for this workspace. */
  agentsFile?: WorkspaceAgentsFile;
  /** Lifecycle endpoint + Pod identity token file for connectors and messageManager. */
  connectorLifecycle?: ConnectorLifecycle;
  /** Lease fencing check shared with the runner. */
  assertActive?: (signal?: AbortSignal) => Promise<void>;
  /** Built-in browser MCP launcher (default: ADM_BROWSER_MCP ?? /usr/local/bin/adm-browser-mcp). */
  browserCommand?: string;
  /** Docker socket URI for dockerResetNote (default: process.env.DOCKER_HOST). */
  dockerHost?: string;
  /** Work volume path for diskFullNote (default: process.env.ADM_WORK_VOLUME). */
  workVolume?: string;
  /** Scratch disk path for diskFullNote (default: process.env.ADM_SCRATCH). */
  scratch?: string;
  /** Max automatic resumes per original prompt (default: CLAUDE_RESUME_LIMIT = 3). */
  resumeLimit?: number;
  /** Delay between retries when cut-off resume admission fails transiently (default 500 ms). */
  cutOffResumeRetryDelayMs?: number;
};

/** Saved while a turn is in flight so a restart knows it was cut off. */
type SavedActiveTurn = {
  userOffset: number;
  /** SHA-256 hex digest of the trimmed prompt that started this turn. */
  promptDigest?: string;
  resumed: number;
};

type SavedSession = {
  sessionId: string;
  lastWorkedAt?: number;
  activeTurn?: SavedActiveTurn;
};

/** How a turn ended, saved with its requestIds; never its text. */
type EndedTurn =
  { status: "completed" | "waiting" } | { status: "failed"; error: string };

type NotedInput = {
  requestId: string;
  sessionId: string;
  /** SHA-256 hex digest of the trimmed prompt; never the prompt text itself. */
  text: string;
  /** Number of user prompts already in the session before this prompt. */
  userOffset: number;
  result: InputResult;
  /** Set once the turn ended; a replayed prompt without it was cut off. */
  ended?: EndedTurn;
};

type TurnRecord = {
  id: number;
  openPrompts: Set<JsonRpcId>;
  cancelled: boolean;
  error?: string;
  hasReply: boolean;
  outcome?: TurnOutcome;
  requestIds: string[];
  /** Counts calls of endTurn(), so a stale save never settles a steered turn. */
  ending: number;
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

type SessionUpdate = AgySessionUpdate & {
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
  exitTimer?: ReturnType<typeof setTimeout>;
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
  readonly harness = "agy" as const;
  readonly config: WorkspaceConfig;
  readonly state: string;
  readonly instructionsDirectory: string;
  readonly instructionsFile: string;
  private readonly cwd: string;
  private readonly command: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly startDeadlineMs: number;
  private readonly abortDeadlineMs: number;
  private readonly killGraceMs: number;
  private readonly exitGraceMs: number;
  private readonly connectors?: WorkspaceConnectors;
  private readonly agentsFile?: WorkspaceAgentsFile;
  private readonly browserCommand: string;
  private readonly resumeLimit: number;
  private readonly cutOffResumeRetryDelayMs: number;
  private readonly proxy: AgyMcpProxy;
  private readonly googleProxy?: AgyGoogleProxy;
  private readonly dynamicNoteSources: (() => Promise<string | undefined>)[];
  private readonly stateEvents = new EventEmitter().setMaxListeners(0);

  private proc?: AgyProcess;
  private exiting?: Promise<void>;
  private epoch = 0;
  /** Set by shutdown(): this session never starts agy again. */
  private shutDown = false;
  private ready = false;
  private startPromise?: Promise<void>;
  private startEpoch = -1;
  private sessionId?: string;
  private exitError?: string;
  private turnError?: string;
  private certRenewalNeeded = false;
  private certRenewalInFlight = false;
  private reportedGatewayFailureSeq = 0;
  private nextRpcId = 1;
  private nextTurnId = 1;
  private activeTurn?: TurnRecord;
  private turns = new Map<number, TurnRecord>();
  private historyState = new HistoryAccumulator();
  private replayTarget?: HistoryAccumulator;
  private viewState: AgyViewTracker;
  private replayViewTarget?: AgyViewTracker;
  private replayedUsers: { digest: string; eventIndex: number }[] = [];
  private deliveredInputs = new Map<string, AgyInputResult>();
  private operationQueue: Promise<unknown> = Promise.resolve();
  private lastActivityAt = 0;
  private lastWorkedAtMs?: number;
  private savedActiveTurn?: SavedActiveTurn;
  private pendingCutOff?: SavedActiveTurn;
  private cutOffChecked = false;
  /** While it is decided what becomes of it, which takes writes to disk. */
  private decidingCutOff = false;
  private cutOffResumeEnabled = false;
  private admitCutOffResume?: (resume: () => Promise<void>) => Promise<void>;
  private cutOffResumeTimer?: ReturnType<typeof setTimeout>;
  private resumedTurnId?: number;
  private notResumedError?: string;
  private loadedConnectorsKey = "";
  private stateWrite: Promise<void> = Promise.resolve();
  private inputsWrite: Promise<void> = Promise.resolve();
  private readonly screen: AgyScreen;
  /** From before a screen starts until its agy is gone: `agy acp` may not run. */
  private screenOpen = false;
  private screenLook?: AgyScreenLook;
  private screenError?: string;
  /** The reload after a screen, which has what was said there. */
  private reload?: Promise<void>;
  private reloadError?: string;
  private activating = false;

  constructor(config: WorkspaceConfig, options?: AgySessionOptions) {
    this.config = config;
    const cwd = config.cwd ?? config.localRoot;
    if (!cwd)
      throw new Error(`Workspace ${config.id} has no cwd or localRoot for agy`);
    this.cwd = cwd;
    this.viewState = new AgyViewTracker(config.model?.id, cwd);
    this.state = options?.stateDirectory ?? agyStateDirectory(config);
    this.instructionsDirectory = join(this.state, "instructions");
    this.instructionsFile = join(this.instructionsDirectory, "AGENTS.md");
    this.command = options?.command ?? process.env.ADM_AGY_BIN ?? "agy";
    this.env = options?.env;
    this.startDeadlineMs = options?.startDeadlineMs ?? START_DEADLINE_MS;
    this.abortDeadlineMs = options?.abortDeadlineMs ?? ABORT_DEADLINE_MS;
    this.killGraceMs = options?.killGraceMs ?? KILL_GRACE_MS;
    this.exitGraceMs = options?.exitGraceMs ?? EXIT_GRACE_MS;
    this.screen = new AgyScreen(
      this.state,
      this.instructionsDirectory,
      this.killGraceMs,
    );
    this.connectors = options?.connectors;
    this.agentsFile = options?.agentsFile;
    this.browserCommand =
      options?.browserCommand ??
      process.env.ADM_BROWSER_MCP ??
      "/usr/local/bin/adm-browser-mcp";
    this.resumeLimit = options?.resumeLimit ?? CLAUDE_RESUME_LIMIT;
    this.cutOffResumeRetryDelayMs =
      options?.cutOffResumeRetryDelayMs ?? CUT_OFF_RESUME_RETRY_DELAY_MS;
    this.proxy = new AgyMcpProxy({
      config,
      connectors: options?.connectors,
      connectorLifecycle: options?.connectorLifecycle,
      assertActive: options?.assertActive,
    });
    const gatewayConfig =
      options?.googleGateway ??
      agyGoogleGatewayFromEnvironment(
        options?.env ? { ...process.env, ...options.env } : process.env,
      );
    if (gatewayConfig) {
      this.googleProxy = new AgyGoogleProxy({
        gatewayUrl: gatewayConfig.url,
        gatewayTokenFile: gatewayConfig.tokenFile,
        stateDirectory: join(
          options?.runnerStateDirectory ?? this.state,
          "agy-google-proxy",
        ),
        systemCaFile: options?.googleProxySystemCaFile,
        renewAfterMs: options?.googleProxyRenewAfterMs,
        onRenewalDue: () => {
          this.certRenewalNeeded = true;
          this.maybeRenewGoogleCert();
        },
      });
    }
    this.dynamicNoteSources = [];
    if (config.environment === "pod") {
      this.dynamicNoteSources.push(
        diskFullNote(options?.workVolume, options?.scratch),
      );
      const dockerHost = options?.dockerHost ?? process.env.DOCKER_HOST;
      if (config.role === "coding" && dockerHost)
        this.dynamicNoteSources.push(dockerResetNote(dockerHost));
    }
    if (this.connectors) {
      const connectors = this.connectors;
      this.dynamicNoteSources.push(() => connectors.agyNote());
    }
  }

  /** Whether a saved conversation already exists on disk for this workspace. */
  async hasSavedSession(): Promise<boolean> {
    const saved = await readStateFile<SavedSession>(
      join(this.state, "session.json"),
    );
    return typeof saved?.sessionId === "string" && saved.sessionId.length > 0;
  }

  /**
   * When the runner opens the workspace: ends a screen that an earlier runner
   * left, and loads the saved conversation in the background. Status says
   * "starting" from the first moment, never "idle" about a turn that was cut off.
   */
  async startSavedConversation(): Promise<void> {
    this.activating = true;
    try {
      await this.endLeftOverScreen();
      if (await this.hasSavedSession()) void this.startBackground();
    } finally {
      this.activating = false;
      this.emitChange();
    }
  }

  /**
   * Starts `agy` in the background (for a saved conversation at runner boot)
   * so HTTP routes serve immediately and report `status: "starting"` until
   * `session/load` completes.
   */
  startBackground(): Promise<void> {
    return this.start()
      .then(() => {
        this.scheduleCutOffResume();
      })
      .catch((error) => {
        if (this.shutDown) return;
        process.stderr.write(
          `${JSON.stringify({
            level: "error",
            event: "agy_start_failed",
            workspace: this.config.id,
            error: error instanceof Error ? error.message : String(error),
          })}\n`,
        );
      });
  }

  /**
   * Enables automatic carry-on for a turn cut off by a runner or Pod restart,
   * using the runner's turn admission (`admit`, shared with prompts and aborts).
   */
  enableCutOffResume(admit: (resume: () => Promise<void>) => Promise<void>) {
    this.cutOffResumeEnabled = true;
    this.admitCutOffResume = admit;
    if (this.ready && this.pendingCutOff) this.scheduleCutOffResume();
  }

  private clearCutOffResumeTimer() {
    if (this.cutOffResumeTimer) {
      clearTimeout(this.cutOffResumeTimer);
      this.cutOffResumeTimer = undefined;
    }
  }

  private scheduleCutOffResume(attempt = 1) {
    if (
      !this.cutOffResumeEnabled ||
      !this.admitCutOffResume ||
      !this.pendingCutOff ||
      this.shutDown
    )
      return;
    this.clearCutOffResumeTimer();
    const admit = this.admitCutOffResume;
    void admit(() => this.resumeCutOffTurn().then(() => {})).catch((error) => {
      if (this.shutDown || !this.pendingCutOff) return;
      if (attempt < CUT_OFF_RESUME_MAX_ATTEMPTS) {
        this.cutOffResumeTimer = setTimeout(() => {
          this.cutOffResumeTimer = undefined;
          this.scheduleCutOffResume(attempt + 1);
        }, this.cutOffResumeRetryDelayMs);
        this.cutOffResumeTimer.unref();
        return;
      }
      this.pendingCutOff = undefined;
      this.cutOffChecked = true;
      const reason = error instanceof Error ? error.message : String(error);
      this.notResumedError = `${this.config.name}'s last turn was cut off when its workspace restarted, and was not carried on: ${reason}. Prompt it to go on`;
      this.log("error", "agy_turn_not_resumed_after_restart", { reason });
      this.emitChange();
    });
  }

  private isTurnReplayed(turn: SavedActiveTurn): boolean {
    const tail = this.replayedUsers.slice(turn.userOffset);
    if (!tail.length) return false;
    if (turn.promptDigest)
      return tail.some((entry) => entry.digest === turn.promptDigest);
    return true;
  }

  /**
   * Starts the single `agy acp` process for this workspace if not already
   * running. Waits for any previous process to exit before spawning a new one.
   * Creates a session on first start and saves its ID; subsequent starts load
   * that session and replay its history via `session/load`.
   */
  async start(): Promise<void> {
    for (;;) {
      if (this.shutDown) throw closedForGood();
      if (this.screenOpen) throw this.screenInUse();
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
    this.reloadError = undefined;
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
      await guarded(this.endLeftOverScreen());
      await guarded(this.prepareAgy());
      this.proxy.clearFailedToolList();
      const mcpServers = this.buildMcpServers();
      const connectorsKey = this.connectorsSnapshotKey();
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
        readStateFile<SavedSession>(join(this.state, "session.json")),
      );
      if (saved?.sessionId) {
        const target = new HistoryAccumulator();
        const viewTarget = new AgyViewTracker(
          this.config.model?.id,
          this.cwd,
          nextAgyConversationId(this.viewState.conversationId),
        );
        this.replayTarget = target;
        this.replayViewTarget = viewTarget;
        await guarded(
          this.request(proc, "session/load", {
            sessionId: saved.sessionId,
            cwd: this.cwd,
            mcpServers,
          }),
        );
        viewTarget.finishReplay();
        this.historyState = target;
        this.viewState = viewTarget;
        this.replayedUsers = target.replayedUsers.slice();
        this.replayTarget = undefined;
        this.replayViewTarget = undefined;
        this.emitViewReset();
        this.sessionId = saved.sessionId;
        if (typeof saved.lastWorkedAt === "number")
          this.lastWorkedAtMs = saved.lastWorkedAt;
        if (!this.cutOffChecked) {
          if (saved.activeTurn) {
            if (this.isTurnReplayed(saved.activeTurn)) {
              this.pendingCutOff = saved.activeTurn;
            } else {
              this.cutOffChecked = true;
              this.savedActiveTurn = undefined;
              await guarded(this.persistSession());
              this.turnError = `${this.config.name}'s last turn failed: the runner stopped before agy received its prompt`;
              this.log("error", "agy_turn_not_resumed_after_restart", {
                userOffset: saved.activeTurn.userOffset,
                resumed: saved.activeTurn.resumed,
                reason: "prompt not in replayed history",
              });
            }
          } else {
            this.cutOffChecked = true;
          }
        }
      } else {
        const created = (await guarded(
          this.request(proc, "session/new", {
            cwd: this.cwd,
            mcpServers,
          }),
        )) as { sessionId?: unknown } | undefined;
        if (typeof created?.sessionId !== "string" || !created.sessionId)
          throw new Error("agy session/new did not return a sessionId");
        this.sessionId = created.sessionId;
        this.replayedUsers = [];
        this.cutOffChecked = true;
        await guarded(this.persistSession());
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
      this.loadedConnectorsKey = connectorsKey;
      this.ready = true;
      this.emitChange();
      this.emitViewChange(false);
    } catch (error) {
      this.replayTarget = undefined;
      this.replayViewTarget = undefined;
      if (proc) {
        if (this.proc === proc) this.proc = undefined;
        this.trackExiting(this.terminate(proc));
      }
      if (this.googleProxy && this.epoch === myEpoch) {
        await this.googleProxy.stop().catch(() => {});
      }
      if (this.epoch === myEpoch && !this.exitError) {
        const raw = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, MAX_ERROR_CHARS);
        this.exitError = this.decorateGatewayError(raw) ?? raw;
      }
      this.emitChange();
      throw error;
    } finally {
      clearTimeout(deadline);
      this.stateEvents.off("close", onClose);
    }
  }

  /** What agy needs around it, over ACP and on its own screen alike. */
  private async prepareAgy() {
    await mkdir(this.instructionsDirectory, { recursive: true });
    await this.proxy.ensureStarted();
    if (this.googleProxy) {
      await this.googleProxy.start();
      this.certRenewalNeeded = false;
      await writePlaceholderAgyLogin(this.home());
    }
    await this.refreshGuidance();
    await this.proxy.syncUpstreams();
  }

  private home(): string {
    const home = this.env?.HOME ?? process.env.HOME;
    if (!home)
      throw new Error("HOME is required to write agy's own files there");
    return home;
  }

  /**
   * Hands the conversation to agy's own screen in tmux session `agy` (ADM-406),
   * for `adm NAME` to attach to; an open one stays. It and `agy acp` take turns:
   * this refuses while a turn runs, and ends the ACP process first. The screen
   * ends when agy does, or once everybody left it and agy is done.
   */
  async openScreen(): Promise<{ opened: boolean }> {
    return this.serialized(async () => {
      if (this.shutDown) throw closedForGood();
      if (this.screenOpen) {
        this.screen.expectClient();
        if ((await this.screen.look()).running) return { opened: false };
        await this.endScreen();
      }
      await this.reload;
      await this.waitForStartup();
      const { status } = await this.status();
      if (status === "running" || status === "starting")
        throw new ApiError(
          409,
          "AGENT_BUSY",
          `agy is working on a turn, so its screen can't open yet. See when it is done with adm status ${this.config.name}, or stop the turn with adm abort ${this.config.name}; then adm ${this.config.name} opens it`,
        );
      await this.close();
      this.screenOpen = true;
      this.screenLook = undefined;
      this.screenError = undefined;
      try {
        if (await this.screen.leftOver()) await this.takeBackFromScreen();
        await this.prepareAgy();
        const saved = await this.savedSession();
        if (this.shutDown) throw closedForGood();
        await this.screen.open({
          command: this.command,
          cwd: this.cwd,
          home: this.home(),
          model: this.config.model?.id,
          conversation: saved?.sessionId,
          mcpServers: this.buildMcpServers(),
          env: {
            ...this.env,
            ...this.googleProxy?.agyEnv({ ...process.env, ...this.env }),
          },
          withoutEnv: this.googleProxy ? GATEWAY_VARIABLES : [],
        });
        this.screenLook = await this.screen.look();
      } catch (error) {
        await this.endScreen();
        throw error;
      }
      this.exitError = undefined;
      this.turnError = undefined;
      this.notResumedError = undefined;
      this.log("info", "agy_screen_opened", { pid: this.screen.pid });
      this.emitChange();
      this.watchScreen();
      return { opened: true };
    });
  }

  /** Ends the screen once it is over, and passes on what changes on it. */
  private watchScreen() {
    const timer = setTimeout(() => {
      void this.serialized(async () => {
        if (!this.screenOpen || this.shutDown) return;
        const before = this.screenLook;
        const look = await this.lookAtScreen();
        if (look.over) return this.endScreen();
        if (look.activity === before?.activity) return;
        // agy reads its guidance on every turn.
        if (look.activity === "idle") await this.refreshGuidance();
        this.emitChange();
      })
        .catch((error) =>
          this.log("error", "agy_screen_look_failed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        )
        .finally(() => {
          if (this.screenOpen && !this.shutDown) this.watchScreen();
        });
    }, SCREEN_LOOK_MS);
    timer.unref();
  }

  private async lookAtScreen(): Promise<AgyScreenLook> {
    return (this.screenLook = await this.screen.look());
  }

  /**
   * Ends the screen and loads the conversation over ACP again, with what was
   * said there. Throws, and keeps ACP out, while the screen's agy won't go.
   */
  private async endScreen() {
    if (!this.screenOpen) return;
    const failure = this.screen.pid ? await this.screen.failure() : undefined;
    // Before the terminal that shows the screen lets go of it.
    this.screenError = failure;
    await this.takeBackFromScreen();
    if (this.googleProxy) await this.googleProxy.stop();
    this.screenOpen = false;
    this.screenLook = undefined;
    this.log(failure ? "error" : "info", "agy_screen_ended", {
      ...(failure ? { error: failure } : {}),
    });
    this.emitChange();
    if (!this.shutDown && this.sessionId)
      this.reload = this.startBackground().then(() => {
        this.reloadError = this.exitError;
      });
  }

  /** Ends the screen's agy and goes on with the conversation it was in. */
  private async takeBackFromScreen() {
    const conversation = await this.screen.end();
    const saved = await this.savedSession();
    this.sessionId = conversation?.id ?? saved?.sessionId;
    if (!conversation) return;
    this.lastWorkedAtMs = Math.max(
      this.lastWorkedAtMs ?? saved?.lastWorkedAt ?? 0,
      Math.round(conversation.lastWorkedAt),
    );
    await this.persistSession();
  }

  /** A screen that a runner which died had open (ADM-406). */
  private async endLeftOverScreen() {
    if (this.screenOpen || !(await this.screen.leftOver())) return;
    this.log("info", "agy_screen_left_over", {});
    await this.takeBackFromScreen();
  }

  private savedSession() {
    return readStateFile<SavedSession>(join(this.state, "session.json"));
  }

  private screenInUse(): ApiError {
    const { name } = this.config;
    return new ApiError(
      409,
      "AGY_SCREEN_OPEN",
      `${name} is in use on agy's own screen (adm ${name}), so nothing was sent. Type it there, or send it again once everybody left that screen and agy is done; adm abort ${name} closes the screen, and stops what agy is doing on it`,
    );
  }

  /** For who needs the conversation now: ends a screen that nobody uses. */
  private async endUnusedScreen() {
    if (!this.screenOpen) return;
    const { over, attached, expected, activity } = await this.lookAtScreen();
    if (
      over ||
      (!attached &&
        !expected &&
        (activity === "idle" || activity === "waiting"))
    )
      await this.endScreen();
  }

  /**
   * Stops any in-flight start and terminates the child process (SIGTERM, then
   * SIGKILL after `killGraceMs`), returning only once no process remains alive.
   * A later `start()` or `input()` starts agy again on the saved conversation;
   * the runner uses `shutdown()` instead.
   */
  async close(): Promise<void> {
    this.epoch++;
    this.clearCutOffResumeTimer();
    const proc = this.proc;
    this.proc = undefined;
    this.ready = false;
    this.replayTarget = undefined;
    this.replayViewTarget = undefined;
    if (this.activeTurn) {
      this.viewState.onTurnEnd({
        kind: "error",
        error: "agy session closed",
      });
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
    if (this.googleProxy) await this.googleProxy.stop().catch(() => {});
    await this.stateWrite;
    await this.inputsWrite;
    this.emitChange();
  }

  /** Marks the Google proxy's certificate due for renewal once agy is idle. */
  renewGoogleCertWhenIdle(): void {
    this.googleProxy?.triggerRenewal();
  }

  /**
   * `close()` for good, when the runner closes the workspace (shutdown,
   * deletion, lost lease): every later `start()` or `input()` is refused, so
   * no second agy can ever run on this conversation from this session.
   */
  async shutdown(): Promise<void> {
    this.shutDown = true;
    await this.close();
    // After what is under way, which may be opening one.
    try {
      await this.serialized(() => this.endScreen());
    } finally {
      await this.proxy.close();
    }
  }

  async status(): Promise<AgyAgentStatus> {
    const sessionId = this.sessionId;
    if (this.screenOpen) return this.screenStatus();
    const { screenError } = this;
    const common = {
      ...(sessionId ? { sessionId } : {}),
      ...(screenError ? { screenError } : {}),
    };
    if (
      this.activating ||
      (this.startPromise && this.startEpoch === this.epoch)
    )
      return { status: "starting", ...common };
    if (this.exitError)
      return {
        status: "error",
        error: this.exitError,
        ...common,
      };
    // Not started yet (no input since the runner opened it), or closed.
    if (!this.proc)
      return {
        status: "idle",
        ...(screenError ? { error: screenError } : {}),
        ...common,
      };
    if (!this.ready) return { status: "starting", ...common };
    // A saved turn cut off by a restart is about to be carried on (or capped):
    // stay "starting" until resumeCutOffTurn() decides so status never flickers
    // through an error-free "idle".
    if (this.decidingCutOff || (this.cutOffResumeEnabled && this.pendingCutOff))
      return { status: "starting", ...common };
    if (this.activeTurn || this.proc.openPrompts.size > 0)
      return { status: "running", ...common };
    if (this.turnError)
      return {
        status: "error",
        error: this.turnError,
        ...common,
      };
    if (this.historyState.pendingQuestion)
      return {
        status: "waiting",
        waitingFor: "ask_question",
        ...(this.historyState.pendingQuestion.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
        ...common,
      };
    return {
      status: "idle",
      ...((this.notResumedError ?? screenError)
        ? { error: this.notResumedError ?? screenError }
        : {}),
      ...common,
    };
  }

  private async screenStatus(): Promise<AgyAgentStatus> {
    // Until it has started, and while it ends, there is nothing to look at.
    const look = this.screen.pid ? await this.screen.look() : undefined;
    const common = {
      screen: look?.attached ? ("attached" as const) : ("detached" as const),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
    };
    if (!look?.running || look.activity === "starting")
      return { status: "starting", ...common };
    if (look.activity === "working") return { status: "running", ...common };
    if (look.activity === "waiting")
      return { status: "waiting", waitingFor: "agy's screen", ...common };
    if (look.activity === "idle") return { status: "idle", ...common };
    return {
      status: "error",
      error: `agy's screen doesn't say what it is doing; adm abort ${this.config.name} closes it`,
      ...common,
    };
  }

  /** What an agy agent in `status` waits for with its turn over (ADM-307). */
  async waitsFor({ status }: AgyAgentStatus) {
    if (status !== "waiting") return undefined;
    const since = this.lastWorkedAtMs ?? (this.lastActivityAt || undefined);
    if (since === undefined) return undefined;
    return {
      kind: "answer" as const,
      seconds: Math.max(0, Math.floor((Date.now() - since) / 1000)),
    };
  }

  /** Calls `changed` whenever `unfinishedWork` may have a new answer. */
  whenSessionChanges(changed: () => void) {
    this.stateEvents.on("change", changed);
    return () => {
      this.stateEvents.off("change", changed);
    };
  }

  /** Waits for an in-flight background start/replay to settle, if one is running. */
  async waitForStartup(signal?: AbortSignal): Promise<void> {
    const starting = this.startPromise;
    if (!starting) return;
    if (!signal) {
      await starting.catch(() => {});
      return;
    }
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      void starting.then(done, done);
    });
  }

  /** Conversation ID of the current translated entry list. */
  viewConversationId(): number {
    return Number(this.viewState.conversationId);
  }

  /** Immutable transcript entries for `GET /entries`. */
  viewEntries(): readonly EntryRecord[] {
    return this.viewState.entries;
  }

  /** Durable-shaped view for `GET /events`. */
  conversationView(window?: { from?: EntryId }): ConversationView {
    return this.viewState.view(window);
  }

  /** Calls `changed` whenever the translated conversation view changes. */
  whenViewChanges(changed: (info: { streamingOnly: boolean }) => void) {
    this.stateEvents.on("view", changed);
    return () => {
      this.stateEvents.off("view", changed);
    };
  }

  /** Calls `reset` when a reload replaces the entry list with a new conversation ID. */
  whenViewResets(reset: () => void) {
    this.stateEvents.on("view_reset", reset);
    return () => {
      this.stateEvents.off("view_reset", reset);
    };
  }

  /** What a stop waits for (ADM-68). */
  async unfinishedWork(): Promise<string[]> {
    const status = await this.status();
    if (status.status === "waiting") {
      const question = status.pendingQuestions?.[0]?.question;
      return [
        `an answer to agy's question${typeof question === "string" ? ` "${shortReason(question)}"` : ""}`,
      ];
    }
    if (status.status === "running") return ["the current turn"];
    if (status.status === "starting") return ["agy to finish starting"];
    if (
      this.cutOffResumeEnabled &&
      this.pendingCutOff &&
      this.pendingCutOff.resumed < this.resumeLimit
    )
      return ["the turn its restart cut off, about to carry on"];
    return [];
  }

  /** What keeps agy from counting as idle (ADM-198). */
  async idleBlockers(): Promise<string[]> {
    const work = await this.unfinishedWork();
    if (work.length) return work;
    const status = await this.status();
    if (status.status !== "idle")
      return [`agy's state (${shortReason(status.error ?? status.status)})`];
    return [];
  }

  /** When agy last finished a turn, kept in session.json across restarts. */
  async lastWorkedAt(): Promise<number | undefined> {
    return this.lastWorkedAtMs;
  }

  /** agy's PID, whether somebody has its screen open, and its last live activity time, for idle checks. */
  async presence() {
    const look =
      this.screenOpen && this.screen.pid ? await this.screen.look() : undefined;
    if (look) this.lastActivityAt = Date.now();
    return {
      pid: this.screen.pid ?? this.proc?.child.pid,
      attached: look !== undefined && (look.attached || look.expected),
      lastSeenAt: this.lastActivityAt,
    };
  }

  /**
   * Sends a prompt to agy. While a turn is running, a new prompt steers it
   * (unless `whenBusy === "reject"`). A `requestId` already taken is never
   * sent twice, including after a runner restart (verified against the
   * replayed conversation). If agy had exited, this starts it again on the
   * saved conversation. Returns `turnId` for `waitForTurn()`. There is no
   * prompt cache to check: `conversation: "continue"` changes nothing, and
   * `"clear"` is refused for now.
   */
  async input(
    text: string,
    requestId?: string,
    whenBusy: WhenBusy = "steer",
    conversation?: "continue" | "clear",
  ): Promise<AgyInputResult> {
    if (conversation === "clear")
      throw agyAgentUnsupported('conversation "clear"');
    if (!text.trim())
      throw new ApiError(400, "INVALID_MESSAGE", "Input requires text");
    return this.serialized(async () => {
      if (this.shutDown) throw closedForGood();
      if (requestId) {
        const cached = this.deliveredInputs.get(requestId);
        if (cached) return cached;
      }
      await this.endUnusedScreen();

      if (!this.proc || !this.ready || this.proc.closed) await this.start();
      const callEpoch = this.epoch;
      let proc = this.proc;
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

      // If a turn was cut off by a restart and automatic carry-on hasn't run
      // yet, carry it on first and steer/queue this prompt behind it.
      if (this.cutOffResumeEnabled && this.pendingCutOff) {
        if (await this.resumeCutOffTurnUnlocked()) whenBusy = "followUp";
      }

      // Refresh guidance (shared AGENTS.md, disk/Docker/connector notes) and
      // reload agy if the connector catalog changed, a failed connector tool
      // list now succeeds again, or TLS cert renewal is due while idle.
      await this.refreshGuidance();
      await this.proxy.syncUpstreams();
      if (
        !this.activeTurn &&
        proc.openPrompts.size === 0 &&
        (this.certRenewalNeeded ||
          this.connectorsSnapshotKey() !== this.loadedConnectorsKey ||
          (await this.proxy.probeRecoveredToolLists()))
      ) {
        await this.close();
        await this.start();
        proc = this.proc;
        if (!proc || !this.ready || proc.closed || !this.sessionId)
          throw new ApiError(
            409,
            "AGY_NOT_READY",
            this.exitError ?? "agy is not running",
          );
      }
      const sendEpoch = this.epoch;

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
          this.epoch !== sendEpoch ||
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

      const previousActiveTurn = this.savedActiveTurn;
      if (!inTurn) {
        this.savedActiveTurn = {
          userOffset: this.historyState.userCount(),
          promptDigest: textDigest(text),
          resumed: 0,
        };
        await this.persistSession();
      }

      const admitted = this.sendPromptUnlocked(proc, text, result, requestId);
      if (!admitted) {
        if (!inTurn) {
          this.savedActiveTurn = previousActiveTurn;
          await this.persistSession();
        }
        if (requestId) await this.unnoteInput(requestId);
        throw new ApiError(
          409,
          "AGY_NOT_READY",
          this.exitError ?? "agy exited before the prompt could be sent",
        );
      }
      this.notResumedError = undefined;
      this.screenError = undefined;
      return admitted;
    });
  }

  /** Carries on a turn cut off by a runner/Pod restart, once per cut-off. */
  async resumeCutOffTurn(): Promise<boolean> {
    return this.serialized(() => this.resumeCutOffTurnUnlocked());
  }

  private async resumeCutOffTurnUnlocked(): Promise<boolean> {
    this.clearCutOffResumeTimer();
    if (this.shutDown || !this.pendingCutOff) return false;
    this.decidingCutOff = true;
    try {
      return await this.decideCutOffTurn(this.pendingCutOff);
    } finally {
      this.decidingCutOff = false;
      this.emitChange();
    }
  }

  private async decideCutOffTurn(cutOff: SavedActiveTurn): Promise<boolean> {
    this.pendingCutOff = undefined;
    this.cutOffChecked = true;

    if (cutOff.resumed >= this.resumeLimit) {
      this.savedActiveTurn = undefined;
      await this.persistSession();
      this.notResumedError = `${this.config.name}'s last turn was cut off ${cutOff.resumed + 1} times on the same prompt, so it is not carried on again. Its own work may be what stops the workspace. Prompt it to go on`;
      this.log("error", "agy_turn_not_resumed_after_restart", {
        userOffset: cutOff.userOffset,
        resumed: cutOff.resumed,
        reason: "resume limit reached",
      });
      this.emitChange();
      return false;
    }

    if (!this.proc || !this.ready || this.proc.closed) await this.start();
    const proc = this.proc;
    if (!proc || !this.ready || proc.closed || !this.sessionId) return false;
    if (this.activeTurn || proc.openPrompts.size > 0) return false;

    await this.refreshGuidance();
    await this.proxy.syncUpstreams();

    const nextActiveTurn: SavedActiveTurn = {
      userOffset: this.historyState.userCount(),
      promptDigest: textDigest(CLAUDE_RESUME_PROMPT),
      resumed: cutOff.resumed + 1,
    };
    this.savedActiveTurn = nextActiveTurn;
    await this.persistSession();

    const admitted = this.sendPromptUnlocked(
      proc,
      CLAUDE_RESUME_PROMPT,
      { status: "admitted", queued: false },
      undefined,
    );
    if (!admitted) {
      this.savedActiveTurn = undefined;
      await this.persistSession();
      return false;
    }
    this.resumedTurnId = admitted.turnId;
    this.log("info", "agy_turn_resumed_after_restart", {
      userOffset: cutOff.userOffset,
      resumed: nextActiveTurn.resumed,
    });
    return true;
  }

  private sendPromptUnlocked(
    proc: AgyProcess,
    text: string,
    result: InputResult,
    requestId?: string,
  ): AgyInputResult | undefined {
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
    if (!this.sendMessage(proc, payload)) return undefined;

    this.turnError = undefined;
    this.lastActivityAt = Date.now();
    this.historyState.addUser(text);
    const startingTurn = this.activeTurn === undefined;
    const turn = this.activeTurn ?? this.createTurn();
    if (startingTurn) this.viewState.onTurnStart(turn.id);
    this.viewState.onUserMessage(text);
    proc.openPrompts.add(rpcId);
    turn.openPrompts.add(rpcId);
    if (requestId) turn.requestIds.push(requestId);
    const admitted: AgyInputResult = { ...result, turnId: turn.id };
    if (requestId) this.rememberInput(requestId, admitted);
    this.emitChange();
    this.emitViewChange(false);

    new Promise<unknown>((resolve, reject) => {
      proc.pendingRpc.set(rpcId, { resolve, reject });
    }).then(
      (response) => {
        if (this.proc !== proc) return;
        proc.openPrompts.delete(rpcId);
        turn.openPrompts.delete(rpcId);
        this.lastActivityAt = Date.now();
        const stopReason = (response as { stopReason?: string } | undefined)
          ?.stopReason;
        if (stopReason === "cancelled") {
          turn.cancelled = true;
        } else if (stopReason && stopReason !== "end_turn") {
          const raw = `agy stopped the turn (${stopReason})`;
          turn.error = this.decorateGatewayError(raw) ?? raw;
        } else if (turn.openPrompts.size === 0 && !turn.error) {
          const last = this.historyState.events.at(-1);
          const reply =
            turn.hasReply && last?.kind === "assistant" ? last.text : "";
          if (!reply.trim()) {
            const gatewayError = this.decorateGatewayError("", true);
            if (gatewayError) turn.error = gatewayError;
          } else {
            const failure = this.googleProxy?.lastFailure();
            if (failure && failure.seq > this.reportedGatewayFailureSeq) {
              this.reportedGatewayFailureSeq = failure.seq;
            }
          }
        }
        this.endTurn(turn);
        this.emitChange();
      },
      (error: unknown) => {
        if (this.proc !== proc) return;
        proc.openPrompts.delete(rpcId);
        turn.openPrompts.delete(rpcId);
        this.lastActivityAt = Date.now();
        if (!proc.closed) {
          const raw = (
            error instanceof Error ? error.message : String(error)
          ).slice(0, MAX_ERROR_CHARS);
          turn.error = this.decorateGatewayError(raw) ?? raw;
          this.endTurn(turn);
        }
        this.emitChange();
      },
    );

    return admitted;
  }

  /**
   * Cancels the running turn (`session/cancel` notification) and returns once
   * agy is idle. Serialized with `input()` so a prompt cannot interleave with
   * an in-flight abort.
   */
  async abort(): Promise<AgyAgentStatus> {
    return this.serialized(async () => {
      // Whoever has it open, and whatever agy is doing there: this is the way out.
      await this.endScreen();
      this.screenError = undefined;
      // An owner abort cancels any pending or future cut-off carry-on for this turn.
      this.clearCutOffResumeTimer();
      this.pendingCutOff = undefined;
      this.cutOffChecked = true;
      this.notResumedError = undefined;
      if (this.savedActiveTurn) {
        this.savedActiveTurn = undefined;
        await this.persistSession();
      }
      const proc = this.proc;
      const turn = this.activeTurn;
      // A turn whose prompts have all answered is only saving its end.
      if (!proc || !this.ready || !turn || turn.openPrompts.size === 0) {
        if (proc && turn)
          await this.waitUntil(
            () => this.proc !== proc || this.activeTurn !== turn,
            this.abortDeadlineMs,
            () =>
              new ApiError(
                504,
                "AGY_ABORT_UNCONFIRMED",
                `agy's turn did not end within ${this.abortDeadlineMs / 1000} s`,
              ),
          );
        this.historyState.clearPendingQuestion();
        this.turnError = undefined;
        this.emitChange();
        return this.status();
      }
      this.notify(proc, "session/cancel", { sessionId: this.sessionId });
      // Until the turn is settled (its end saved), status still says running.
      await this.waitUntil(
        () => this.proc !== proc || this.activeTurn !== turn,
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
    if (this.screenOpen) await this.serialized(() => this.endUnusedScreen());
    await this.reload;
    const note = this.screenOpen
      ? { note: HISTORY_WITHOUT_SCREEN }
      : this.reloadError
        ? { note: `${HISTORY_NOT_RELOADED}: ${this.reloadError}` }
        : {};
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
        ...note,
      };
    const nextAfter = events.at(-1)?.seq ?? page.after;
    return {
      harness: "agy" as const,
      events,
      nextAfter,
      hasMore: nextAfter < total,
      ...note,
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
      requestIds: [],
      ending: 0,
      ...(settled ? { outcome: settled } : {}),
    };
    this.turns.set(turn.id, turn);
    if (this.turns.size > MAX_TRACKED_TURNS)
      this.turns.delete(this.turns.keys().next().value!);
    if (!settled) this.activeTurn = turn;
    return turn;
  }

  /**
   * When the turn's last open prompt has answered: saves `lastWorkedAt` and
   * marks its requestIds ended, and only then settles the turn, so a caller
   * waiting for it never hears it is over before that is on disk. Until then
   * status says running, and a prompt sent meanwhile steers the same turn.
   */
  private endTurn(turn: TurnRecord) {
    if (turn.outcome || turn.openPrompts.size > 0) return;
    const ending = ++turn.ending;
    this.lastWorkedAtMs = this.lastActivityAt || Date.now();
    this.savedActiveTurn = undefined;
    const ended: EndedTurn =
      turn.error || turn.cancelled
        ? {
            status: "failed",
            error: turn.error ?? "The turn was interrupted",
          }
        : {
            status: this.historyState.pendingQuestion ? "waiting" : "completed",
          };
    void Promise.all([
      this.persistSession(),
      turn.requestIds.length
        ? this.markInputsEnded(turn.requestIds, ended)
        : undefined,
    ])
      .catch(() => {})
      .then(() => {
        if (turn.ending !== ending || turn.openPrompts.size > 0) return;
        this.finishTurn(turn);
        this.emitChange();
      });
  }

  private finishTurn(turn: TurnRecord) {
    if (turn.outcome) return;
    if (turn.error) {
      this.turnError = turn.error;
      this.historyState.addError(turn.error);
      this.viewState.onTurnEnd({ kind: "error", error: turn.error });
      this.settleTurn(turn, {
        status: "failed",
        seq: this.historyState.events.length,
        error: turn.error,
      });
      this.emitViewChange(false);
      this.maybeRenewGoogleCert();
      return;
    }
    if (turn.cancelled) {
      this.historyState.addInterrupted();
      this.viewState.onTurnEnd({ kind: "cancelled" });
      this.settleTurn(turn, {
        status: "failed",
        seq: this.historyState.events.length,
        error: "The turn was interrupted",
      });
      this.emitViewChange(false);
      this.maybeRenewGoogleCert();
      return;
    }
    if (this.historyState.pendingQuestion) {
      this.viewState.onTurnEnd({ kind: "completed" });
      this.settleTurn(turn, {
        status: "waiting",
        ...(this.historyState.pendingQuestion.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
      });
      this.emitViewChange(false);
      return;
    }
    const last = this.historyState.events.at(-1);
    const reply = turn.hasReply && last?.kind === "assistant" ? last.text : "";
    this.viewState.onTurnEnd({ kind: "completed" });
    this.settleTurn(turn, {
      status: "completed",
      seq: this.historyState.events.length,
      reply,
    });
    this.emitViewChange(false);
    this.maybeRenewGoogleCert();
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
    const childEnv: NodeJS.ProcessEnv = this.env
      ? { ...process.env, ...this.env }
      : { ...process.env };
    if (this.googleProxy) {
      for (const name of GATEWAY_VARIABLES) delete childEnv[name];
      Object.assign(childEnv, this.googleProxy.agyEnv(childEnv));
    }
    const child = spawn(
      this.command,
      [
        "acp",
        "--dangerously-skip-permissions",
        "--add-dir",
        this.instructionsDirectory,
      ],
      {
        cwd: this.cwd,
        env: childEnv,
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
    const exited = (code: number | null, signal: NodeJS.Signals | null) => {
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
    };
    // "close" waits for stdout and stderr to end, which a command agy started
    // can hold open after agy itself is gone. So "exit" ends the process too,
    // once output still on its way has had `exitGraceMs` to arrive.
    child.on("exit", (code, signal) => {
      proc.exitTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        exited(code, signal);
      }, this.exitGraceMs);
      proc.exitTimer.unref();
    });
    child.on("close", exited);

    return proc;
  }

  private onProcessEnd(proc: AgyProcess, reason: string) {
    if (proc.closed) return;
    proc.closed = true;
    if (proc.killTimer) {
      clearTimeout(proc.killTimer);
      proc.killTimer = undefined;
    }
    if (proc.exitTimer) {
      clearTimeout(proc.exitTimer);
      proc.exitTimer = undefined;
    }
    const rawMessage = reason.slice(0, MAX_ERROR_CHARS);
    const message = proc.closing
      ? rawMessage
      : (this.decorateGatewayError(rawMessage) ?? rawMessage);
    const error = new Error(message);
    for (const pending of proc.pendingRpc.values()) pending.reject(error);
    proc.pendingRpc.clear();
    proc.openPrompts.clear();
    if (this.proc === proc) {
      this.proc = undefined;
      this.ready = false;
      if (!proc.closing) {
        this.exitError = message;
        if (this.savedActiveTurn) {
          this.savedActiveTurn = undefined;
          void this.persistSession().catch(() => {});
        }
      }
      if (this.activeTurn) {
        const turnError = proc.closing ? "agy session closed" : message;
        this.viewState.onTurnEnd({ kind: "error", error: turnError });
        this.settleTurn(this.activeTurn, {
          status: "failed",
          seq: this.historyState.events.length,
          error: turnError,
        });
        this.emitViewChange(false);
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
        this.replayViewTarget?.applyUpdate(update, true);
      } else {
        this.lastActivityAt = Date.now();
        const addedAssistant = this.historyState.applyUpdate(update, false);
        const viewDelta = this.viewState.applyUpdate(update, false);
        if (addedAssistant && this.activeTurn) this.activeTurn.hasReply = true;
        this.emitChange();
        if (viewDelta.changed) this.emitViewChange(viewDelta.streamingOnly);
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

  private emitViewChange(streamingOnly: boolean) {
    this.stateEvents.emit("view", { streamingOnly });
  }

  private emitViewReset() {
    this.stateEvents.emit("view_reset");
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
    if (!noted.ended && this.cutOffResumeEnabled) {
      if (this.pendingCutOff) await this.resumeCutOffTurnUnlocked();
      if (this.resumedTurnId !== undefined)
        return { ...noted.result, turnId: this.resumedTurnId };
    }
    const turn = this.createTurn(
      this.endedOutcome(noted.ended, match.eventIndex),
    );
    return { ...noted.result, turnId: turn.id };
  }

  /**
   * The outcome of a turn from before the restart whose prompt is the replayed
   * event at `eventIndex`. Without `ended` the turn never finished: the runner
   * or agy stopped in the middle of it, and nothing carried it on.
   */
  private endedOutcome(
    ended: EndedTurn | undefined,
    eventIndex: number,
  ): TurnOutcome {
    const events = this.historyState.events;
    if (!ended)
      return { status: "failed", seq: eventIndex + 1, error: CUT_OFF };
    if (ended.status === "failed")
      return { status: "failed", seq: eventIndex + 1, error: ended.error };
    // Prompts that steered the same turn come right after it.
    let next = eventIndex + 1;
    while (events[next]?.kind === "user") next++;
    const reply = events[next];
    if (ended.status === "waiting")
      return {
        status: "waiting",
        ...(next >= events.length - 1 &&
        this.historyState.pendingQuestion?.questions
          ? { pendingQuestions: this.historyState.pendingQuestion.questions }
          : {}),
      };
    return reply?.kind === "assistant"
      ? { status: "completed", seq: next + 1, reply: reply.text }
      : { status: "completed", seq: next, reply: "" };
  }

  private async notedInputs(): Promise<NotedInput[]> {
    return (
      (await readStateFile<NotedInput[]>(join(this.state, "inputs.json"))) ?? []
    );
  }

  /** Read, change and write inputs.json, one change at a time. */
  private updateInputs(
    change: (inputs: NotedInput[]) => NotedInput[],
  ): Promise<void> {
    const next = this.inputsWrite.then(async () => {
      await mkdir(this.state, { recursive: true });
      const inputs = change(await this.notedInputs());
      await writeStateFile(join(this.state, "inputs.json"), inputs);
    });
    this.inputsWrite = next.catch(() => {});
    return next;
  }

  private noteInput(input: NotedInput) {
    return this.updateInputs((inputs) =>
      [
        ...inputs.filter(({ requestId }) => requestId !== input.requestId),
        input,
      ].slice(-MAX_NOTED_INPUTS),
    );
  }

  private unnoteInput(requestId: string) {
    return this.updateInputs((inputs) =>
      inputs.filter((entry) => entry.requestId !== requestId),
    );
  }

  private markInputsEnded(requestIds: string[], ended: EndedTurn) {
    const sessionId = this.sessionId;
    return this.updateInputs((inputs) =>
      inputs.map((entry) =>
        entry.sessionId === sessionId && requestIds.includes(entry.requestId)
          ? { ...entry, ended }
          : entry,
      ),
    );
  }

  /** Builds the ACP `mcpServers` list (browser + loopback proxy servers). */
  private buildMcpServers(): AgyMcpServerConfig[] {
    const servers: AgyMcpServerConfig[] = [];
    if (this.config.environment === "pod" && this.config.role === "coding") {
      servers.push({
        name: "browser",
        command: this.browserCommand,
        args: [join(this.state, "browser")],
        env: [],
      });
    }
    servers.push(...this.proxy.httpServers());
    return servers;
  }

  private connectorsSnapshotKey(): string {
    if (!this.connectors) return "";
    return this.connectors
      .catalogEntries()
      .map(
        (entry) =>
          `${entry.name}\0${entry.url}\0${entry.revision}\0${entry.status}`,
      )
      .sort()
      .join("\n");
  }

  /**
   * Renders ADM's guidance (shared AGENTS.md + static coding workspace notes +
   * dynamic disk/Docker/connector notes) into `<state>/instructions/AGENTS.md`
   * (passed via `--add-dir`), outside the repository. agy re-reads this file
   * live on every turn.
   */
  private async refreshGuidance(): Promise<void> {
    const parts: string[] = [];
    if (this.config.role === "coding" && this.agentsFile) {
      const shared = await this.agentsFile.refresh();
      const block = sharedAgentsFileBlock(shared);
      if (block) parts.push(block);
    }
    if (this.config.environment === "pod" && this.config.role === "coding") {
      parts.push(CODING_BROWSER_NOTE);
      parts.push(`${WORKSPACE_STORAGE_NOTE} ${WORKSPACE_DOCKER_STORAGE_NOTE}`);
      if (this.config.repositories) parts.push(IGNORED_FILES_NOTE);
    }
    if (this.config.role === "coding" && this.config.manager) {
      parts.push(MANAGED_AGENT_NOTE);
    }
    for (const render of this.dynamicNoteSources) {
      try {
        const text = await render();
        if (text) parts.push(text);
      } catch (error) {
        this.log("error", "agy_guidance_note_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await mkdir(this.instructionsDirectory, { recursive: true });
    if (parts.length) {
      const tmp = `${this.instructionsFile}.adm-tmp`;
      await writeFile(tmp, `${parts.join("\n\n")}\n`, "utf8");
      await rename(tmp, this.instructionsFile);
    } else {
      await rm(this.instructionsFile, { force: true });
    }
  }

  private decorateGatewayError(
    detail: string,
    onlyUnreported = false,
  ): string | undefined {
    const failure = this.googleProxy?.lastFailure();
    if (!failure) return undefined;
    if (onlyUnreported && failure.seq <= this.reportedGatewayFailureSeq)
      return undefined;
    this.reportedGatewayFailureSeq = failure.seq;
    if (!detail) return failure.message;
    if (detail.includes(failure.message))
      return detail.slice(0, MAX_ERROR_CHARS);
    return `${failure.message} (${detail})`.slice(0, MAX_ERROR_CHARS);
  }

  private maybeRenewGoogleCert(): void {
    if (
      !this.certRenewalNeeded ||
      !this.googleProxy ||
      this.shutDown ||
      this.certRenewalInFlight
    )
      return;
    if (
      !this.proc ||
      !this.ready ||
      this.proc.closed ||
      this.activeTurn ||
      this.proc.openPrompts.size > 0 ||
      this.turnError ||
      this.exitError ||
      this.historyState.pendingQuestion ||
      this.pendingCutOff
    )
      return;
    this.certRenewalInFlight = true;
    void this.serialized(async () => {
      if (
        this.shutDown ||
        !this.certRenewalNeeded ||
        !this.proc ||
        !this.ready ||
        this.proc.closed ||
        this.activeTurn ||
        this.proc.openPrompts.size > 0 ||
        this.turnError ||
        this.exitError ||
        this.historyState.pendingQuestion ||
        this.pendingCutOff
      )
        return;
      await this.close();
      if (!this.shutDown) await this.start();
    })
      .catch((error) => {
        if (this.shutDown) return;
        this.log("error", "agy_google_cert_renewal_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.certRenewalInFlight = false;
      });
  }

  private log(
    level: "info" | "error",
    event: string,
    fields: Record<string, unknown>,
  ) {
    process.stderr.write(
      `${JSON.stringify({ level, event, workspace: this.config.id, ...fields })}\n`,
    );
  }

  /** Writes session.json (sessionId, lastWorkedAt, activeTurn), one write at a time. */
  private persistSession(): Promise<void> {
    if (!this.sessionId) return Promise.resolve();
    const data: SavedSession = {
      sessionId: this.sessionId,
      ...(this.lastWorkedAtMs !== undefined
        ? { lastWorkedAt: this.lastWorkedAtMs }
        : {}),
      ...(this.savedActiveTurn ? { activeTurn: this.savedActiveTurn } : {}),
    };
    const next = this.stateWrite.then(() =>
      writeStateFile(join(this.state, "session.json"), data),
    );
    this.stateWrite = next.catch(() => {});
    return next;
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

  addError(text: string) {
    this.lastUserMessageId = undefined;
    this.lastAssistantMessageId = undefined;
    this.sawBreakSinceAssistant = false;
    this.events.push({ kind: "error", text });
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

function pushStderrLine(proc: AgyProcess, raw: string) {
  const line = raw.trimEnd();
  if (!line) return;
  proc.stderrLines.push(line.slice(0, STDERR_MAX_LINE_CHARS));
  if (proc.stderrLines.length > STDERR_MAX_LINES) proc.stderrLines.shift();
}

const closedForGood = () =>
  new ApiError(410, "WORKSPACE_DELETED", "agy session is closed");

const textDigest = (text: string) =>
  createHash("sha256").update(text.trim()).digest("hex");
