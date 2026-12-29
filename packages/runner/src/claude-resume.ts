// Carrying on a turn that Claude's restart cut off (ADM-180).
//
// A Claude that dies with its Pod comes back with `claude --continue`, idle,
// and sends the model nothing: not the prompt it had saved, not the result of
// the command it was running, and not the prompts that were queued behind the
// turn. So the runner looks at each transcript before the new Claude writes to
// it, and once that Claude is up sends it one message to carry on.
//
// The transcript says whether a turn was cut off (its last message is a prompt,
// a tool call or a tool's result). Two things it can't say are kept in
// `$state/turn-ended`: an Escape before Claude's first words leaves no trace,
// and a background command that an `adm stop` ended was meant to end.
//
// One message per restart. A restart while the agent carries on cuts that turn
// off too and gets its own, at most CLAUDE_RESUME_LIMIT for one prompt: an
// agent whose work kills its Pod must not do so for ever.
import { watch } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClaudeCodeSession,
  type ClaudeConversationChoice,
  type TranscriptEntry,
  userText,
  userTranscriptText,
  whenDirectoryShows,
  withoutPastedContentTags,
} from "./claude-agent.ts";
import { transcriptEntries } from "./claude-transcript.ts";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import { CLAUDE_LOGIN_RESUME_PROMPT } from "./claude-login.ts";
import { coalesced } from "./coalesce.ts";

/** How often one prompt's work is carried on by itself. */
export const CLAUDE_RESUME_LIMIT = 3;

export const CLAUDE_RESUME_PREFIX = "[ADM] Your workspace restarted";
export const CLAUDE_RESUME_PROMPT = `${CLAUDE_RESUME_PREFIX} and cut your last turn off, not because of anything you did. Carry on from where you stopped. Everything above already happened: do not repeat finished work. A command that was running may have half finished: check what it did before you run it again.`;
const QUESTION_NOTE =
  "You were waiting for an answer to your question, and the question was lost: ask it again if you still need the answer.";
const BACKGROUND_PROMPT = `${CLAUDE_RESUME_PREFIX}, which stopped the background commands you had running. If you were waiting for one, start it again or check its result another way, and carry on. If you need none of them, there is nothing to do.`;
const NEW_CONVERSATION_PROMPT = `${CLAUDE_RESUME_PREFIX} and cut your work on the message below off. This is a new conversation, because reloading the old one would use a lot of the Claude plan. The work may be partly done: check what is there before you do any of it again.`;
const QUEUED_NOTE =
  "These messages arrived while you worked, and you have not seen them yet:";

export type ClaudeCutOff = {
  /** The last message of the conversation: names this cut-off. */
  entry: string;
  /** What cut-off it is, for the log. */
  during: "prompt" | "tool" | "question" | "background";
  /** Prompts Claude had taken into its queue and never shown the model. */
  queued: string[];
  /** The prompt the work is for. */
  prompt: string;
  /** How often this prompt's work was carried on already. */
  resumed: number;
};

/** What a person ran in Claude itself (/effort, !ls): no turn answers it. */
const isLocalCommand = (entry: TranscriptEntry) =>
  /^\s*<(command-name|local-command-|bash-)/.test(
    userTranscriptText(entry) ?? "",
  );
const isNotification = (text: string) =>
  text.trimStart().startsWith("<task-notification>");

/** Whether an entry is a message of the conversation itself. */
export function inConversation(entry: TranscriptEntry) {
  if (entry.isSidechain || entry.isMeta) return false;
  if (entry.type === "assistant") return true;
  return entry.type === "user" && !isLocalCommand(entry);
}

const usesTool = (entry: TranscriptEntry, name?: string) =>
  Array.isArray(entry.message?.content) &&
  entry.message.content.some(
    (block) =>
      block.type === "tool_use" && (name === undefined || block.name === name),
  );

/** Why the API ends an answer with nothing left for Claude to do. */
const LAST_WORDS = [
  "end_turn",
  "stop_sequence",
  "max_tokens",
  "refusal",
  "model_context_window_exceeded",
];

