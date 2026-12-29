// The one place that reads Claude's transcripts (ADM-309). A chat of days is
// a file of 100 MB and more, and it only grows: reading one whole ended the
// runner at its heap limit, and the bot's Claude with it. So a transcript is
// read line by line, from where it matters, and what a call needs in memory
// never grows with the chat.
import { createHash } from "node:crypto";
import { type FileHandle, open } from "node:fs/promises";
import {
  callsClearChat,
  type TranscriptEntry,
  userText,
} from "./claude-agent.ts";
import {
  CLAUDE_RESUME_PREFIX,
  claudeTurnEnded,
  inConversation,
} from "./claude-resume.ts";
import { CLAUDE_LOGIN_RESUME_PROMPT } from "./claude-login.ts";
import { carriedOwnerRequestIds, ownerRequestId } from "./owner-messages.ts";
import type { ReadMark } from "./token-use.ts";
import { ApiError } from "./types.ts";

const PIECE_BYTES = 256 * 1024;
/** Far above what Claude writes. A longer line is passed over, not read. */
const LONGEST_LINE_BYTES = 32 * 1024 * 1024;
/** A page of history with more text than this gets shorter. */
const LONGEST_PAGE_CHARACTERS = 4 * 1024 * 1024;

/** Where a line is: its first byte, and the one after its line end. */
type Line = { start: number; end: number };

const isTooLong = ({ start, end }: Line) => end - start > LONGEST_LINE_BYTES;

function lineTooLong({ start, end }: Line) {
  return new ApiError(
    413,
    "CLAUDE_CODE_TRANSCRIPT_LINE_TOO_LONG",
    `Claude's transcript has a line of ${megabytes(end - start)}, and ADM reads lines of up to ${megabytes(LONGEST_LINE_BYTES)}. Only a new conversation gets past it: adm clear for a bot, adm prompt NAME TEXT --clear for an agent`,
  );
}

const megabytes = (bytes: number) => `${Math.ceil(bytes / 1024 / 1024)} MB`;

/**
 * The lines from `from` up to `to`, in pieces. `text` is undefined for a line
 * that is too long. `whole` is false for a last one with no line end, which
 * Claude may be writing now.
 */
async function* linesOf(handle: FileHandle, from: number, to = Infinity) {
  const piece = Buffer.allocUnsafe(PIECE_BYTES);
  let start = from;
  let position = from;
  let earlier: Buffer[] = []; // of the line at `start`
  const line = (end: number, last: Buffer, whole: boolean) => {
    const text = isTooLong({ start, end })
      ? undefined
      : earlier.length
        ? Buffer.concat([...earlier, last]).toString("utf8")
        : last.toString("utf8");
    const result = { start, end, text, whole };
    start = end;
    earlier = [];
    return result;
  };
  while (position < to) {
    const { bytesRead } = await handle.read(
      piece,
      0,
      Math.min(PIECE_BYTES, to - position),
      position,
    );
    if (!bytesRead) break;
    const read = piece.subarray(0, bytesRead);
    let at = 0;
    for (let end; (end = read.indexOf(10, at)) >= 0; at = end + 1)
      yield line(position + end + 1, read.subarray(at, end), true);
    position += bytesRead;
    if (isTooLong({ start, end: position })) earlier = [];
    else if (at < bytesRead) earlier.push(Buffer.from(read.subarray(at)));
  }
  if (position > start) yield line(position, Buffer.alloc(0), false);
}

function parseLine(text: string): TranscriptEntry | undefined {
  try {
    return JSON.parse(text) as TranscriptEntry;
  } catch {
    return undefined; // the line Claude is writing now, or one a kill cut off
  }
}

/**
 * The entries of `file` from byte `from` up to `to`, one at a time.
 * "too long" stands for a line that is.
 */
export async function* transcriptEntries(
  file: string,
  from = 0,
  to?: number,
): AsyncGenerator<TranscriptEntry | "too long"> {
  const handle = await open(file);
  try {
    for await (const { text } of linesOf(handle, from, to)) {
      const entry = text === undefined ? "too long" : parseLine(text);
      if (entry) yield entry;
    }
  } finally {
    await handle.close();
  }
}

/** What stands right before `end`, to notice a file that was written anew. */
async function hashBefore(handle: FileHandle, end: number) {
  const bytes = await readBytes(handle, Math.max(0, end - 4096), end);
  return createHash("sha256").update(bytes).digest("base64");
}

/**
 * Gives `each` the entries Claude added to `file` since `mark`, or all of them
 * if it was written anew, and answers where the next call goes on. Undefined
 * when nothing was added.
 */
export async function readAppended(
  file: string,
  mark: ReadMark | undefined,
  each: (entry: TranscriptEntry) => void,
): Promise<ReadMark | undefined> {
  const handle = await open(file);
  try {
    if ((await handle.stat()).size === (mark?.end ?? 0)) return undefined;
    const goesOn = mark && (await hashBefore(handle, mark.end)) === mark.hash;
    let end = goesOn ? mark.end : 0;
    for await (const line of linesOf(handle, end)) {
      if (!line.whole) break;
      const entry = line.text === undefined ? undefined : parseLine(line.text);
      if (entry) each(entry);
      end = line.end;
    }
    return { end, hash: await hashBefore(handle, end) };
  } finally {
    await handle.close();
  }
}

