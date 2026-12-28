// Pi's model requests, for token-use.ts (ADM-373). Each answer is an entry of
// its conversation, with its usage, and so is each cache warming; the entry's
// ID is unique in the workspace, also across branches and new chats. A
// compaction leaves only its summary there, so its request is noted when it is
// made: one from before this release is missing.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  AssistantEntry,
  type CommitPublication,
  type ConversationRecord,
  type EntryRecord,
  type Page,
  type Storage,
} from "@earendil-works/pi-durable";
import type { ModelRequest, TokenUse } from "./token-use.ts";

function piRequest(
  id: string,
  kind: ModelRequest["kind"],
  at: number,
  { provider, model, usage }: { provider: string; model: string; usage: Usage },
): ModelRequest {
  return {
    id,
    at,
    model: `${provider}/${model}`,
    kind,
    input: usage.input,
    cacheWrite: usage.cacheWrite,
    cacheRead: usage.cacheRead,
    output: usage.output,
  };
}

/** Messages of an imported session are of another kind: they weren't used here. */
function entryRequest(entry: EntryRecord): ModelRequest[] {
  const id = `pi:${entry.id}`;
  if (entry.kind === AssistantEntry.kind) {
    const message = entry.model?.[0] as AssistantMessage | undefined;
    if (!message?.usage) return [];
    return [piRequest(id, "main", message.timestamp, message)];
  }
  if (entry.kind === "adm.cache_warm") {
    const warmed = entry.data as unknown as {
      provider: string;
      model: string;
      usage: Usage;
      timestamp: string;
    };
    return [piRequest(id, "helper", Date.parse(warmed.timestamp), warmed)];
  }
  return [];
}

export function recordPiCommit(
  tokenUse: TokenUse,
  { changes }: CommitPublication,
) {
  const requests = changes.flatMap((change) =>
    change.type === "entry" ? entryRequest(change.value) : [],
  );
  if (requests.length)
    void tokenUse.attempt("token_use_not_kept", () =>
      tokenUse.record(requests),
    );
}

/** What a compaction asks goes through `completeSimple`, and nothing else does. */
export function countCompactions(tokenUse: TokenUse, models: Models): Models {
  return new Proxy(models, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property === "completeSimple")
        return async (...args: Parameters<Models["completeSimple"]>) => {
          const message = await target.completeSimple(...args);
          await tokenUse.attempt("token_use_not_kept", () =>
            tokenUse.record([
              piRequest(
                `pi-compaction:${randomUUID()}`,
                "helper",
                message.timestamp,
                message,
              ),
            ]),
          );
          return message;
        };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** What the conversations have from before, or from before a crash. */
export function readPiTokenUse(tokenUse: TokenUse, storage: Storage) {
  return tokenUse.attempt("token_use_conversations_not_read", async () => {
    let conversations: Page<ConversationRecord, any> | undefined;
    do {
      conversations = await storage.scanConversations(
        {},
        100,
        conversations?.next,
        context,
      );
      for (const { id } of conversations.items) {
        let entries: Page<EntryRecord, any> | undefined;
        do {
          entries = await storage.scanEntries(
            { conversationId: id },
            500,
            entries?.next,
            context,
          );
          tokenUse.record(entries.items.flatMap(entryRequest));
        } while (entries.next !== undefined);
      }
    } while (conversations.next !== undefined);
  });
}
