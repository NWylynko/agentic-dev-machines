// A coding workspace whose harness is "claude" (TASK-141): Claude Code works
// there, in tmux session `claude` (image/adm-claude), and Pi takes no turns.
// The runner reads Claude's state for status, listAgents and `adm list`.
//
// Status comes from `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`, the record
// Claude rewrites on every change (`idle` | `busy` | `waiting`). It is
// undocumented, so image/claude-agent.test.mjs and
// packages/runner/test/claude-agent.test.mjs run the real claude against it
// and fail loudly if a Claude bump changes it
// (research/claude-code/tui-driving.md). Hooks miss an Escape; the record
// does not.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { realpathSync, watch } from "node:fs";
import { access, mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  abortClaudeLoginFailure,
  claudeLoginFailure,
  claudeLoginFailureText,
  claudeLoginResumes,
  mainThreadMessage,
} from "./claude-login.ts";
import {
  type ChatClear,
  cameFirst,
  firstMessageError,
  messageWithFileError,
} from "./chat-clear.ts";
import {
  type ClaudeRestart,
  claudeTurnEnded,
  openBackgroundCommands,
} from "./claude-resume.ts";
import {
  ClaudeTranscript,
  historyEvent,
  transcriptEntries,
  type TranscriptView,
} from "./claude-transcript.ts";
import {
  type InputBox,
  isDraftBack,
  isEmptyInputBox,
  readInputBox,
} from "./claude-input-box.ts";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import type { WorkspaceConnectors } from "./connectors.ts";
import type { KeptMessages } from "./kept-messages.ts";
import {
  isOwnerRequest,
  OWNER_REQUEST_PREFIX,
  type OwnerTurn,
  type OwnerTurnAnswer,
} from "./owner-messages.ts";
import { clockNote } from "./clock.ts";
import { shortReason } from "./drain.ts";
import { diskFullNote } from "./disk-full.ts";
import { dockerResetNote } from "./docker-reset.ts";
import {
  ApiError,
  type TurnOutcome,
  type WorkspaceConfig,
  workspaceIdPattern,
} from "./types.ts";

const execFileAsync = promisify(execFile);

/** How long Claude may take from tmux start to its first session record. */
const CLAUDE_READY_DEADLINE_MS = Number(
  process.env.ADM_CLAUDE_READY_DEADLINE_MS ?? 60_000,
);

/** Pi-only routes a Claude Code agent refuses (TASK-142). */
export const claudeAgentUnsupportedActions = new Set([
  "goals",
  "loops",
  "wakeup",
  "model",
  "resume",
  "retry",
  "compact",
]);

export function claudeAgentUnsupported(action: string): ApiError {
  return new ApiError(
    409,
    "CLAUDE_CODE_AGENT",
    `${action} is not supported for Claude Code agents: they run Claude Code in tmux, not Pi. Prompt, monitor or abort them instead`,
  );
}

/** What waits while nothing can be typed safely (claude-input-box.ts). */
export const CLAUDE_INPUT_BOX_IN_USE =
  "the unsent text in Claude Code's input box, or the screen open over it";

export const isUnsentTextError = (error: unknown) =>
  error instanceof ApiError && error.code === "CLAUDE_CODE_UNSENT_TEXT";

type ClaudeSessionRecord = {
  pid: number;
  sessionId: string;
  cwd: string;
  /** When this Claude registered, before its first record. */
  startedAt?: number;
  /** shell: the turn ended, but a background shell runs on, and Claude
   * starts a turn of its own when it ends (seen live on 2.1.316). Absent
   * while Claude starts: its first records, about 100 ms, have no status
   * (2.1.354, ADM-246). */
  status?: "idle" | "busy" | "shell" | "waiting";
  /** When `status` last changed. */
  statusUpdatedAt?: number;
  waitingFor?: string;
};

/**
 * Whether Claude's main conversation is still in Anthropic's prompt cache
 * (from the transcript: the last main-thread request's send time and the TTL
 * on its cache breakpoints, `cacheControl`). Cold means the next prompt
 * re-sends the whole conversation uncached, at full price against the plan.
 * Subagents keep their own (5 min) caches and do not keep this one warm.
 */
export type ClaudePromptCache =
  | { state: "empty" }
  | {
      state: "warm" | "cold";
      ttl: string;
      lastRequestAt: string;
      expiresAt: string;
      /** The last request's whole prompt plus its reply: what a reload resends. */
      contextTokens: number;
    }
  | { state: "unknown"; error: string };

/**
 * A cold prompt this big is refused unless the bot chooses: a fresh Claude
 * Code conversation (system prompt, tools, CLAUDE.md) is roughly 10-20k
 * tokens, so reloading less than this costs about as much as clearing.
 */
export const CLAUDE_COLD_PROMPT_TOKENS = 30_000;

/**
 * How to choose, for whoever sent the prompt (ADM-188): a bot's promptAgent,
 * the `adm` CLI, or the external MCP running it.
 */
const chooseConversation = (name: string) =>
  `A bot's promptAgent: conversation "clear" (a new conversation) or conversation "continue" (reload this one). The CLI: adm prompt ${name} TEXT --clear (same as --conversation clear) or --conversation continue.`;

export type ClaudeConversationChoice = "continue" | "clear";

export type ClaudeAgentStatus = {
  /** runtime-status activity. starting: Claude is coming up and has time left
   * (ADM-299). unavailable: it was never started here. */
  status: "idle" | "running" | "waiting" | "starting" | "unavailable" | "error";
  error?: string;
  waitingFor?: string;
  /** waiting: the questions of Claude's unanswered AskUserQuestion (TASK-161). */
  pendingQuestions?: ClaudePendingQuestion[];
  /** waiting: the AskUserQuestion could not be read (Claude changed its transcript). */
  pendingQuestionsError?: string;
  /** running only because of a background shell: no turn is in progress, so
   * a prompt starts one and abort has nothing to stop. */
  backgroundShell?: true;
  sessionId?: string;
};

/** One question of an AskUserQuestion call, as Claude shows it. */
export type ClaudePendingQuestion = {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};

/** What an agent with no turn going waits for (ADM-307), for `adm list`. */
export type ClaudeWaitsFor = {
  /** command: one it left running in the background; answer: to its question. */
  kind: "command" | "answer";
  /** Since Claude's newest answer, as `idleSeconds`. */
  seconds: number;
  /** The newest of the commands, cut short, when the transcript names them. */
  commands?: string[];
};

/** Claude's state, same default as image/adm-claude: the workspace volume. */
export function claudeStateDirectory(config: WorkspaceConfig) {
  if (!config.localRoot)
    throw new Error(
      `Workspace ${config.id} has no localRoot for Claude's state`,
    );
  return (
    process.env.ADM_CLAUDE_STATE ?? join(config.localRoot, ".adm", "claude")
  );
}

export class ClaudeCodeSession {
  readonly config: WorkspaceConfig;
  readonly state: string;
  readonly configDir: string;
  private reportedStuckPid?: number;
  /** Since when the Pod's boot, which brings Claude back, runs (main.ts). */
  bootingSince?: number;
  /** Why the newest login resumes no failed turn (ADM-217). */
  loginResumeError?: string;
  /** "change": loginResumeError was set, which no file Claude writes shows. */
  readonly loginResumeEvents = new EventEmitter().setMaxListeners(0);
  /** The turn this Claude's restart cut off (ADM-180), once a runner looks. */
  restart?: ClaudeRestart;
  /** A bot's: messages that wait for its Claude to start (ADM-260). */
  kept?: KeptMessages;
  /** What a conversation that /clear starts should know, besides its prompt. */
  newConversationNote?: (requestId?: string) => Promise<string | undefined>;
  /** What an emptied chat's first prompt should know (ADM-201). */
  clearedChatNote?: () => Promise<string | undefined>;
  // The workspace notes Pi gets as prompt sections, from the same renderers
  // and under the same conditions (packages/runner/src/workspace.ts).
  private readonly noteSources: [string, () => Promise<string | undefined>][];

  constructor(config: WorkspaceConfig, connectors?: WorkspaceConnectors) {
    this.config = config;
    if (!config.localRoot)
      throw new Error(
        `Claude Code workspace ${config.id} has no localRoot for Claude's state`,
      );
    this.state = claudeStateDirectory(config);
    this.configDir = join(this.state, "config");
    this.noteSources = [];
    // Every agent, coding or bot, as Pi's section (ADM-177).
    if (connectors)
      this.noteSources.push([
        "mcp-connectors",
        async () =>
          connectors.claudeNote(await this.loadedConnectors(), config.name),
      ]);
    // Pi's bots get it from clockExtension (ADM-116).
    if (config.role === "bot")
      this.noteSources.push(
        ["clock", async () => clockNote()],
        ["cleared-chat", async () => this.clearedChatNote?.()],
      );
    if (config.environment === "pod") {
      this.noteSources.push(["disk-full", diskFullNote()]);
      if (config.role === "coding" && process.env.DOCKER_HOST)
        this.noteSources.push([
          "docker-reset",
          dockerResetNote(process.env.DOCKER_HOST),
        ]);
    }
  }