/**
 * Whether Claude had nothing left to do after this message. The transcript is
 * undocumented: a message this release can't read is an error, never a guess.
 */
function endsTurn(entry: TranscriptEntry) {
  const content = entry.message?.content;
  const reason = entry.message?.stop_reason;
  if (typeof content !== "string" && !Array.isArray(content))
    throw unreadable(`a ${entry.type} message with no content`);
  if (entry.type === "user")
    return (userText(entry) ?? "").startsWith("[Request interrupted by user");
  if (entry.isApiErrorMessage) return true;
  if (usesTool(entry)) return false;
  // Claude writes a half answer, with no stop reason, when it is interrupted.
  // With these two, the tool call or the rest of the answer was still to come.
  if (reason === null || reason === "tool_use" || reason === "pause_turn")
    return false;
  if (!LAST_WORDS.includes(reason ?? ""))
    throw unreadable(`an answer with stop reason ${JSON.stringify(reason)}`);
  return true;
}

/** Whether the conversation's newest message ends a turn. */
export function claudeTurnEnded(entries: TranscriptEntry[]) {
  const last = entries.findLast(inConversation);
  return last !== undefined && endsTurn(last);
}

const unreadable = (what: string) =>
  new Error(
    `its transcript has ${what}, which this ADM release does not know: Claude changed its transcript`,
  );

type TurnEnded = { entry?: string; stopped?: boolean };

/**
 * Background commands Claude started and never heard the end of, taken entry
 * by entry like `CutOffFinder`: it holds only what is still open.
 */
class BackgroundCommands {
  /** Commands whose call has no result yet. */
  private readonly calls = new Map<string, string>();
  private readonly running = new Map<string, string | undefined>();

  add(entry: TranscriptEntry) {
    if (entry.isSidechain) return;
    const content = entry.message?.content;
    const blocks = Array.isArray(content) ? content : [];
    for (const { type, id, input } of blocks) {
      const command = (input as { command?: unknown } | undefined)?.command;
      if (type === "tool_use" && id && typeof command === "string")
        this.calls.set(id, command);
    }
    const results = blocks.filter(({ type }) => type === "tool_result");
    const id = entry.toolUseResult?.backgroundTaskId;
    if (id) this.running.set(id, this.calls.get(results[0]?.tool_use_id ?? ""));
    for (const { tool_use_id } of results) this.calls.delete(tool_use_id ?? "");
    const note = userText(entry) ?? entry.attachment?.prompt ?? "";
    if (typeof note === "string" && isNotification(note))
      for (const [, ended] of note.matchAll(/<task-id>([^<]+)<\/task-id>/g))
        this.running.delete(ended!);
  }

  /** In order. undefined: the call that started it was not among the entries. */
  open() {
    return [...this.running.values()];
  }
}

/** The background commands still open after `entries`. */
export function openBackgroundCommands(entries: TranscriptEntry[]) {
  const commands = new BackgroundCommands();
  for (const entry of entries) commands.add(entry);
  return commands.open();
}

/**
 * What `claudeCutOff` needs of a conversation, taken entry by entry, because
 * a transcript is too long to hold (ADM-309).
 */
class CutOffFinder {
  /** The newest message. */
  private last?: TranscriptEntry | "too long";
  /** Prompts of the unfinished turn that Claude queued and never took. */
  private queued: string[] = [];
  /** An answer since the last turn's end that this release can't read. */
  private unreadable?: unknown;
  private readonly background = new BackgroundCommands();
  /** The last prompt that was not ours, and our messages since. */
  private prompt?: string;
  private resumed = 0;

  add(entry: TranscriptEntry | "too long") {
    if (entry === "too long") {
      this.last = entry;
      return;
    }
    this.addToQueue(entry);
    if (entry.isSidechain) return;
    this.background.add(entry);
    if (!inConversation(entry)) return;
    this.last = entry;
    const text = entry.type === "user" ? userText(entry) : undefined;
    if (
      text === undefined ||
      isNotification(text) ||
      entry.isCompactSummary ||
      text === CLAUDE_LOGIN_RESUME_PROMPT
    )
      return;
    if (text.startsWith(CLAUDE_RESUME_PREFIX)) {
      this.resumed++;
      this.prompt ??= text;
    } else {
      this.resumed = 0;
      this.prompt = text;
    }
  }