export type HistoryEvent =
  | { kind: "user"; text: string; midTurn?: true }
  | { kind: "assistant"; text: string }
  | { kind: "interrupted" };

/**
 * The prompt, reply or interruption an entry shows
 * (research/claude-code/tui-driving.md, section 5). Undefined for subagents,
 * meta entries, tool calls and results, and the line types Claude adds over
 * time.
 */
export function historyEvent(entry: TranscriptEntry): HistoryEvent | undefined {
  if (entry.isSidechain) return undefined;
  // Typed mid-turn and delivered with a tool result, in the same turn.
  if (
    entry.type === "attachment" &&
    entry.attachment?.type === "queued_command" &&
    typeof entry.attachment.prompt === "string"
  )
    return { kind: "user", text: entry.attachment.prompt, midTurn: true };
  if (entry.type === "user" && !entry.isMeta) {
    const text = userText(entry);
    if (text === undefined) return undefined;
    return text.startsWith("[Request interrupted by user")
      ? { kind: "interrupted" }
      : { kind: "user", text };
  }
  if (entry.type === "assistant" && Array.isArray(entry.message?.content)) {
    const text = entry.message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    return text ? { kind: "assistant", text } : undefined;
  }
  return undefined;
}

/** A history event without its text. Its place in the list is its `seq`. */
type IndexedEvent = Line & {
  kind: HistoryEvent["kind"];
  characters: number;
  /** A prompt that began a turn, instead of going on with one (ADM-379). */
  startsTurn?: true;
  /** The owner's messages in this prompt. */
  ownerRequestIds?: string[];
  /** The API's error in place of an answer. */
  apiError?: true;
};

/** What the runner's calls look for, as places in the file. */
class TranscriptIndex {
  /** The end of the last line that is in here. */
  end = 0;
  readonly events: IndexedEvent[] = [];
  /** The conversation's newest message, which says if its turn ended. */
  last?: Line;
  /** The newest request of the conversation itself, and answer to one. */
  request?: Line;
  response?: Line;
  /** The newest AskUserQuestion, until it is answered. */
  question?: Line & { id?: string };
  /** The newest call of clearChat, until it is answered (ADM-211). */
  clearChat?: { message?: IndexedEvent; answeredBefore: boolean };
  /** One that may have been a history event. */
  tooLong?: Line;
  private newestMessage?: { message: IndexedEvent; answeredBefore: boolean };
  /** Claude had nothing left to do after the conversation's newest message. */
  turnEnded = true;

  addTooLong(line: Line) {
    this.tooLong = line;
    this.last = line;
  }

  add(entry: TranscriptEntry, { start, end }: Line) {
    if (entry.isSidechain) return;
    const line = { start, end };
    const blocks = Array.isArray(entry.message?.content)
      ? entry.message.content
      : [];
    if (entry.type === "api-request") {
      if (entry.querySource === "repl_main_thread") this.request = line;
    } else if (entry.type === "assistant") {
      if (entry.message?.usage && entry.message.model !== "<synthetic>")
        this.response = line;
      if (callsClearChat(entry))
        this.clearChat = this.newestMessage ?? { answeredBefore: false };
      const asked = blocks.findLast(
        (block) =>
          block.type === "tool_use" && block.name === "AskUserQuestion",
      );
      if (asked) this.question = { ...line, id: asked.id };
    } else if (entry.type === "user")
      for (const block of blocks)
        if (block.type === "tool_result") {
          this.clearChat = undefined;
          if (block.tool_use_id && block.tool_use_id === this.question?.id)
            this.question = undefined;
        }
    if (inConversation(entry)) this.last = line;
    const event = historyEvent(entry);
    if (event) this.addEvent(event, line, entry);
    if (inConversation(entry) && !entry.isCompactSummary)
      this.turnEnded = endedTurn(entry);
  }

  /** The place of a turn in `events`, from its first prompt to the next one's. */
  turn(isIt: (event: IndexedEvent) => boolean) {
    const at = this.events.findLastIndex(isIt);
    const from = this.events
      .slice(0, at + 1)
      .findLastIndex((event) => event.startsTurn);
    if (from < 0) return undefined;
    const next = this.events.findIndex(
      (event, index) => index > from && event.startsTurn,
    );
    return { from, to: next < 0 ? this.events.length : next, last: next < 0 };
  }

