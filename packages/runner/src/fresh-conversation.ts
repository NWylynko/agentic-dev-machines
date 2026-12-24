// A Pi bot whose prompt cache has expired starts its next turn in a new
// conversation (TASK-149): continuing would resend the whole history
// uncached, and Nick decided (2026-12-11) never to compact after the cache is
// lost. The bot's goals, loops and wakeup move along (schedule.ts
// carrySchedule); its notes in ~ and its profile carry over by themselves.
import type { ChatClear } from "./chat-clear.ts";
import { defineDoc, type SubmissionDraft } from "@earendil-works/pi-durable";
import { admDocCheckpointWhen } from "./types.ts";

const minute = 60_000;

/**
 * How long a provider keeps a prompt cache after the last request that used it.
 * anthropic: the default ephemeral cache_control lifetime, 5 min.
 * openai: automatic prompt caching, cleared after 5–10 min idle; the low end.
 * xai: undocumented. 20 min from emails-dev's usage on 2026-11-18, where every
 * idle gap of 20 min or more missed (TASK-149); it leans late on purpose,
 * since switching early throws away a warm cache.
 * Any other provider never switches.
 */
const promptCacheLifetimeMs: Record<string, number> = {
  anthropic: 5 * minute,
  openai: 5 * minute,
  xai: 20 * minute,
};

export const freshConversationNotice =
  "New conversation: the previous one went idle past its prompt cache. Your notes and profile carry over; the old chat is in /resume.";

export type PromptCacheDecision = {
  fresh: boolean;
  idleMs: number;
  /** Undefined for a provider whose cache lifetime ADM doesn't know. */
  lifetimeMs?: number;
};

export function promptCacheDecision(
  provider: string,
  lastCallAt: number,
  now: number,
): PromptCacheDecision {
  const idleMs = Math.max(0, now - lastCallAt);
  const lifetimeMs = promptCacheLifetimeMs[provider];
  return {
    fresh: lifetimeMs !== undefined && idleMs > lifetimeMs,
    idleMs,
    ...(lifetimeMs === undefined ? {} : { lifetimeMs }),
  };
}

/**
 * Set on a conversation started for an expired cache, until its first input
 * is admitted with the notice in front.
 */
export const FreshConversationDocument = defineDoc<{
  noticePending: boolean;
  /** Instead of `freshConversationNotice`: ADM emptied the chat (ADM-201). */
  cleared?: { at: number; by: ChatClear["by"]; lastMessage?: string };
}>({
  kind: "adm.fresh-conversation",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ noticePending: false }),
});

/** `note`: what else the new conversation should know, after the input. */
export function withFreshConversationNotice(
  draft: SubmissionDraft,
  note?: string,
): SubmissionDraft {
  return withNotes(draft, freshConversationNotice, note);
}

export function withNotes(
  draft: SubmissionDraft,
  notice: string | undefined,
  note?: string,
): SubmissionDraft {
  if (draft.type !== "input") return draft;
  const content = draft.content;
  return {
    ...draft,
    content:
      typeof content === "string"
        ? [notice, content, note].filter(Boolean).join("\n\n")
        : [
            ...(notice ? [{ type: "text" as const, text: notice }] : []),
            ...content,
            ...(note ? [{ type: "text" as const, text: note }] : []),
          ],
  };
}