  private addToQueue(entry: TranscriptEntry) {
    if (entry.type === "queue-operation") {
      const text = withoutPastedContentTags(entry.content ?? "").trim();
      if (entry.operation === "enqueue" && text && !isNotification(text))
        this.queued.push(text);
      // Taken into the turn, or taken back by a person.
      else if (entry.operation === "remove") this.taken(text);
      else if (entry.operation === "popAll") this.queued = [];
    } else if (entry.isSidechain) return;
    else if (entry.type === "assistant")
      try {
        if (endsTurn(entry)) this.startTurn();
      } catch (error) {
        this.unreadable = error;
      }
    else if (entry.type === "user") {
      // An earlier message of ours has the prompts queued before it.
      if ((userText(entry) ?? "").startsWith(CLAUDE_RESUME_PREFIX))
        this.startTurn();
      else if (!entry.isMeta) this.taken(userText(entry));
    }
  }

  private startTurn() {
    this.queued = [];
    this.unreadable = undefined;
  }

  private taken(text: string | undefined) {
    const index = this.queued.indexOf(text?.trim() ?? "");
    if (index >= 0) this.queued.splice(index, 1);
  }

  cutOff(ended: TurnEnded): ClaudeCutOff | undefined {
    const { last } = this;
    if (!last) return undefined;
    if (last === "too long") throw unreadable("a line that is too long");
    if (!last.uuid) throw unreadable("a message with no uuid");
    const marked = ended.entry === last.uuid;
    if (marked && ended.stopped) return undefined;
    let during: ClaudeCutOff["during"];
    if (marked || endsTurn(last)) {
      if (!this.background.open().length) return undefined;
      during = "background";
    } else {
      during = usesTool(last, "AskUserQuestion")
        ? "question"
        : last.type === "assistant" || userText(last) === undefined
          ? "tool"
          : "prompt";
    }
    if (this.unreadable) throw this.unreadable;
    return {
      entry: last.uuid,
      during,
      queued: [...this.queued],
      prompt: this.prompt ?? "",
      resumed: this.resumed,
    };
  }
}

/** The turn a restart cut off in a conversation as the old Claude left it. */
export function claudeCutOff(
  entries: TranscriptEntry[],
  ended: TurnEnded = {},
): ClaudeCutOff | undefined {
  const finder = new CutOffFinder();
  for (const entry of entries) finder.add(entry);
  return finder.cutOff(ended);
}

/** The message that carries the turn on, in its conversation or a new one. */
export function claudeResumeMessage(
  { during, queued, prompt }: ClaudeCutOff,
  conversation: ClaudeConversationChoice,
) {
  return [
    ...(conversation === "clear"
      ? [NEW_CONVERSATION_PROMPT, prompt]
      : [
          during === "background" ? BACKGROUND_PROMPT : CLAUDE_RESUME_PROMPT,
          ...(during === "question" ? [QUESTION_NOTE] : []),
        ]),
    ...(queued.length ? [QUEUED_NOTE, ...queued] : []),
  ].join("\n\n");
}

/**
 * One runner's look at the turn its Claude's restart cut off. Made before
 * Claude boots, so everything in the transcripts is the old Claude's.
 */
export class ClaudeRestart {
  private readonly session: ClaudeCodeSession;
  /** Transcript to its size when this runner started. */
  private readonly before: Map<string, number>;
  /** What the old Claude left in `file`, which stays as it is. */
  private left?: { file: string; finder: CutOffFinder };
  private checked: boolean;
  private busy = false;
  private marking: Promise<void> = Promise.resolve();
  /** A cut-off turn that stays that way, until someone prompts or aborts. */
  private notResumed?: { entry?: string; text: string };