  private addEvent(event: HistoryEvent, line: Line, entry: TranscriptEntry) {
    const indexed: IndexedEvent = {
      ...line,
      kind: event.kind,
      characters: "text" in event ? event.text.length : 0,
    };
    if (entry.isApiErrorMessage) indexed.apiError = true;
    if (event.kind === "user") {
      const owner = ownerRequestId(event.text);
      const ids = owner
        ? [owner]
        : event.text.startsWith(CLAUDE_RESUME_PREFIX)
          ? carriedOwnerRequestIds(event.text)
          : [];
      if (ids.length) indexed.ownerRequestIds = ids;
      if (
        this.turnEnded &&
        !event.midTurn &&
        inConversation(entry) &&
        !entry.isCompactSummary &&
        event.text !== CLAUDE_LOGIN_RESUME_PROMPT
      )
        indexed.startsTurn = true;
    }
    // Only the latest text of a turn is kept: its final reply.
    if (event.kind === "assistant" && this.events.at(-1)?.kind === "assistant")
      this.events.pop();
    this.events.push(indexed);
    if (event.kind === "user")
      this.newestMessage = {
        message: indexed,
        answeredBefore: this.answered,
      };
    if (event.kind === "assistant") this.answered = true;
  }
  private answered = false;
}

/** An answer this release can't read ends no turn: `status` tells of it. */
function endedTurn(entry: TranscriptEntry) {
  try {
    return claudeTurnEnded([entry]);
  } catch {
    return false;
  }
}

/** A transcript as one call sees it: the index, and the lines it points at. */
export type TranscriptView = {
  index: TranscriptIndex;
  entry(line: Line): Promise<TranscriptEntry>;
  /** The entries of the lines that are there. */
  entries(...lines: (Line | undefined)[]): Promise<TranscriptEntry[]>;
  event(event: IndexedEvent): Promise<HistoryEvent>;
  /**
   * Events `from` up to `to` in the list, with their `seq`. Of a page with too
   * much text the `keep` ones that fit, and always at least one.
   */
  page(
    from: number,
    to: number,
    keep: "oldest" | "newest",
  ): Promise<({ seq: number } & HistoryEvent)[]>;
};

/**
 * One transcript and its index, which every call shares. A call adds what
 * Claude wrote since the last one, and calls take turns, so any number of
 * them needs the memory of one.
 */
export class ClaudeTranscript {
  readonly file: string;
  private index = new TranscriptIndex();
  /** The bytes before `end`, to notice a file that was written anew. */
  private seen = { end: 0, bytes: Buffer.alloc(0) };
  private turn: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.file = file;
  }

  read<T>(use: (view: TranscriptView) => Promise<T>): Promise<T> {
    const result = this.turn.then(async () => {
      const handle = await open(this.file);
      try {
        await this.catchUp(handle);
        return await use(viewOf(this.index, handle));
      } finally {
        await handle.close();
      }
    });
    this.turn = result.catch(() => {});
    return result;
  }

  private async catchUp(handle: FileHandle) {
    const { end, bytes } = this.seen;
    // Claude mostly appends, but it can also take its last lines back.
    if (!(await readBytes(handle, end - bytes.length, end)).equals(bytes))
      this.index = new TranscriptIndex();
    const { index } = this;
    for await (const line of linesOf(handle, index.end)) {
      if (!line.whole) break;
      const entry = line.text === undefined ? undefined : parseLine(line.text);
      if (line.text === undefined) index.addTooLong(line);
      else if (entry) index.add(entry, line);
      index.end = line.end;
    }
    this.seen = {
      end: index.end,
      bytes: await readBytes(handle, Math.max(0, index.end - 4096), index.end),
    };
  }
}

/** What the file has there: less when it ends before. */
async function readBytes(handle: FileHandle, start: number, end: number) {
  const bytes = Buffer.alloc(end - start);
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await handle.read(
      bytes,
      length,
      bytes.length - length,
      start + length,
    );
    if (!bytesRead) break;
    length += bytesRead;
  }
  return bytes.subarray(0, length);
}

function viewOf(index: TranscriptIndex, handle: FileHandle): TranscriptView {
  const entry = async (line: Line) => {
    if (isTooLong(line)) throw lineTooLong(line);
    const bytes = await readBytes(handle, line.start, line.end);
    return JSON.parse(bytes.toString("utf8")) as TranscriptEntry;
  };
  const event = async (indexed: IndexedEvent) => {
    const shown = historyEvent(await entry(indexed));
    if (!shown)
      throw new Error("Claude's transcript changed while it was read");
    return shown;
  };
  return {
    index,
    entry,
    event,
    async entries(...lines) {
      const found: TranscriptEntry[] = [];
      for (const line of lines) if (line) found.push(await entry(line));
      return found;
    },
    async page(from, to, keep) {
      // It may have been an event, so every `seq` after it may be wrong.
      if (index.tooLong) throw lineTooLong(index.tooLong);
      let start = keep === "oldest" ? from : to;
      let end = start;
      let characters = 0;
      while (end - start < to - from) {
        const next = keep === "oldest" ? end : start - 1;
        characters += index.events[next]!.characters;
        if (end > start && characters > LONGEST_PAGE_CHARACTERS) break;
        if (keep === "oldest") end++;
        else start--;
      }
      const events: ({ seq: number } & HistoryEvent)[] = [];
      for (let at = start; at < end; at++)
        events.push({ seq: at + 1, ...(await event(index.events[at]!)) });
      return events;
    },
  };
}
