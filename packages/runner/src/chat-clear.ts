// ADM empties a bot's chat (ADM-201): by hand with `adm clear`, or once the
// bot has been idle for `bot-idle-clear`. The bot's files, loops, goals and
// wakeup stay, and the old chat stays in /resume. The first message in the new
// chat says what the bot can't know any more: its pending wakeup, and after an
// idle clear its last message, which a person may still be answering.
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import { wallClock } from "./clock.ts";
import type { WorkspaceConfig } from "./types.ts";

export type ChatClear = {
  at: number;
  by: "idle" | "person" | "schedule";
  /** The new chat: Claude's session ID, or the Durable conversation. */
  chat: string;
  /** What the bot last said to the person, after an idle clear. */
  lastMessage?: string;
};

const KEPT_CLEARS = 20;
const LAST_MESSAGE_CHARACTERS = 2000;

const clearsFile = (config: WorkspaceConfig) =>
  join(config.localRoot ?? "/workspace", ".adm", "chat-clears.json");

/** Oldest first. */
export async function chatClears(config: WorkspaceConfig) {
  return (
    (await readStateFile<{ clears: ChatClear[] }>(clearsFile(config)))
      ?.clears ?? []
  );
}

export async function rememberChatClear(
  config: WorkspaceConfig,
  clear: ChatClear,
) {
  const file = clearsFile(config);
  await mkdir(dirname(file), { recursive: true });
  // The message matters only until the new chat's first turn.
  const earlier = (await chatClears(config)).map(
    ({ lastMessage: _, ...rest }) => rest,
  );
  await writeStateFile(file, {
    clears: [...earlier, clear].slice(-KEPT_CLEARS),
  });
}

/** For the new chat's first message; undefined when there is nothing to say. */
export function clearedChatNote(
  { at, by, lastMessage }: Pick<ChatClear, "at" | "by" | "lastMessage">,
  pendingWakeup: string | undefined,
) {
  const parts = [
    ...(by === "idle"
      ? [
          `[ADM] This chat is new: ADM emptied the previous one, ${wallClock(at)}, because it had been idle. Your files, loops and goals are as they were.`,
        ]
      : []),
    ...(lastMessage
      ? [
          `Your last message in it was as follows, in case the user is answering it:\n\n${[...lastMessage].slice(0, LAST_MESSAGE_CHARACTERS).join("")}`,
        ]
      : []),
    ...(pendingWakeup ? [pendingWakeup] : []),
  ];
  return parts.length ? parts.join("\n\n") : undefined;
}
