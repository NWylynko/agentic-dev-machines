// Translates AgySession's ACP updates and turn lifecycle into the Durable
// ConversationView format that packages/terminal already renders (ADM-393).
import { randomInt } from "node:crypto";
import type {
  AssistantMessage,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "@earendil-works/pi-ai";
import type {
  ConversationId,
  ConversationView,
  EntryId,
  EntryRecord,
  LiveState,
  RunFailure,
  TaskId,
  ToolSlot,
} from "@earendil-works/pi-durable";
import { windowedEntries } from "./attach-view.ts";
import type { PendingQuestion } from "./types.ts";

/**
 * Allocates a safe positive integer conversation ID for one agy entry list,
 * differing from `previous` and across runner restarts.
 */
export function nextAgyConversationId(
  previous?: ConversationId,
): ConversationId {
  let id: number;
  do {
    id = randomInt(1, 0x1_0000_0000_0000);
  } while (id === Number(previous));
  return id as ConversationId;
}

const MAX_TOOL_ARG_CHARS = 120;
const MAX_TOOL_ERROR_CHARS = 500;

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const PREFERRED_ARG_KEYS = [
  "command",
  "CommandLine",
  "cmd",
  "path",
  "Path",
  "file_path",
  "filePath",
  "TargetFile",
  "AbsolutePath",
  "DirectoryPath",
  "url",
  "Url",
  "query",
  "Query",
  "pattern",
  "Pattern",
  "search_term",
  "name",
  "id",
];

export type AgySessionUpdate = {
  sessionUpdate?: string;
  messageId?: string;
  content?: { type?: string; text?: string };
  toolCallId?: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  args?: Record<string, unknown>;
  rawInput?: Record<string, unknown>;
  rawOutput?: unknown;
  error?: unknown;
};

type OpenToolCall = {
  callId: string;
  name: string;
  status: "running" | "done";
  resultEntryId?: EntryId;
};

export type AgyTurnEndOutcome =
  | { kind: "completed" }
  | { kind: "cancelled" }
  | { kind: "error"; error: string };

/**
 * Keeps an immutable entry log (stable positive integer IDs) and live turn
 * state (`pi.live`) for one agy conversation, matching both live turns and
 * `session/load` replays.
 */
export class AgyViewTracker {
  readonly conversationId: ConversationId;
  readonly entries: EntryRecord[] = [];
  private readonly modelId: string;
  private readonly cwd: string;
  private pendingAssistantText = "";
  private pendingAssistantMessageId?: string;
  private pendingUserMessageId?: string;
  private openTools = new Map<string, OpenToolCall>();
  private questionToolCallIds = new Set<string>();
  private renderedQuestions = new Set<string>();
  private running = false;
  private turnTaskId = 1;
  private runFailure?: RunFailure;

  constructor(
    modelId: string | undefined,
    cwd: string,
    conversationId: ConversationId = nextAgyConversationId(),
  ) {
    this.conversationId = conversationId;
    this.modelId = modelId || "agy";
    this.cwd = cwd;
  }

  onTurnStart(taskId: number): void {
    this.running = true;
    this.turnTaskId = taskId;
    this.runFailure = undefined;
    this.openTools.clear();
  }

  onUserMessage(text: string, messageId?: string, isReplay = false): void {
    if (isReplay) {
      const last = this.entries.at(-1);
      if (
        messageId !== undefined &&
        messageId === this.pendingUserMessageId &&
        last?.kind === "pi.user" &&
        last.model?.[0]?.role === "user" &&
        typeof last.model[0].content === "string"
      ) {
        // Replay target is not visible to clients until session/load completes.
        const combined = last.model[0].content + text;
        this.entries[this.entries.length - 1] = this.makeUserEntry(
          last.id,
          combined,
        );
        return;
      }
      this.finalizeOpenTools(false);
      this.flushAssistantText();
      this.appendEntry(this.makeUserEntry(this.nextId(), text));
      this.pendingUserMessageId = messageId;
      return;
    }
    this.pendingUserMessageId = undefined;
    this.finalizeOpenTools(false);
    this.flushAssistantText();
    this.appendEntry(this.makeUserEntry(this.nextId(), text));
  }

  applyUpdate(
    update: AgySessionUpdate,
    isReplay: boolean,
  ): { changed: boolean; streamingOnly: boolean } {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk") {
      if (!isReplay) return { changed: false, streamingOnly: false };
      const text = textContent(update.content);
      if (!text) return { changed: false, streamingOnly: false };
      this.onUserMessage(text, update.messageId, true);
      return { changed: true, streamingOnly: false };
    }
    if (kind === "agent_message_chunk") {
      const text = textContent(update.content);
      if (!text) return { changed: false, streamingOnly: false };
      this.pendingUserMessageId = undefined;
      let structural = this.finalizeOpenTools(false);
      if (
        this.pendingAssistantText &&
        update.messageId !== undefined &&
        this.pendingAssistantMessageId !== undefined &&
        update.messageId !== this.pendingAssistantMessageId
      ) {
        this.flushAssistantText();
        structural = true;
      }
      this.pendingAssistantText += text;
      this.pendingAssistantMessageId = update.messageId;
      return { changed: true, streamingOnly: !isReplay && !structural };
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      this.pendingUserMessageId = undefined;
      const callId =
        typeof update.toolCallId === "string" && update.toolCallId
          ? update.toolCallId
          : `tool-${this.entries.length + 1}`;
      if (
        update.name === "ask_question" ||
        this.questionToolCallIds.has(callId)
      ) {
        this.questionToolCallIds.add(callId);
        const questions = parsePendingQuestions(update.rawInput ?? update.args);
        if (questions?.length && !this.renderedQuestions.has(callId)) {
          this.renderedQuestions.add(callId);
          this.flushAssistantText();
          this.appendEntry(
            this.makeAssistantEntry(
              this.nextId(),
              [{ type: "text", text: formatPendingQuestions(questions) }],
              "stop",
            ),
          );
          return { changed: true, streamingOnly: false };
        }
        return { changed: false, streamingOnly: false };
      }
      const existing = this.openTools.get(callId);
      const name =
        (typeof update.name === "string" && update.name) ||
        existing?.name ||
        (typeof update.title === "string" && update.title) ||
        (typeof update.kind === "string" && update.kind) ||
        "tool";
      const status = update.status;
      if (!existing) {
        const text = this.pendingAssistantText;
        this.pendingAssistantText = "";
        this.pendingAssistantMessageId = undefined;
        const content: AssistantMessage["content"] = [
          ...(text ? [{ type: "text" as const, text }] : []),
          {
            type: "toolCall" as const,
            id: callId,
            name,
            arguments: shortToolArguments(update, name),
          },
        ];
        this.appendEntry(
          this.makeAssistantEntry(this.nextId(), content, "toolUse"),
        );
        const slot: OpenToolCall = { callId, name, status: "running" };
        this.openTools.set(callId, slot);
        if (status === "completed" || status === "failed") {
          this.finishToolSlot(
            slot,
            status === "failed",
            status === "failed" ? extractToolError(update) : undefined,
          );
        }
        return { changed: true, streamingOnly: false };
      }
      if (existing.status === "done")
        return { changed: false, streamingOnly: false };
      existing.name = name;
      if (status === "completed" || status === "failed") {
        this.finishToolSlot(
          existing,
          status === "failed",
          status === "failed" ? extractToolError(update) : undefined,
        );
        return { changed: true, streamingOnly: false };
      }
      return { changed: false, streamingOnly: false };
    }
    return { changed: false, streamingOnly: false };
  }

  onTurnEnd(outcome: AgyTurnEndOutcome): void {
    this.pendingUserMessageId = undefined;
    this.finalizeOpenTools(outcome.kind !== "completed");
    if (outcome.kind === "completed") {
      this.flushAssistantText();
    } else if (outcome.kind === "error") {
      const content: AssistantMessage["content"] = this.pendingAssistantText
        ? [{ type: "text", text: this.pendingAssistantText }]
        : [];
      this.pendingAssistantText = "";
      this.pendingAssistantMessageId = undefined;
      this.appendEntry(
        this.makeAssistantEntry(this.nextId(), content, "error", outcome.error),
      );
    } else {
      if (this.pendingAssistantText) {
        const content: AssistantMessage["content"] = [
          { type: "text", text: this.pendingAssistantText },
        ];
        this.pendingAssistantText = "";
        this.pendingAssistantMessageId = undefined;
        this.appendEntry(
          this.makeAssistantEntry(
            this.nextId(),
            content,
            "aborted",
            "The turn was interrupted",
          ),
        );
      } else {
        this.runFailure = {
          taskId: this.turnTaskId as TaskId,
          inputs: [],
          reason: "aborted",
          detail: "The turn was interrupted",
        };
      }
    }
    this.running = false;
    this.openTools.clear();
  }

  finishReplay(): void {
    this.finalizeOpenTools(false);
    this.flushAssistantText();
    this.openTools.clear();
    this.pendingUserMessageId = undefined;
    this.running = false;
    this.runFailure = undefined;
  }

  view(window?: { from?: EntryId }): ConversationView {
    const { entries, before } = windowedEntries(this.entries, window);
    const live: LiveState = {};
    if (this.running) {
      live.run = {
        taskId: this.turnTaskId as TaskId,
        inputs: [],
        turns: 0,
      };
      if (this.pendingAssistantText) {
        live.generation = {
          attempt: 1,
          message: this.makeAssistantMessage(
            [{ type: "text", text: this.pendingAssistantText }],
            "stop",
          ) as NonNullable<LiveState["generation"]>["message"],
        };
      }
      if (this.openTools.size > 0) {
        live.tools = [...this.openTools.values()].map((slot): ToolSlot => ({
          callId: slot.callId,
          name: slot.name,
          status: slot.status,
          ...(slot.resultEntryId !== undefined
            ? { entry: slot.resultEntryId }
            : {}),
        }));
      }
    } else if (this.runFailure) {
      live.runFailure = this.runFailure;
    }
    return {
      conversation: { id: this.conversationId },
      entries,
      ...(before !== undefined ? { before } : {}),
      docs: {
        "pi.live": live,
        "pi.agent": {
          model: { provider: "agy", modelId: this.modelId },
        },
        "adm.workspace": { cwd: this.cwd },
      },
    };
  }

  private nextId(): EntryId {
    return (this.entries.length + 1) as EntryId;
  }

  private appendEntry(entry: EntryRecord): void {
    this.entries.push(entry);
  }

  private flushAssistantText(): void {
    if (!this.pendingAssistantText) return;
    const text = this.pendingAssistantText;
    this.pendingAssistantText = "";
    this.pendingAssistantMessageId = undefined;
    this.appendEntry(
      this.makeAssistantEntry(this.nextId(), [{ type: "text", text }], "stop"),
    );
  }

  private finalizeOpenTools(isError: boolean): boolean {
    let changed = false;
    for (const slot of this.openTools.values()) {
      if (slot.status === "done") continue;
      this.finishToolSlot(
        slot,
        isError,
        isError ? "Tool call failed" : undefined,
      );
      changed = true;
    }
    return changed;
  }

  private finishToolSlot(
    slot: OpenToolCall,
    isError: boolean,
    errorText?: string,
  ): void {
    const id = this.nextId();
    const message: ToolResultMessage = {
      role: "toolResult",
      toolCallId: slot.callId,
      toolName: slot.name,
      content: isError
        ? [{ type: "text", text: errorText || "Tool call failed" }]
        : [],
      isError,
      timestamp: 0,
    };
    this.appendEntry({
      id,
      conversationId: this.conversationId,
      kind: "pi.tool_result",
      model: [message],
    });
    slot.status = "done";
    slot.resultEntryId = id;
  }

  private makeUserEntry(id: EntryId, text: string): EntryRecord {
    const message: UserMessage = {
      role: "user",
      content: text,
      timestamp: 0,
    };
    return {
      id,
      conversationId: this.conversationId,
      kind: "pi.user",
      model: [message],
    };
  }

  private makeAssistantMessage(
    content: AssistantMessage["content"],
    stopReason: AssistantMessage["stopReason"],
    errorMessage?: string,
  ): AssistantMessage {
    return {
      role: "assistant",
      content,
      api: "agy-acp" as AssistantMessage["api"],
      provider: "agy",
      model: this.modelId,
      usage: ZERO_USAGE,
      stopReason,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      timestamp: 0,
    };
  }

  private makeAssistantEntry(
    id: EntryId,
    content: AssistantMessage["content"],
    stopReason: AssistantMessage["stopReason"],
    errorMessage?: string,
  ): EntryRecord {
    return {
      id,
      conversationId: this.conversationId,
      kind: "pi.assistant",
      model: [this.makeAssistantMessage(content, stopReason, errorMessage)],
    };
  }
}