  private constructor(
    session: ClaudeCodeSession,
    before: Map<string, number>,
    checked: boolean,
  ) {
    this.session = session;
    this.before = before;
    this.checked = checked;
  }

  static async open(session: ClaudeCodeSession) {
    // A runner that finds its Claude running restarted alone.
    const running = (await session.pane()) !== undefined;
    const before = new Map<string, number>();
    if (!running)
      try {
        const directory = session.transcriptDirectory();
        for (const name of await readdir(directory))
          if (name.endsWith(".jsonl")) {
            const file = join(directory, name);
            before.set(file, (await stat(file)).size);
          }
      } catch (error) {
        // Claude has not run here yet.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    return new ClaudeRestart(session, before, running || !before.size);
  }

  /** Whether a cut-off turn is still looked for, and may yet go on. */
  get undecided() {
    return !this.checked;
  }

  /** The cut-off turn that still waits for its message. */
  private async pending(): Promise<ClaudeCutOff | undefined> {
    if (this.checked) return undefined;
    const file = await this.session.transcriptFile();
    const size = file && this.before.get(file);
    if (!file || !size) return undefined;
    // Someone was faster. Claude's own note of a lost command is nobody.
    for await (const entry of transcriptEntries(file, size))
      if (
        entry !== "too long" &&
        inConversation(entry) &&
        !isNotification(userText(entry) ?? "")
      )
        return undefined;
    if (this.left?.file !== file) {
      const finder = new CutOffFinder();
      for await (const entry of transcriptEntries(file, 0, size))
        finder.add(entry);
      this.left = { file, finder };
    }
    return this.left.finder.cutOff(await this.ended());
  }

  /**
   * Carries the cut-off turn on, once: before the first prompt this runner
   * delivers, or as soon as Claude is up. The caller holds the runner's turn
   * admission. True when it sent the message.
   */
  async resume(): Promise<boolean> {
    if (this.checked || !(await this.session.takesPrompts())) return false;
    let cutOff: ClaudeCutOff | undefined;
    try {
      cutOff = await this.pending();
    } catch (error) {
      this.checked = true;
      this.leave((await this.lastEntry())?.uuid, String(error));
      return false;
    }
    this.checked = true;
    if (!cutOff) return false;
    const { entry, during, resumed } = cutOff;
    const queued = cutOff.queued.length;
    if (resumed >= CLAUDE_RESUME_LIMIT) {
      this.leave(
        entry,
        `it was cut off ${resumed + 1} times on the same prompt, so it is not carried on again. Its own work may be what stops the workspace, for example by running out of memory`,
      );
      return false;
    }
    try {
      const cache = await this.session.promptCache();
      // A coding agent's conversation is its work: reloading it cold costs
      // once per outage. A bot never reloads cold history (ADM-192).
      const conversation =
        this.session.config.role === "bot"
          ? await this.session.wakeupConversation()
          : "continue";
      await this.session.input(
        claudeResumeMessage(cutOff, conversation),
        undefined,
        "reject",
        conversation,
      );
      this.log("info", "claude_turn_resumed_after_restart", {
        entry,
        during,
        queued,
        resumed: resumed + 1,
        conversation,
        cache: cache.state,
        ...("contextTokens" in cache
          ? { contextTokens: cache.contextTokens }
          : {}),
      });
      return true;
    } catch (error) {
      this.leave(entry, error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  /** The runner may take no turn, for example because its lease is lost. */
  async notAdmitted(error: unknown) {
    const cutOff = await this.pending().catch(() => undefined);
    if (cutOff) this.leave(cutOff.entry, String(error));
  }

  private leave(entry: string | undefined, reason: string) {
    this.notResumed = {
      entry,
      text: `${this.session.config.name}'s last turn was cut off when its workspace restarted, and was not carried on: ${reason}. Prompt it to go on`,
    };
    this.log("error", "claude_turn_not_resumed_after_restart", {
      entry,
      reason,
    });
  }

  /** What `adm status` says about a cut-off turn nobody carried on. */
  async problem(): Promise<string | undefined> {
    const left = this.notResumed;
    if (!left) return undefined;
    if ((await this.lastEntry())?.uuid === left.entry) return left.text;
    // Something newer: forget it, unless another read just did.
    if (this.notResumed === left) this.notResumed = undefined;
    return undefined;
  }

  /** What a stop waits for: the turn is about to go on. */
  async unfinishedWork() {
    if (this.notResumed) return []; // nobody carries it on by itself
    // One that can't be read is not carried on; `resume` says so.
    const cutOff = await this.pending().catch(() => undefined);
    return cutOff && cutOff.resumed < CLAUDE_RESUME_LIMIT
      ? ["the turn its restart cut off, about to carry on"]
      : [];
  }

  /** The cut-off turn is dropped: an abort, or a new conversation. */
  async drop() {
    this.checked = true;
    this.notResumed = undefined;
    await this.end();
  }

  /**
   * This turn is over, whatever the transcript looks like. One write at a
   * time: a stop and the watch on Claude's status see the same end, and a stop
   * must not be forgotten.
   */
  end(stopped = false, last?: TranscriptEntry) {
    const written = this.marking.then(async () => {
      const entry = (last ?? (await this.lastEntry()))?.uuid;
      if (!entry) return;
      const before = await this.ended();
      if (before.entry === entry && (before.stopped || !stopped)) return;
      await writeStateFile(this.endedFile(), { entry, stopped });
    });
    this.marking = written.catch(() => {});
    return written;
  }

  /** Marks each turn Claude ends: an early Escape leaves no other trace. */
  async follow() {
    // Until the last Claude's turn was looked at, an idle Claude says nothing
    // about it: marking it here would hide that it was cut off.
    if (!this.checked) return;
    const pane = await this.session.pane();
    const record = pane && (await this.session.record(pane));
    if (record?.status === "busy" || record?.status === "waiting") {
      if (!this.busy) await rm(this.endedFile(), { force: true });
      this.busy = true;
    } else if (record?.status && this.busy) {
      this.busy = false;
      const last = await this.lastEntry();
      // Claude saves a prompt some 25 ms before its status says busy: one
      // newer than this idle starts the next turn (ADM-266).
      const idleSince = record.statusUpdatedAt ?? Infinity;
      if (last && !(Date.parse(last.timestamp ?? "") > idleSince))
        await this.end(false, last);
    }
  }

  private async lastEntry() {
    return (await this.session.transcriptTail()).findLast(
      (entry) =>
        inConversation(entry) && !isNotification(userText(entry) ?? ""),
    );
  }

  private endedFile() {
    return join(this.session.state, "turn-ended");
  }

  private async ended(): Promise<TurnEnded> {
    return (await readStateFile<TurnEnded>(this.endedFile())) ?? {};
  }

  log(level: "info" | "error", event: string, fields: Record<string, unknown>) {
    process.stderr.write(
      `${JSON.stringify({ level, event, workspace: this.session.config.id, ...fields })}\n`,
    );
  }
}

/**
 * Carries on the turn a restart cut off once the new Claude is up. `admit`
 * takes the runner's turn admission, shared with prompts and aborts.
 */
export async function watchClaudeRestart(
  session: ClaudeCodeSession,
  admit: (resume: () => Promise<void>) => Promise<void>,
) {
  const restart = await ClaudeRestart.open(session);
  session.restart = restart;
  const failed = (error: unknown) =>
    restart.log("error", "claude_restart_watch_failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  const sessions = join(session.configDir, "sessions");
  await mkdir(sessions, { recursive: true });
  const watcher = watch(
    sessions,
    coalesced(() => restart.follow(), failed),
  );
  watcher.unref();
  watcher.on("error", failed);
  // Not awaited: Claude boots after the runner serves.
  void whenDirectoryShows(sessions, async () =>
    (await session.takesPrompts()) ? true : undefined,
  )
    .then(() =>
      admit(async () => {
        await restart.resume();
      }),
    )
    // The next prompt carries it on all the same.
    .catch((error) => restart.notAdmitted(error));
}