  /**
   * The notes in effect for Claude's next turn (TASK-314): Claude's
   * UserPromptSubmit hook (image/adm-claude-notes) reads them before every
   * prompt and passes on the ones whose text changed. Keyed like Pi's
   * sections; a note that no longer applies is left out.
   */
  async notes() {
    const notes: Record<string, string> = {};
    for (const [key, render] of this.noteSources) {
      const text = await render();
      if (text) notes[key] = text;
    }
    return notes;
  }

  /**
   * The connectors the running Claude loaded, name to URL: adm-claude writes
   * mcp.json only when it starts Claude, and Claude reads it only then.
   */
  private async loadedConnectors() {
    let text: string;
    try {
      text = await readFile(join(this.state, "mcp.json"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    const { mcpServers } = JSON.parse(text) as {
      mcpServers: Record<string, { type: string; url?: string }>;
    };
    // The stdio servers (browser, bot, manager) are ADM's own.
    return new Map(
      Object.entries(mcpServers).flatMap(([name, { type, url }]) =>
        type === "http" && url ? [[name, url] as const] : [],
      ),
    );
  }

  /** tmux, on the Pod's (or TMUX_TMPDIR's) default server. */
  async tmux(...args: string[]) {
    return (await execFileAsync("tmux", args)).stdout;
  }

  /** The tmux pane running Claude, if session `claude` exists. */
  async pane() {
    let output: string;
    try {
      // "=claude:": exactly session claude, not claude-credentials.
      output = await this.tmux(
        "display-message",
        "-p",
        "-t",
        "=claude:",
        "#{pane_pid} #{session_created} #{pane_dead}",
      );
    } catch {
      return undefined;
    }
    // tmux 3.3 answers a missing session with an empty line and exit 0 while
    // another session (claude-credentials) exists; that read as pid 0 and
    // "not ready after 60 s" (TASK-309). A dead pane is kept only until
    // `adm-claude exited` has saved its exit and ended the session.
    const [pid, created, dead] = output.trim().split(" ").map(Number);
    if (!pid || dead === 1) return undefined;
    return { pid, createdAt: created! * 1000 };
  }

  /**
   * How Claude last exited (TASK-309): from its dead pane until `adm-claude
   * exited` (tmux's pane-died hook, or the next start if tmux never ran it)
   * has saved it, else from `$state/exit.json`, which that writes before it
   * ends the session.
   */
  async lastExit(): Promise<string | undefined> {
    const dead = await this.tmux(
      "display-message",
      "-p",
      "-t",
      "=claude:",
      "#{pane_dead} #{pane_dead_status}",
    ).catch(() => "");
    const [isDead, status] = dead.trim().split(" ");
    if (isDead === "1") {
      const screen = (await this.screen().catch(() => ""))
        .split("\n")
        .filter((line) => !line.startsWith("Pane is dead"))
        .join("\n");
      // tmux can mark the pane dead a moment before it has the status.
      return `it exited${status ? ` with status ${status}` : ""}; its last screen:\n${screen}`;
    }
    let exit: { status?: number; at?: string; screen?: string };
    try {
      exit = JSON.parse(await readFile(join(this.state, "exit.json"), "utf8"));
    } catch {
      return undefined; // none yet, or being written: the next read sees it
    }
    // No status: a signal ended it, or tmux missed the end (ADM-357).
    return `it exited${exit.status === undefined ? "" : ` with status ${exit.status}`} at ${exit.at}; its last screen:\n${exit.screen}`;
  }

  /**
   * Why the Pod's boot (`adm-claude boot`, run after the runner's lease) did
   * not start Claude (ADM-195), from `$state/boot-failed.json`, which the next
   * boot or start removes. The runner runs the boot again once the lifecycle or
   * provider-auth is back (runAfterLeaseCommand in main.ts).
   */
  async bootFailure(): Promise<string | undefined> {
    let failed: { status?: number; at?: string; reason?: string };
    try {
      failed = JSON.parse(
        await readFile(join(this.state, "boot-failed.json"), "utf8"),
      );
    } catch {
      return undefined; // none, or being written: the next read sees it
    }
    return `Claude Code did not start: adm-claude boot failed with status ${failed.status} at ${failed.at} (${failed.reason || "no reason given"}); it runs again when provider-auth is back or has a new login, or when the lifecycle reconnects; or start it with adm ${this.config.name}`.slice(
      0,
      2000,
    );
  }

  /**
   * Whether an `adm-claude start` is at work that has not made the tmux session
   * yet (ADM-343): it holds `$state/starting.lock` until then, and one that
   * fails or is killed holds it no longer. Like a boot, for at most the time
   * that Claude has to come up.
   */
  private async startUnderWay() {
    const lock = join(this.state, "starting.lock");
    const since = await stat(lock).then(
      ({ mtimeMs }) => mtimeMs,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined; // never started here
        throw error;
      },
    );
    if (since === undefined || Date.now() - since >= CLAUDE_READY_DEADLINE_MS)
      return false;
    // Shared, so that two looks at once never take each other for a start.
    return execFileAsync("flock", [
      "--shared",
      "--nonblock",
      lock,
      "true",
    ]).then(
      () => false,
      (error: { code?: unknown }) => {
        if (error.code === 1) return true;
        throw error;
      },
    );
  }

  /** The record of the Claude in `pane`, or undefined before its first one. */
  async record({
    pid,
    createdAt,
  }: {
    pid: number;
    createdAt: number;
  }): Promise<ClaudeSessionRecord | undefined> {
    const sessions = join(this.configDir, "sessions");
    // null: no record. undefined: Claude rewrites it in place and this read
    // caught half of it, which must not pass for a Claude that hasn't
    // started (ADM-225).
    const read = async () => {
      let text: string;
      try {
        text = await readFile(join(sessions, `${pid}.json`), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      try {
        return JSON.parse(text) as ClaudeSessionRecord;
      } catch {
        return undefined;
      }
    };
    // A Claude killed with its Pod leaves its record on the volume, and the
    // next Pod's Claude often gets the same PID: until it writes its own, the
    // old one says `idle` for a Claude that isn't there (ADM-246).
    const ofThisClaude = (record: ClaudeSessionRecord | null) =>
      record && !(record.startedAt! < createdAt) ? record : undefined;
    const record = await read();
    if (record !== undefined) return ofThisClaude(record);
    const whole = await whenDirectoryShows(
      sessions,
      read,
      async () =>
        new ApiError(
          504,
          "CLAUDE_CODE_RECORD_CUT_OFF",
          `Claude Code left its session record half written for ${CLAUDE_INPUT_DEADLINE_MS / 1000} s`,
        ),
      CLAUDE_INPUT_DEADLINE_MS,
    );
    return ofThisClaude(whole);
  }

  async screen() {
    return (await this.tmux("capture-pane", "-p", "-t", "=claude:"))
      .split("\n")
      .filter((line) => line.trim())
      .slice(-15)
      .join("\n");
  }

  /**
   * Resolves once Claude's screen matches `pattern`. A screen change has no
   * file of its own, so tmux pipe-pane streams the pane's output into one and
   * each write rechecks the screen.
   */
  async whenScreenShows(pattern: RegExp, what: string) {
    const directory = join(this.state, "screen-watch");
    await mkdir(directory, { recursive: true });
    const output = join(directory, "pane-output");
    await this.tmux(
      "pipe-pane",
      "-t",
      "=claude:",
      `cat > ${shellQuote(output)}`,
    );
    try {
      await whenDirectoryShows(
        directory,
        async () => (pattern.test(await this.screen()) ? true : undefined),
        async () => {
          const screen = await this.screen().catch((error) => String(error));
          return new ApiError(
            504,
            "CLAUDE_CODE_SCREEN_UNCONFIRMED",
            `Claude Code did not show ${what} within ${CLAUDE_INPUT_DEADLINE_MS / 1000} s; its screen:\n${screen}`.slice(
              0,
              2000,
            ),
          );
        },
        CLAUDE_INPUT_DEADLINE_MS,
      );
    } finally {
      // pipe-pane with no command closes the pane's pipe.
      await this.tmux("pipe-pane", "-t", "=claude:");
    }
  }

  async status(): Promise<ClaudeAgentStatus> {
    const pane = await this.pane();
    if (!pane) {
      const started = await access(join(this.state, "enabled")).then(
        () => true,
        () => false,
      );
      if (!started)
        return {
          status: "unavailable",
          error: `Claude Code has not been started yet: adm create does that last, once the workspace is ready, and adm ${this.config.name} does it too`,
        };
      const bootFailure = await this.bootFailure();
      if (bootFailure) return { status: "error", error: bootFailure };
      if (
        this.bootingSince !== undefined &&
        Date.now() - this.bootingSince < CLAUDE_READY_DEADLINE_MS
      )
        return { status: "starting" };
      const exit = await this.lastExit();
      if (!exit) {
        if (await this.startUnderWay()) return { status: "starting" };
        // That start may have ended well since the look at the pane above.
        if (await this.pane()) return this.status();
      }
      return {
        status: "error",
        error: (exit
          ? `Claude Code is not running: ${exit}`
          : `Claude Code is not running: its tmux session claude ended. See why with adm ${this.config.name}`
        ).slice(0, 2000),
      };
    }
    const record = await this.record(pane);
    if (!record || record.status === undefined) {
      // No record or status yet: Claude is starting, or stuck on a screen nobody
      // answers. Decided when status is read, so no timer runs.
      if (Date.now() - pane.createdAt < CLAUDE_READY_DEADLINE_MS)
        return { status: "starting" };
      const screen = await this.screen().catch((error) => String(error));
      const error = `Claude Code has not become ready ${Math.round(CLAUDE_READY_DEADLINE_MS / 1000)} s after it started in tmux session claude; its screen:\n${screen}`;
      if (this.reportedStuckPid !== pane.pid) {
        this.reportedStuckPid = pane.pid;
        process.stderr.write(
          `${JSON.stringify({ level: "error", event: "claude_not_ready", workspace: this.config.id, pid: pane.pid, screen })}\n`,
        );
      }
      return { status: "error", error: error.slice(0, 2000) };
    }
    const activity = {
      idle: "idle",
      busy: "running",
      shell: "running",
      waiting: "waiting",
    }[record.status] as ClaudeAgentStatus["status"] | undefined;
    if (!activity)
      return {
        status: "error",
        error: `Claude Code's session record has status ${JSON.stringify(record.status)}, which this ADM release does not know: Claude changed its session record`,
      };
    // Only Claude's transcript has the question: read it while waiting.
    const question =
      activity === "waiting"
        ? claudePendingQuestions(await this.unansweredQuestion())
        : undefined;
    // Idle, but because its login was refused mid-turn (ADM-217).
    const loginFailure =
      record.status === "idle" || record.status === "shell"
        ? await claudeLoginFailure(this)
        : undefined;
    const problem = loginFailure
      ? claudeLoginFailureText(this, loginFailure)
      : record.status === "idle"
        ? await this.restart?.problem()
        : undefined;
    return {
      status: activity,
      ...(problem ? { error: problem.slice(0, 2000) } : {}),
      ...(record.waitingFor ? { waitingFor: record.waitingFor } : {}),
      ...(question && "questions" in question
        ? { pendingQuestions: question.questions }
        : {}),
      ...(question && "error" in question
        ? { pendingQuestionsError: question.error }
        : {}),
      ...(record.status === "shell" ? { backgroundShell: true as const } : {}),
      sessionId: record.sessionId,
    };
  }

  /** What a Claude in `status` waits for with its turn over (ADM-307). */
  async waitsFor({
    status,
    backgroundShell,
  }: ClaudeAgentStatus): Promise<ClaudeWaitsFor | undefined> {
    if (status !== "waiting" && !backgroundShell) return undefined;
    const pane = await this.pane();
    const answeredAt = await this.lastWorkedAt();
    if (!pane || answeredAt === undefined) return undefined;
    const seconds = Math.max(0, Math.floor((Date.now() - answeredAt) / 1000));
    if (status === "waiting") return { kind: "answer", seconds };
    // Only this Claude's: an earlier one's commands ended with it.
    const commands = openBackgroundCommands(
      (await this.transcriptTail()).filter(
        ({ timestamp }) => Date.parse(timestamp ?? "") >= pane.createdAt,
      ),
    ).filter((command) => command !== undefined);
    return {
      kind: "command",
      seconds,
      ...(commands.length
        ? { commands: commands.slice(-5).map(shortReason) }
        : {}),
    };
  }

  /** Claude is up and no turn or question is in progress. */
  async takesPrompts() {
    const { status, backgroundShell } = await this.status();
    return status === "idle" || backgroundShell === true;
  }

  /**
   * Types a prompt into Claude and submits it (TASK-142): one tmux call
   * pastes it as a bracketed paste (newlines stay text) and presses Enter.
   * Typed mid-turn, Claude queues it and takes it at its next safe point, so
   * steer and followUp both just type. Confirmed by the transcript: a user
   * entry, or a queue-operation enqueue, with this text. The one place that
   * types text into Claude, so everything typed is cleaned here (ADM-270).
   * A draft in the input box is put aside with Claude's own ctrl+s first, and
   * Claude puts it back once it has the prompt (ADM-275).
   */
  async input(
    text: string,
    requestId: string | undefined,
    whenBusy: "steer" | "followUp" | "reject",
    conversation?: ClaudeConversationChoice,
  ) {
    const message = textForClaudesTerminal(text);
    if (!message.trim())
      throw new ApiError(400, "INVALID_MESSAGE", "Input requires text");
    const delivered = requestId
      ? this.deliveredInputs.get(requestId)
      : undefined;
    if (delivered) return delivered;
    await this.whenStarted();
    // Sent again after a restart: what Claude had then goes on by itself.
    const before = await this.deliveredBeforeRestart(requestId, message);
    if (before) {
      await this.restart?.resume();
      this.deliveredInputs.set(requestId!, before);
      return before;
    }
    // The turn a restart cut off goes first, and this prompt queues behind it.
    // A new conversation drops it, but only once there is one.
    if (conversation !== "clear" && (await this.restart?.resume())) {
      whenBusy = "followUp";
      conversation = "continue"; // reloaded already, if it was cold
    }
    const note =
      conversation === "clear"
        ? await this.newConversationNote?.(requestId)
        : undefined;
    const prompt = note
      ? `${message}\n\n${textForClaudesTerminal(note)}`
      : message;
    // After /clear Claude names its new conversation before it creates the
    // transcript: the prompt is confirmed in that file, from its start.
    const clearedSession =
      conversation === "clear" ? await this.clear() : undefined;
    if (clearedSession) await this.restart?.drop();
    if (conversation === undefined) await this.refuseColdPrompt();
    const status = await this.status();
    if (status.status === "waiting")
      throw new ApiError(
        409,
        "CLAUDE_CODE_WAITING",
        `Claude Code is waiting for an answer to its own question (${status.waitingFor ?? "input needed"}): a prompt would be typed into that question. Abort it first, or answer it with adm ${this.config.name}`,
      );
    if (["error", "unavailable", "starting"].includes(status.status))
      throw new ApiError(
        409,
        "CLAUDE_CODE_NOT_READY",
        `Claude Code cannot take a prompt: ${status.error ?? "it has not started yet"}`,
      );
    const inTurn = status.status === "running" && !status.backgroundShell;
    if (inTurn && whenBusy === "reject")
      throw new ApiError(
        409,
        "AGENT_BUSY",
        "Claude Code is working on a turn; send with whenBusy steer or followUp to queue the prompt",
      );
    const transcript = clearedSession
      ? this.transcriptOf(clearedSession)
      : await this.transcriptFile();
    const offset = transcript
      ? ((await stat(transcript).catch(() => undefined))?.size ?? 0)
      : 0;
    const result = {
      status: "admitted",
      queued: inTurn,
      ...(clearedSession ? { clearedSession } : {}),
    };
    const box = await this.inputBoxForPrompt();
    // Only for a draft: on an empty box ctrl+s brings back a stashed one.
    const putAside = typeof box === "object" && box.draft;
    if (requestId)
      await this.noteInput({
        requestId,
        text: textDigest(message),
        file: transcript,
        offset,
        result,
      });
    // load-buffer reads stdin: an argument is capped ("command too long").
    const buffer = `adm-input-${randomUUID()}`;
    const load = spawn("tmux", ["load-buffer", "-b", buffer, "-"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let loadError = "";
    load.stderr.on("data", (chunk) => (loadError += chunk));
    load.stdin.end(prompt);
    const [code] = await once(load, "close");
    if (code !== 0)
      throw new Error(`tmux load-buffer failed (${code}): ${loadError}`);
    await this.tmux(
      ...(putAside ? ["send-keys", "-t", "=claude:", "C-s", ";"] : []),
      "paste-buffer",
      "-p",
      "-d",
      "-b",
      buffer,
      "-t",
      "=claude:",
      ";",
      "send-keys",
      "-t",
      "=claude:",
      "Enter",
    );
    const expected = prompt.trim();
    const directory = transcript
      ? dirname(transcript)
      : this.transcriptDirectory();
    // A Claude with no conversation yet (a bot's, opened by adm NAME) has
    // no transcript directory to watch; Claude creates the same one.
    await mkdir(directory, { recursive: true });
    await whenDirectoryShows(
      directory,
      async () => {
        const file = transcript ?? (await this.transcriptFile());
        if (!file) return undefined;
        const taken = await tookPrompt(
          file,
          transcript ? offset : 0,
          (prompt) => prompt === expected,
        );
        return taken || undefined;
      },
      async () => {
        // The screen has the message, and the owner's is in no log (ADM-379).
        const screen = isOwnerRequest(requestId)
          ? "(not shown: it has the owner's message)"
          : await this.screen().catch((error) => String(error));
        process.stderr.write(
          `${JSON.stringify({ level: "error", event: "claude_prompt_unconfirmed", workspace: this.config.id, requestId, screen })}\n`,
        );
        return new ApiError(
          504,
          "CLAUDE_CODE_PROMPT_UNCONFIRMED",
          `Claude Code did not take the prompt within ${CLAUDE_INPUT_DEADLINE_MS / 1000} s; its screen:\n${screen}`.slice(
            0,
            2000,
          ),
        );
      },
      CLAUDE_INPUT_DEADLINE_MS,
    );
    if (requestId) {
      this.deliveredInputs.set(requestId, result);
      // Only a retry after a lost acknowledgement needs the receipt.
      if (this.deliveredInputs.size > 256)
        this.deliveredInputs.delete(this.deliveredInputs.keys().next().value!);
    }
    // A shell command stays stashed until someone presses ctrl+s: in the box
    // it would keep the next /clear out.
    if (putAside && !box.shell) await this.whenDraftIsBack(true, requestId);
    return result;
  }

  /**
   * The input box a prompt is about to be typed into, or a refusal when it
   * can't be typed there alone. The screen may lag behind Claude's record, so
   * it is looked at again for a moment before it is refused.
   */
  private async inputBoxForPrompt() {
    const deadline = Date.now() + CLAUDE_SCREEN_SETTLE_MS;
    for (;;) {
      const box = await this.inputBox();
      const inTheWay =
        box === "none"
          ? "another screen is open over its input box, such as a menu, a search or tmux's scrollback"
          : box !== "hidden" && box.draft && box.stashed
            ? "someone left unsent text in its input box and has another draft stashed, and Claude can put only one aside"
            : box !== "hidden" && box.shell && !box.draft
              ? "someone left its input box in shell mode, which would run this message as a command"
              : undefined;
      if (!inTheWay) return box;
      if (Date.now() >= deadline)
        throw new ApiError(
          409,
          "CLAUDE_CODE_UNSENT_TEXT",
          `${this.config.name} did not get this message and nothing was typed: ${inTheWay}. Send it again later. A person can clear the way with adm ${this.config.name}, by sending or deleting the text or closing the screen`,
        );
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * The next prompt finds the draft in the box again instead of coming back
   * while it is typed. Claude leaves a draft that is a slash command stashed,
   * so one that ADM put aside itself it also brings back (ADM-289). What was
   * typed before has happened already, so nothing here may fail it: its
   * sender would send it twice.
   */
  private async whenDraftIsBack(putAsideByAdm: boolean, requestId?: string) {
    let problem = "if Claude shows `draft stashed`, ctrl+s brings it back";
    try {
      if (await this.showsDraftBack(putAsideByAdm)) return;
      if (putAsideByAdm && (await this.bringDraftBack())) return;
    } catch (error) {
      problem = String(error);
    }
    process.stderr.write(
      `${JSON.stringify({ level: "warn", event: "claude_draft_not_back", workspace: this.config.id, requestId, problem })}\n`,
    );
  }

  /** Waits a moment for Claude to put its stashed draft back in the box. */
  private async showsDraftBack(putAsideByAdm: boolean) {
    const deadline = Date.now() + CLAUDE_SCREEN_SETTLE_MS;
    for (;;) {
      if (isDraftBack(await this.inputBox(), putAsideByAdm)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /**
   * Presses ctrl+s for a draft that ADM put aside: once, and only on an empty
   * box beside Claude's notice, because it also works the other way and would
   * replace the stashed draft with what someone is typing.
   */
  private async bringDraftBack() {
    const box = await this.inputBox();
    if (typeof box === "string" || !box.empty || !box.stashed) return false;
    await this.tmux("send-keys", "-t", "=claude:", "C-s");
    return this.showsDraftBack(true);
  }

  /**
   * A message to a bot, from an agent it manages or another bot. Nobody is
   * there to choose the conversation, so it is as for the bot's own wakeup:
   * a cold one is never reloaded (Nick, 2026-12-16).
   */
  async message(content: string, requestId: string) {
    await this.whenStarted();
    // The turn a restart cut off goes first, and in its conversation.
    const resumed = await this.restart?.resume();
    return this.input(
      content,
      requestId,
      "followUp",
      resumed ? "continue" : await this.wakeupConversation(),
    );
  }

  /**
   * The answer to a request that an earlier runner typed into Claude and
   * Claude took: request IDs outlive a restart (ADM-180), since the lifecycle
   * sends a prompt again when its answer was lost with the Pod.
   */
  private async deliveredBeforeRestart(
    requestId: string | undefined,
    message: string,
  ) {
    const noted = requestId
      ? (await this.notedInputs()).find(
          (input) => input.requestId === requestId,
        )
      : undefined;
    if (!noted || noted.text !== textDigest(message)) return undefined;
    // Claude had no transcript yet: it is in one that was written since, and
    // the chat may have been cleared again.
    for (const file of noted.file ? [noted.file] : await this.everyTranscript())
      if (
        // A note for a new conversation may follow it.
        await tookPrompt(file, noted.offset, (prompt) =>
          prompt.startsWith(message.trim()),
        )
      )
        return noted.result;
    return undefined;
  }

  private async everyTranscript() {
    const directory = this.transcriptDirectory();
    const names = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return names
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => join(directory, name));
  }

  private async notedInputs() {
    const noted = await readStateFile<NotedInput[]>(
      join(this.state, "inputs.json"),
    );
    return noted ?? [];
  }

  /** Before it is typed: whether Claude took it is in the transcript. */
  private async noteInput(input: NotedInput) {
    const inputs = [
      ...(await this.notedInputs()).filter(
        ({ requestId }) => requestId !== input.requestId,
      ),
      input,
    ].slice(-64);
    await writeStateFile(join(this.state, "inputs.json"), inputs);
  }

  /** Calls `changed` whenever `unfinishedWork` may have a new answer. */
  async whenSessionChanges(changed: () => void) {
    const sessions = join(this.configDir, "sessions");
    await mkdir(sessions, { recursive: true });
    const watcher = watch(sessions, changed);
    // The caller's own recheck interval still notices a change.
    watcher.on("error", (error) => {
      process.stderr.write(
        `${JSON.stringify({ level: "error", event: "claude_session_watch_failed", workspace: this.config.id, error: String(error) })}\n`,
      );
    });
    this.loginResumeEvents.on("change", changed);
    return () => {
      this.loginResumeEvents.off("change", changed);
      watcher.close();
    };
  }

  /**
   * What a stop waits for (ADM-68). A background shell is no turn: like any
   * running process, it is lost on a stop. A turn its login ended counts only
   * once the newer login is here (ADM-217): one may never come, and a start
   * resumes the turn too.
   */
  async unfinishedWork(): Promise<string[]> {
    const status = await this.status();
    if (status.status === "waiting") {
      const question = (
        status.pendingQuestions?.[0] as { question?: unknown } | undefined
      )?.question;
      return [
        `an answer to Claude's question${typeof question === "string" ? ` "${shortReason(question)}"` : ""} (adm ${this.config.name})`,
      ];
    }
    if (status.status === "running" && !status.backgroundShell)
      return ["the current turn"];
    if (status.status === "starting" && (await this.pane()))
      return ["Claude Code to finish starting"];
    // A Claude that is not up resumes nothing.
    const loginFailure =
      status.status === "idle" || status.backgroundShell
        ? await claudeLoginFailure(this)
        : undefined;
    if (loginFailure && claudeLoginResumes(this, loginFailure))
      return ["the current turn, about to resume on the renewed Claude login"];
    return status.status === "idle"
      ? [
          ...((await this.restart?.unfinishedWork()) ?? []),
          ...(this.kept?.count ? ["a message it has not been given yet"] : []),
        ]
      : [];
  }

  /**
   * What keeps Claude from counting as idle (ADM-198): what a stop waits for,
   * a background task, which a stop would lose, and any state this can't read.
   */
  async idleBlockers(): Promise<string[]> {
    const work = await this.unfinishedWork();
    if (work.length) return work;
    const status = await this.status();
    if (status.backgroundShell)
      return ["a background task Claude Code started"];
    if (status.status !== "idle")
      return [
        `Claude Code's state (${shortReason(status.error ?? status.status)})`,
      ];
    if (await this.restart?.problem())
      return ["a turn its restart cut off, which needs a prompt"];
    const failure = await claudeLoginFailure(this);
    return failure && !failure.aborted
      ? ["a turn that waits for a newer Claude login"]
      : [];
  }

  /** Claude's process, whether a terminal shows it, and its last activity. */
  async presence() {
    const pane = await this.pane();
    const [attached = 0, lastAttached = 0] = pane
      ? (
          await this.tmux(
            "display-message",
            "-p",
            "-t",
            "=claude:",
            "#{session_attached} #{session_last_attached}",
          )
        )
          .trim()
          .split(" ")
          .map(Number)
      : [];
    const transcript = await this.transcriptFile();
    const written = transcript
      ? await stat(transcript).then(
          ({ mtimeMs }) => mtimeMs,
          (error) => {
            if (error.code === "ENOENT") return 0;
            throw error;
          },
        )
      : 0;
    return {
      pid: pane?.pid,
      attached: attached > 0,
      lastSeenAt: Math.max(lastAttached * 1000, written),
    };
  }

  /**
   * Resolves once Claude takes prompts, for a start (ADM-68): adm-claude boot
   * runs after the runner has its lease, so Claude comes up after the Pod is
   * ready. Fails at once with this Pod's boot failure.
   */
  async whenReady() {
    const sessions = join(this.configDir, "sessions");
    await mkdir(sessions, { recursive: true });
    return whenDirectoryShows(
      [sessions, this.state],
      async () => {
        const status = await this.status();
        if (["idle", "running", "waiting"].includes(status.status))
          return status;
        const failure = await stat(join(this.state, "boot-failed.json")).catch(
          () => undefined,
        );
        if (failure && failure.mtimeMs > performance.timeOrigin)
          throw new ApiError(
            409,
            "CLAUDE_CODE_NOT_READY",
            (await this.bootFailure()) ?? "adm-claude boot failed",
          );
        return undefined;
      },
      async () => {
        const status = await this.status();
        return new ApiError(
          409,
          "CLAUDE_CODE_NOT_READY",
          status.error ??
            `Claude Code did not start within ${CLAUDE_READY_DEADLINE_MS / 1000} s`,
        );
      },
      CLAUDE_READY_DEADLINE_MS,
    );
  }

  /** Claude is up and not ready yet. One that isn't up is not starting. */
  async isStarting() {
    const pane = await this.pane();
    if (!pane || Date.now() - pane.createdAt >= CLAUDE_READY_DEADLINE_MS)
      return false;
    return (await this.record(pane))?.status === undefined;
  }

  private async whenStarted() {
    if (await this.isStarting()) await this.whenReady();
  }

  /** Escape to Claude, as a person would: ends the turn or Claude's question. */
  async abort() {
    const before = await this.status();
    // Escape when idle does nothing useful, and two in a row open Claude's
    // rewind menu: press it only while Claude works or asks. A background
    // shell is no turn: Escape does not stop it.
    if (
      (before.status !== "running" && before.status !== "waiting") ||
      before.backgroundShell
    ) {
      // Nothing to stop, but a turn its login stopped would be resumed.
      await abortClaudeLoginFailure(this);
      await this.restart?.drop();
      return this.status();
    }
    // Claude ignores answers to a question for its first 250 ms
    // (`answerGraceMs`/`ignoreAnswersWithinMs` = 250 in 2.1.316 and 2.1.326),
    // so a keypress meant for the screen before can't answer it. An Escape in
    // that window is dropped and the question stays open (image smoke,
    // 2026-11-17: 2.1.316 half the runs, 2.1.326 every run). The window opens
    // no later than the question reaches the screen, so wait for it there,
    // then sit out Claude's own timer: there is no event for its end.
    // The hint is "Esc to cancel" up to 2.1.337, "esc to cancel" on 2.1.354.
    if (before.status === "waiting") {
      await this.whenScreenShows(/esc to cancel/i, "its question");
      await new Promise((resolve) =>
        setTimeout(resolve, CLAUDE_QUESTION_ANSWER_GRACE_MS),
      );
    }
    await this.tmux("send-keys", "-t", "=claude:", "Escape");
    const pane = await this.pane();
    if (!pane) return this.status();
    await whenDirectoryShows(
      join(this.configDir, "sessions"),
      async () =>
        (await this.record(pane))?.status === "idle" ? true : undefined,
      async () => {
        const screen = await this.screen().catch((error) => String(error));
        return new ApiError(
          504,
          "CLAUDE_CODE_ABORT_UNCONFIRMED",
          `Claude Code is not idle ${CLAUDE_INPUT_DEADLINE_MS / 1000} s after Escape; its screen:\n${screen}`.slice(
            0,
            2000,
          ),
        );
      },
      CLAUDE_INPUT_DEADLINE_MS,
    );
    // An Escape before Claude's first words leaves no trace.
    await this.restart?.end();
    return this.status();
  }

  /**
   * How a Claude bot's own wakeup (ADM-192), or a message to it (ADM-185),
   * meets its conversation. A warm or empty one continues, and so does one
   * with a turn in progress, behind which it queues. A cold one, or one whose
   * cache can't be read, starts fresh with this as its first prompt. Never
   * reloads uncached history (Nick, 2026-12-16): the longest wakeup (3600 s)
   * is the cache's 1 h, so it always lands just past expiry.
   */
  async wakeupConversation(): Promise<ClaudeConversationChoice> {
    const { status, backgroundShell } = await this.status();
    if (status === "running" && !backgroundShell) return "continue";
    const cache = await this.promptCache();
    return cache.state === "warm" || cache.state === "empty"
      ? "continue"
      : "clear";
  }

  /**
   * Refuses a prompt that would reload a big conversation whose prompt cache
   * expired: the bot must choose `conversation` "continue" (pay for it) or
   * "clear" (start fresh from a briefing). Never decided for it.
   */
  private async refuseColdPrompt() {
    const cache = await this.promptCache();
    if (cache.state === "unknown")
      throw new ApiError(
        409,
        "CLAUDE_CODE_CACHE_UNKNOWN",
        `Cannot tell whether Claude Code's prompt cache is warm (${cache.error}); choose the conversation: ${chooseConversation(this.config.name)}`,
      );
    if (
      cache.state !== "cold" ||
      cache.contextTokens < CLAUDE_COLD_PROMPT_TOKENS
    )
      return;
    const idle = Date.now() - Date.parse(cache.lastRequestAt);
    throw new ApiError(
      409,
      "CLAUDE_CODE_CACHE_COLD",
      `${this.config.name}'s prompt cache is cold: its last request was ${formatDuration(idle)} ago and the cache lasts ${cache.ttl}. This prompt would reload its whole conversation, ${Math.round(cache.contextTokens / 1000)}k tokens, uncached, which uses a lot of the Claude plan. Prefer starting it fresh: read its last few messages (monitorAgent with last, or adm history) and its ticket, then send a prompt that briefs it in a new conversation. The code and commits stay; only the conversation goes. Keep the conversation only when it truly needs its whole history. ${chooseConversation(this.config.name)}`,
    );
  }

  /**
   * /clear, as a person would type it: Claude starts a new conversation
   * (a new transcript and session ID) and the old one stays on disk. Only
   * while idle: typed mid-turn it would queue behind the turn. A draft in the
   * input box is put aside first and is back when this returns (ADM-289), but
   * not for the idle clear: someone may be coming back to finish it.
   */
  private async clear(by?: ChatClear["by"]): Promise<string> {
    const status = await this.status();
    if (status.status === "waiting")
      throw new ApiError(
        409,
        "CLAUDE_CODE_WAITING",
        `Claude Code is waiting for an answer to its own question (${status.waitingFor ?? "input needed"}): abort it before clearing its conversation`,
      );
    if (status.status !== "idle")
      throw new ApiError(
        409,
        status.status === "running" ? "AGENT_BUSY" : "CLAUDE_CODE_NOT_READY",
        status.status === "running"
          ? `Claude Code is ${status.backgroundShell ? "running a background shell" : "working on a turn"}: clear its conversation once it is idle, or abort it first`
          : `Claude Code cannot clear its conversation: ${status.error ?? "it has not started yet"}`,
      );
    const pane = await this.pane();
    if (!pane) throw new Error("Claude Code's tmux session ended");
    const { empty, putAside } = await this.emptyInputBox(by === "idle");
    if (!empty) {
      const stashed = putAside && !(await this.bringDraftBack());
      throw new ApiError(
        409,
        "CLAUDE_CODE_UNSENT_TEXT",
        `Claude Code's input box has text that can't be put aside safely, or another screen is open over it. Clearing the conversation could send or lose unsent text: open it with adm ${this.config.name}, send or delete the text or close the screen, then try again${stashed ? ". ADM pressed ctrl+s there to put the text aside: if Claude shows `draft stashed`, ctrl+s in an empty box brings it back" : ""}`,
      );
    }
    await this.tmux(
      "send-keys",
      "-t",
      "=claude:",
      "-l",
      "/clear",
      ";",
      "send-keys",
      "-t",
      "=claude:",
      "Enter",
    );
    const sessionId = await whenDirectoryShows(
      join(this.configDir, "sessions"),
      async () => {
        const record = await this.record(pane);
        // Claude is busy with /clear itself for a moment: a prompt typed then
        // would find it working on a turn (ADM-266).
        return record &&
          record.sessionId !== status.sessionId &&
          record.status === "idle"
          ? record.sessionId
          : undefined;
      },
      async () => {
        const screen = await this.screen().catch((error) => String(error));
        return new ApiError(
          504,
          "CLAUDE_CODE_CLEAR_UNCONFIRMED",
          `Claude Code did not start a new conversation within ${CLAUDE_INPUT_DEADLINE_MS / 1000} s of /clear; its screen:\n${screen}`.slice(
            0,
            2000,
          ),
        );
      },
      CLAUDE_INPUT_DEADLINE_MS,
    );
    this.clearedTo = sessionId;
    await this.whenDraftIsBack(putAside);
    process.stderr.write(
      `${JSON.stringify({ level: "info", event: "claude_conversation_cleared", workspace: this.config.id, previousSessionId: status.sessionId, sessionId })}\n`,
    );
    return sessionId;
  }

  /**
   * Whether /clear can be typed without touching anyone's unsent text, which
   * is put aside for it with Claude's own ctrl+s. That and /clear are never
   * typed in one go: a ctrl+s that did nothing would send the text with it.
   * Claude's record says idle a moment before its screen does: until then the
   * box is still the turn's, or half drawn. Nothing announces the new screen,
   * so it is looked at again for a moment. The idle clear looks once and
   * presses nothing: someone may attach meanwhile, and it comes round again.
   */
  private async emptyInputBox(idleClear: boolean) {
    let deadline = Date.now() + (idleClear ? 0 : CLAUDE_SCREEN_SETTLE_MS);
    let putAside = false;
    for (;;) {
      const { capture, cursor, inMode, rows } = await this.screenWithCursor();
      // In tmux's copy mode keys don't reach Claude.
      if (!inMode && isEmptyInputBox(capture, cursor))
        return { empty: true, putAside };
      const box = inMode ? "none" : readInputBox(capture, cursor, rows);
      if (
        !idleClear &&
        !putAside &&
        typeof box === "object" &&
        box.draft &&
        !box.shell &&
        !box.stashed
      ) {
        await this.tmux("send-keys", "-t", "=claude:", "C-s");
        putAside = true;
        deadline = Date.now() + CLAUDE_SCREEN_SETTLE_MS;
      } else if (Date.now() >= deadline) return { empty: false, putAside };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private async inputBox(): Promise<InputBox> {
    const { capture, cursor, inMode, rows } = await this.screenWithCursor();
    return inMode ? "none" : readInputBox(capture, cursor, rows);
  }

  private async screenWithCursor() {
    // One tmux call, so the cursor and the screen belong together.
    const output = await this.tmux(
      "display-message",
      "-p",
      "-t",
      "=claude:",
      "#{cursor_x} #{cursor_y} #{pane_in_mode} #{pane_height}",
      ";",
      "capture-pane",
      "-e",
      "-p",
      "-t",
      "=claude:",
    );
    const end = output.indexOf("\n");
    const [x, y, inMode, rows] = output.slice(0, end).split(" ").map(Number);
    return {
      capture: output.slice(end + 1),
      cursor: { x: x!, y: y! },
      inMode: inMode !== 0,
      rows: rows!,
    };
  }

  /**
   * Empties the bot's chat with no prompt to follow (ADM-201). Refuses while
   * anything is unfinished. Undefined when the chat is empty already.
   */
  async clearChat(by: ChatClear["by"]) {
    await this.whenStarted();
    const work = await this.unfinishedWork();
    if (work.length)
      throw new ApiError(
        409,
        "AGENT_BUSY",
        `${this.config.name} still has ${work.join(" and ")}: clear its chat once that is over, or stop it first with adm abort ${this.config.name}`,
      );
    if (await this.isEmptyChat()) return undefined;
    const lastMessage = await this.transcript(async ({ index, event }) => {
      const reply = index.events.findLast(({ kind }) => kind === "assistant");
      const said = reply && (await event(reply));
      return said?.kind === "assistant" ? said.text : undefined;
    });
    const chat = await this.clear(by);
    // A turn that a restart cut off belongs to the old chat.
    await this.restart?.drop();
    return { chat, lastMessage };
  }

  /**
   * The newest message Claude has read, for the call of clearChat it is in
   * (ADM-211). Claude writes its transcript in batches: once the call is
   * there, so is every message before it.
   */
  async newestMessage() {
    const { newest, answeredBefore } = await whenDirectoryShows(
      this.transcriptDirectory(),
      () =>
        this.transcript(async ({ index: { clearChat }, entry }) =>
          clearChat
            ? {
                newest: clearChat.message && (await entry(clearChat.message)),
                answeredBefore: clearChat.answeredBefore,
              }
            : undefined,
        ),
      async () =>
        new ApiError(
          504,
          "CLAUDE_CODE_CALL_UNCONFIRMED",
          "Claude Code's transcript does not show the call of clearChat",
        ),
      CLAUDE_INPUT_DEADLINE_MS,
    );
    const shown = newest && historyEvent(newest);
    if (shown?.kind !== "user" || cameFirst(shown.text, answeredBefore))
      throw firstMessageError();
    if (
      JSON.stringify(newest?.message?.content ?? "").includes('"type":"image"')
    )
      throw messageWithFileError();
    return shown.text;
  }

  /** Whether Claude has answered nothing yet, in `sessionId` if given. */
  async isEmptyChat(sessionId?: string) {
    if (sessionId && (await this.status()).sessionId !== sessionId)
      return false;
    return (await this.promptCache()).state === "empty";
  }

  async promptCache(): Promise<ClaudePromptCache> {
    const entries =
      (await this.transcript(({ index, entries }) =>
        entries(index.request, index.response),
      )) ?? [];
    let response: TranscriptEntry | undefined;
    let request: TranscriptEntry | undefined;
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (entry.isSidechain) continue;
      if (
        !request &&
        entry.type === "api-request" &&
        entry.querySource === "repl_main_thread"
      )
        request = entry;
      if (
        !response &&
        entry.type === "assistant" &&
        entry.message?.usage &&
        entry.message.model !== "<synthetic>"
      )
        response = entry;
      if (request && response) break;
    }
    if (!response) return { state: "empty" };
    const sentAt = Date.parse(request?.timestamp ?? "");
    if (!request || Number.isNaN(sentAt))
      return {
        state: "unknown",
        error:
          "Claude's transcript has a reply but no main-thread api-request entry with its send time: Claude changed its transcript",
      };
    // The conversation's newest cache breakpoint; no ttl is Anthropic's 5 min.
    const marker = request.cacheControl?.at(-1)?.value;
    const ttl = marker ? (marker.ttl ?? "5m") : undefined;
    const ttlMs = ttl === "1h" ? 3600_000 : ttl === "5m" ? 300_000 : undefined;
    if (!ttl || !ttlMs)
      return {
        state: "unknown",
        error: `Claude's last request has cache marker ${JSON.stringify(marker ?? null)}, which this ADM release does not know: Claude changed its transcript`,
      };
    const usage = response.message!.usage!;
    const contextTokens =
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.output_tokens ?? 0);
    const expiresAt = sentAt + ttlMs;
    return {
      state: Date.now() < expiresAt ? "warm" : "cold",
      ttl,
      lastRequestAt: new Date(sentAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      contextTokens,
    };
  }

  /**
   * What `use` finds in the current conversation, or in `sessionId`'s;
   * undefined when there is none yet. Never read a transcript whole (ADM-309):
   * what a call needs is in the index, at a known place, or in the tail.
   */
  private async transcript<T>(
    use: (view: TranscriptView) => Promise<T>,
    sessionId?: string,
  ): Promise<T | undefined> {
    const file = sessionId
      ? this.transcriptOf(sessionId)
      : await this.transcriptFile();
    if (!file) return undefined;
    const transcript = this.transcripts.get(file) ?? new ClaudeTranscript(file);
    // The newest two: a wait may still read the one that was just cleared.
    this.transcripts.delete(file);
    this.transcripts.set(file, transcript);
    if (this.transcripts.size > 2)
      this.transcripts.delete(this.transcripts.keys().next().value!);
    return transcript.read(use);
  }

  /** The entry with Claude's newest question, if nobody answered it yet. */
  private async unansweredQuestion() {
    return (
      (await this.transcript(({ index, entries }) =>
        entries(index.question),
      )) ?? []
    );
  }

  /**
   * The conversation's newest entries: its last 256 KiB, because status reads
   * them on every `adm list` and a long transcript is many megabytes.
   */
  async transcriptTail(transcript?: string) {
    const file = transcript ?? (await this.transcriptFile());
    if (!file) return [];
    const handle = await open(file);
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - 256 * 1024);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      // A cut first line does not parse and is left out.
      return parseTranscript(buffer.toString("utf8", 0, bytesRead));
    } finally {
      await handle.close();
    }
  }

  /**
   * When Claude last worked (ADM-263): its newest answer. A cleared chat has
   * none, so then the newest of the chats before it. All are on the volume, so
   * a Pod restart changes nothing.
   */
  async lastWorkedAt(): Promise<number | undefined> {
    const answeredAt = async (file: string) => {
      const answer = (await this.transcriptTail(file)).findLast(
        (entry) => mainThreadMessage(entry) && entry.type === "assistant",
      );
      const at = Date.parse(answer?.timestamp ?? "");
      return Number.isNaN(at) ? undefined : at;
    };
    const current = await this.transcriptFile();
    const at = current && (await answeredAt(current));
    if (at) return at;
    const directory = this.transcriptDirectory();
    const names = await readdir(directory).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const earlier = await Promise.all(
      names
        .map((name) => join(directory, name))
        .filter((file) => file.endsWith(".jsonl") && file !== current)
        .map(async (file) => ({ file, at: (await stat(file)).mtimeMs })),
    );
    for (const { file } of earlier.sort((a, b) => b.at - a.at)) {
      const before = await answeredAt(file);
      if (before) return before;
    }
    return undefined;
  }

  /** How many history events the current conversation has. */
  async historyLength() {
    return (
      (await this.transcript(async ({ index }) => index.events.length)) ?? 0
    );
  }

  /**
   * How the turn after history event `before` ended, or undefined while it
   * has not (TASK-244). Claude often flips its session record to idle some
   * 85 ms before it writes the turn's last tool results and reply, so idle is
   * the end only once the newest message ends a turn: until then the newest
   * reply is what Claude said before a tool (ADM-258). A background command
   * that runs on is no part of the turn (ADM-298). `sessionId`: the turn's
   * own conversation, whichever one Claude is on by now (ADM-225).
   */
  private async turnOutcome(
    before: number,
    sessionId?: string,
  ): Promise<TurnOutcome | undefined> {
    const status = await this.status();
    if (status.status === "waiting")
      return {
        status: "waiting",
        ...(status.pendingQuestions
          ? { pendingQuestions: status.pendingQuestions }
          : {}),
      };
    if (status.status === "error")
      return { status: "failed", seq: before, error: status.error ?? "" };
    if (status.status !== "idle" && !status.backgroundShell) return undefined;
    const turn = await this.transcript(async ({ index, event, entries }) => {
      const last = index.events.at(-1);
      if (index.events.length <= before || !last || last.kind === "user")
        return undefined;
      return {
        seq: index.events.length,
        last: await event(last),
        ended: await entries(index.last)
          .then(claudeTurnEnded)
          .catch((error: Error) => error.message),
      };
    }, sessionId);
    if (!turn) return undefined;
    const { seq, last, ended } = turn;
    const loginFailure = await claudeLoginFailure(this);
    if (loginFailure) {
      // About to be resumed: the turn goes on.
      if (claudeLoginResumes(this, loginFailure)) return undefined;
      return {
        status: "failed",
        seq,
        error: claudeLoginFailureText(this, loginFailure),
      };
    }
    if (last.kind !== "assistant")
      return { status: "failed", seq, error: "The turn was interrupted" };
    if (typeof ended === "string")
      return {
        status: "failed",
        seq,
        error: `Cannot tell whether Claude finished: ${ended}`,
      };
    return ended ? { status: "completed", seq, reply: last.text } : undefined;
  }

  /**
   * Waits for the turn after history event `before` to end (`adm prompt
   * --wait`): re-checks whenever Claude rewrites its session record, never
   * on a timer. `waitMs` only bounds the wait; the turn keeps running.
   * `clearedSession`: the conversation `input` started for this turn, so the
   * reply can only be that conversation's (ADM-225).
   */
  async waitForTurn(
    before: number,
    waitMs: number,
    clearedSession?: string,
  ): Promise<TurnOutcome> {
    const pane = await this.pane();
    if (!pane)
      return {
        status: "failed",
        seq: before,
        error: `Claude Code is not running: its tmux session claude ended. See why with adm ${this.config.name}`,
      };
    const sessions = join(this.configDir, "sessions");
    await mkdir(sessions, { recursive: true });
    // The transcript too (TASK-270): Claude can mark its session record idle
    // just before it writes the final reply, and then writes no record again,
    // so a wait on records alone saw "idle, no reply" and held to waitMs.
    const transcripts = this.transcriptDirectory();
    await mkdir(transcripts, { recursive: true });
    const stillRunning = new Error("still running");
    try {
      return await whenDirectoryShows(
        [sessions, transcripts],
        () => this.turnOutcome(before, clearedSession),
        async () => stillRunning,
        waitMs,
        this.loginResumeEvents,
      );
    } catch (error) {
      if (error === stillRunning) return { status: "running" };
      throw error;
    }
  }

  /**
   * The bot's view of the conversation (TASK-142): prompts (typed by anyone,
   * including Nick attached with adm NAME or the app) and the final reply
   * of each turn, never tool calls or results, so the bot's context stays
   * small. `seq` is the position in that list.
   */
  async history(page: { after: number; limit: number } | { last: number }) {
    // A page with too much text comes back shorter: whether there is more is
    // told from the events it has.
    const { events, total } = (await this.transcript(
      async ({ index, page: read }) => {
        const total = index.events.length;
        const from =
          "last" in page
            ? Math.max(0, total - page.last)
            : Math.min(page.after, total);
        const to =
          "last" in page ? total : Math.min(page.after + page.limit, total);
        const keep = "last" in page ? "newest" : "oldest";
        return { events: await read(from, to, keep), total };
      },
    )) ?? { events: [], total: 0 };
    if ("last" in page)
      return {
        harness: "claude",
        events,
        nextAfter: events.at(-1)?.seq ?? 0,
        hasMore: false,
        hasEarlier: events.length < total,
      };
    const nextAfter = events.at(-1)?.seq ?? page.after;
    return { harness: "claude", events, nextAfter, hasMore: nextAfter < total };
  }

  /**
   * What the owner's website sees (ADM-379): what Claude does now, and its
   * last turn, or the one that read the message `requestId`.
   */
  async ownerTurn(requestId?: string): Promise<OwnerTurnAnswer> {
    let turn = await this.readOwnerTurn(requestId);
    let known = turn !== undefined;
    if (!turn && requestId) {
      const id = `${OWNER_REQUEST_PREFIX}${requestId}`;
      const noted = (await this.notedInputs()).find(
        (input) => input.requestId === id,
      );
      const current = await this.transcriptFile();
      const files = noted?.file
        ? [noted.file]
        : noted
          ? await this.everyTranscript()
          : [];
      for (const file of files.filter((file) => file !== current))
        turn ??= await this.readOwnerTurn(requestId, basename(file, ".jsonl"));
      // In Claude's queue, or about to be typed.
      known =
        turn !== undefined ||
        this.kept?.has(id) === true ||
        (noted !== undefined && (!noted.file || noted.file === current));
    }
    // After the transcript: a turn that ended meanwhile is only told later.
    const now = await this.status();
    const status =
      now.error || now.status === "unavailable"
        ? "error"
        : now.status === "running"
          ? now.backgroundShell
            ? "idle"
            : "working"
          : now.status === "idle" && this.kept?.count
            ? "starting"
            : now.status;
    if (!turn) return { status, turn: null, known };
    const { goesOn, quietSince, ...told } = turn;
    if (goesOn && status !== "error") {
      const failure =
        told.state === "failed" && (await claudeLoginFailure(this));
      const over =
        told.state === "working"
          ? // Claude may be idle a moment before it writes its last words.
            status === "idle" &&
            !this.restart?.undecided &&
            Date.now() - quietSince > CLAUDE_LAST_WORDS_MS
          : !failure || !claudeLoginResumes(this, failure);
      told.state = over
        ? told.state === "working"
          ? "failed"
          : told.state
        : "working";
    } else if (told.state === "working") told.state = "failed";
    if (told.state === "working") told.text = null;
    return { status, turn: told, known };
  }

  /** `goesOn`: it is the current chat's last one, so more may come. */
  private async readOwnerTurn(requestId?: string, sessionId?: string) {
    return this.transcript(async ({ index, event, entries }) => {
      const place = index.turn((event) =>
        requestId ? !!event.ownerRequestIds?.includes(requestId) : true,
      );
      if (!place) return undefined;
      const { from, to, last } = place;
      const events = index.events.slice(from, to);
      const final = events.at(-1);
      const answer = events.findLast(({ kind }) => kind === "assistant");
      const state: OwnerTurn["state"] =
        last && !index.turnEnded
          ? "working"
          : final?.kind === "interrupted" || answer?.apiError
            ? "failed"
            : "finished";
      const answered = answer && state === "finished" && (await event(answer));
      const [newest] = await entries(index.last);
      return {
        // Of the chat, by where its first line is written: both stay.
        id: `${await this.sessionOf(sessionId)}:${from + 1}`,
        requestIds: events.flatMap((event) => event.ownerRequestIds ?? []),
        state,
        text: answered && answered.kind === "assistant" ? answered.text : null,
        goesOn: last && !sessionId,
        quietSince: Date.parse(newest?.timestamp ?? "") || 0,
      };
    }, sessionId);
  }

  private async sessionOf(sessionId?: string) {
    return sessionId ?? basename((await this.transcriptFile())!, ".jsonl");
  }

  /** Claude keeps a conversation per physical cwd (/repos is a symlink). */
  transcriptDirectory() {
    const cwd = realpathSync(this.config.cwd ?? this.config.localRoot!);
    return join(this.configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  }

  private transcriptOf(sessionId: string) {
    return join(this.transcriptDirectory(), `${sessionId}.jsonl`);
  }

  /**
   * The current conversation: the one the running Claude names in its session
   * record. Not simply the newest file: Claude still writes to the old
   * conversation after /clear (ADM-225). The newest is right when no Claude
   * runs, and when the named one has no file: `claude --continue` first names
   * a conversation it never writes, then the one it resumes.
   */
  async transcriptFile() {
    const directory = this.transcriptDirectory();
    const pane = await this.pane();
    const current = pane && (await this.record(pane))?.sessionId;
    if (current) {
      const file = this.transcriptOf(current);
      const written = await access(file).then(
        () => true,
        () => false,
      );
      if (written) return file;
      // Just cleared: empty until Claude writes to it, not the old one.
      if (current === this.clearedTo) return undefined;
    }
    let names: string[];
    try {
      names = (await readdir(directory)).filter((name) =>
        name.endsWith(".jsonl"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const files = await Promise.all(
      names.map(async (name) => ({
        file: join(directory, name),
        modified: (await stat(join(directory, name))).mtimeMs,
      })),
    );
    return files.sort((a, b) => b.modified - a.modified)[0]?.file;
  }

  /** The conversation the last /clear from here started. */
  private clearedTo?: string;
  private deliveredInputs = new Map<string, InputResult>();
  private transcripts = new Map<string, ClaudeTranscript>();
}

type InputResult = { status: string; queued: boolean; clearedSession?: string };

/** A prompt about to be typed, and where the transcript will have it. */
type NotedInput = {
  requestId: string;
  /** Its digest. */
  text: string;
  file?: string;
  offset: number;
  result: InputResult;
};

/**
 * Text as Claude takes it from its terminal, so its transcript confirms it
 * word for word: line ends are new lines, a tab is four spaces (Claude makes
 * it so itself), and any other control character shows as U+FFFD instead of
 * acting as a key.
 */
const textForClaudesTerminal = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replaceAll("\t", "    ")
    .replace(/[^\P{Cc}\n]/gu, "\ufffd");

const textDigest = (text: string) =>
  createHash("sha256").update(text.trim()).digest("hex");

/** The prompt this entry shows Claude took, as a turn or into its queue. */
function takenText(entry: TranscriptEntry) {
  if (entry.type === "queue-operation" && entry.operation === "enqueue")
    return withoutPastedContentTags(entry.content ?? "").trim();
  return entry.type === "user" && !entry.isMeta
    ? userText(entry)?.trim()
    : undefined;
}

/** Whether Claude took such a prompt since byte `offset` of its transcript. */
async function tookPrompt(
  file: string,
  offset: number,
  isPrompt: (text: string) => boolean,
) {
  try {
    for await (const entry of transcriptEntries(file, offset)) {
      const text = entry === "too long" ? undefined : takenText(entry);
      if (text !== undefined && isPrompt(text)) return true;
    }
  } catch (error) {
    // The cleared conversation's transcript is not written yet.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return false;
}

/** How long Claude may take to show a prompt or an Escape in its files. */
const CLAUDE_INPUT_DEADLINE_MS = 15_000;
/** Claude is idle for good when its transcript is this old: it writes the last
 * words of a turn some 85 ms later (ADM-258). */
const CLAUDE_LAST_WORDS_MS = 10_000;
/** How long Claude's screen may lag behind its session record. */
const CLAUDE_SCREEN_SETTLE_MS = 2_000;
/** Claude's 250 ms answer grace on a new question, plus timer slack. */
const CLAUDE_QUESTION_ANSWER_GRACE_MS = 300;

export const callsClearChat = (entry: TranscriptEntry) =>
  entry.type === "assistant" &&
  Array.isArray(entry.message?.content) &&
  entry.message.content.some(
    (block) =>
      block.type === "tool_use" && block.name === "mcp__bot__clearChat",
  );

function parseTranscript(text: string) {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as TranscriptEntry];
      } catch {
        return []; // the line Claude is writing now
      }
    });
}

export type TranscriptEntry = {
  type?: string;
  timestamp?: string;
  /** api-request: which loop sent it; repl_main_thread is the conversation. */
  querySource?: string;
  /** api-request: the request's cache breakpoints; ttl "1h", or none for 5 min. */
  cacheControl?: {
    path?: unknown[];
    value?: { type?: string; ttl?: string };
  }[];
  operation?: string;
  content?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  /** assistant: the API's ID of the request it answers. */
  requestId?: string;
  uuid?: string;
  /** The summary a compaction left in place of the conversation so far. */
  isCompactSummary?: boolean;
  /** Bash: the command it started in the background. */
  toolUseResult?: { backgroundTaskId?: string };
  /** An answer Claude wrote itself for a failed request, and its kind. */
  isApiErrorMessage?: boolean;
  error?: string;
  attachment?: { type?: string; prompt?: string };
  message?: {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    content?:
      | string
      | {
          type: string;
          text?: string;
          /** tool_use */
          id?: string;
          name?: string;
          input?: unknown;
          /** tool_result */
          tool_use_id?: string;
        }[];
    usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      output_tokens?: number;
    };
  };
};

function formatDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60
    ? `${minutes} min`
    : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * Claude Code 2.1.334 records a pasted multi-line prompt wrapped as
 * `<pasted_content id="N">\n...\n</pasted_content id="N">` (2.1.316 kept
 * the bare text). The prompt is what was typed, without the wrapper.
 */
export function withoutPastedContentTags(text: string) {
  const wrapped =
    /^\s*<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">\s*$/.exec(
      text,
    );
  return wrapped ? wrapped[2]! : text;
}

export function userText(entry: TranscriptEntry) {
  const text = userTranscriptText(entry);
  return text === undefined
    ? undefined
    : slashCommand(withoutPastedContentTags(text));
}

/**
 * A slash command (/clear, typed by a bot's clear or a person) is recorded as
 * `<command-name>/clear</command-name>` markup; history shows what was typed.
 */
function slashCommand(text: string) {
  const command =
    /^<command-name>(\/[^<]+)<\/command-name>\s*<command-message>[^<]*<\/command-message>\s*<command-args>([^<]*)<\/command-args>\s*$/.exec(
      text,
    );
  return command ? `${command[1]}${command[2] ? ` ${command[2]}` : ""}` : text;
}

export function userTranscriptText(entry: TranscriptEntry) {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  // An Escape during a tool call or question comes back as its result.
  const interrupted = content.find(
    (block) =>
      block.type === "text" &&
      block.text?.startsWith("[Request interrupted by user"),
  );
  if (interrupted) return interrupted.text;
  if (content.some((block) => block.type === "tool_result")) return undefined;
  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

/**
 * The question Claude waits on (TASK-161): the newest main-thread
 * AskUserQuestion tool_use, if no tool_result answers it yet. Undefined when
 * the newest one is answered, or Claude asks for something else (a
 * permission). `error` when its input is not the shape this release knows.
 */
export function claudePendingQuestions(
  entries: TranscriptEntry[],
): { questions: ClaudePendingQuestion[] } | { error: string } | undefined {
  const answered = new Set<string>();
  for (const entry of entries)
    if (entry.type === "user" && Array.isArray(entry.message?.content))
      for (const block of entry.message.content)
        if (block.type === "tool_result" && block.tool_use_id)
          answered.add(block.tool_use_id);
  const asked = entries
    .filter(
      (entry) =>
        entry.type === "assistant" &&
        !entry.isSidechain &&
        Array.isArray(entry.message?.content),
    )
    .flatMap((entry) => entry.message!.content as { type: string }[])
    .findLast(
      (block): block is { type: string; id?: string; input?: unknown } =>
        block.type === "tool_use" &&
        (block as { name?: string }).name === "AskUserQuestion",
    );
  if (!asked || (asked.id && answered.has(asked.id))) return undefined;
  const questions = (asked.input as { questions?: unknown } | undefined)
    ?.questions;
  if (
    !Array.isArray(questions) ||
    !questions.every(
      (question) =>
        typeof question?.question === "string" &&
        Array.isArray(question.options) &&
        question.options.every(
          (option: { label?: unknown }) => typeof option?.label === "string",
        ),
    )
  )
    return {
      error: `Claude's AskUserQuestion input is not the shape this ADM release knows (questions with question and options): Claude changed its transcript. Read it by opening the agent with adm NAME`,
    };
  return {
    questions: questions.map(
      (question: ClaudePendingQuestion): ClaudePendingQuestion => ({
        ...(typeof question.header === "string"
          ? { header: question.header }
          : {}),
        question: question.question,
        ...(typeof question.multiSelect === "boolean"
          ? { multiSelect: question.multiSelect }
          : {}),
        options: question.options.map((option) => ({
          label: option.label,
          ...(typeof option.description === "string"
            ? { description: option.description }
            : {}),
        })),
      }),
    ),
  };
}

/**
 * Resolves once `check` finds what it looks for, re-checking whenever
 * `directory` (or any of several) changes. The deadline is unavoidable:
 * Claude may never write what is waited for (it ignored the keys), and only a
 * deadline can say so; every success is an event. Without `failure` nobody
 * waits for the answer, so there is no deadline and the process may exit.
 * A "change" from `events` is one more reason to check.
 */
export function whenDirectoryShows<T>(
  directory: string | string[],
  check: () => Promise<T | undefined>,
  failure?: () => Promise<Error>,
  deadlineMs?: number,
  events?: EventEmitter,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let done = false;
    // Watch before the first check, so no change falls between them.
    const watchers = (Array.isArray(directory) ? directory : [directory]).map(
      (path) => watch(path),
    );
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      for (const watcher of watchers) watcher.close();
      events?.off("change", recheck);
      settle();
    };
    const deadline = failure
      ? setTimeout(() => {
          failure().then(
            (error) => finish(() => reject(error)),
            (error) => finish(() => reject(error)),
          );
        }, deadlineMs)
      : undefined;
    if (!failure) for (const watcher of watchers) watcher.unref();
    let checking = Promise.resolve();
    // At most one check running and one waiting: a burst of writes (a
    // transcript during a turn) needs only one more look after the current.
    let queued = false;
    const recheck = () => {
      if (queued) return;
      queued = true;
      checking = checking
        .then(async () => {
          queued = false;
          if (done) return;
          const value = await check();
          if (value !== undefined) finish(() => resolve(value));
        })
        .catch((error) => finish(() => reject(error)));
    };
    for (const watcher of watchers) {
      watcher.on("change", recheck);
      watcher.on("error", (error) => finish(() => reject(error)));
    }
    events?.on("change", recheck);
    recheck();
  });
}

/** One POSIX shell word, for the command tmux pipe-pane runs. */
function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