function textContent(content: unknown): string | undefined {
  if (!content || typeof content !== "object") return undefined;
  const candidate = content as { type?: unknown; text?: unknown };
  return candidate.type === "text" && typeof candidate.text === "string"
    ? candidate.text
    : undefined;
}

function truncateShort(raw: string, max: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, max - 1)}…`;
}

function shortToolArguments(
  update: AgySessionUpdate,
  toolName: string,
): Record<string, string | number | boolean> {
  const input = update.rawInput ?? update.args;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const key of PREFERRED_ARG_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value.trim())
        return { [key]: truncateShort(value, MAX_TOOL_ARG_CHARS) };
      if (typeof value === "number" || typeof value === "boolean")
        return { [key]: value };
    }
    for (const [key, value] of Object.entries(input)) {
      if (typeof value === "string" && value.trim())
        return { [key]: truncateShort(value, MAX_TOOL_ARG_CHARS) };
      if (typeof value === "number" || typeof value === "boolean")
        return { [key]: value };
    }
  }
  if (
    typeof update.title === "string" &&
    update.title.trim() &&
    update.title.trim() !== toolName
  ) {
    return { target: truncateShort(update.title, MAX_TOOL_ARG_CHARS) };
  }
  return {};
}

export function parsePendingQuestions(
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

function formatPendingQuestions(questions: PendingQuestion[]): string {
  return questions
    .map((q) => {
      const lines: string[] = [];
      if (q.header) lines.push(`**${q.header}**`);
      lines.push(q.question);
      if (q.multiSelect) lines.push("(Select one or more)");
      for (let i = 0; i < q.options.length; i++) {
        const option = q.options[i]!;
        lines.push(
          option.description
            ? `${i + 1}. ${option.label} — ${option.description}`
            : `${i + 1}. ${option.label}`,
        );
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function extractToolError(update: AgySessionUpdate): string {
  for (const candidate of [update.error, update.rawOutput, update.content]) {
    if (typeof candidate === "string" && candidate.trim())
      return truncateShort(candidate, MAX_TOOL_ERROR_CHARS);
    if (candidate && typeof candidate === "object") {
      const obj = candidate as Record<string, unknown>;
      for (const field of ["error", "message", "stderr", "text", "output"]) {
        if (typeof obj[field] === "string" && (obj[field] as string).trim())
          return truncateShort(obj[field] as string, MAX_TOOL_ERROR_CHARS);
      }
    }
  }
  return "Tool call failed";
}
