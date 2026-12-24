// ADM empties a bot's chat (ADM-201): by hand with `adm clear`, or once the
// bot has been idle for `bot-idle-clear`. The bot's files, loops, goals and
// wakeup stay, and the old chat stays in /resume. The first message in the new
// chat says what the bot can't know any more: its pending wakeup, and after an
// idle clear its last message, which a person may still be answering.
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import { wallClock } from "./clock.ts";
import { ApiError, type WorkspaceConfig } from "./types.ts";

export type ChatClear = {
  at: number;
  by: "idle" | "person" | "schedule" | "bot";
  /** The new chat: Claude's session ID, or the Durable conversation. */
  chat: string;
  /** Why the bot cleared it itself (ADM-211). */
  reason?: string;
  /** A message went along, which says all the new chat needs to know. */
  continued?: boolean;
  /** What the bot last said to the person, after an idle clear. */
  lastMessage?: string;
};

const STARTED_BY_BOT = "[ADM] You started this chat yourself, ";

/**
 * A message goes along to a new chat once, or a bot could clear in a circle:
 * not the first of a chat, nor one that came along to it already.
 */
export const cameFirst = (message: string, answeredBefore: boolean) =>
  !answeredBefore || message.includes(STARTED_BY_BOT);

export const firstMessageError = () =>
  new ApiError(
    409,
    "FIRST_MESSAGE",
    "The newest message is already the first in this chat: answer it here",
  );

export const messageWithFileError = () =>
  new ApiError(
    409,
    "MESSAGE_WITH_FILE",
    "The newest message has an image, which can't go along to a new chat: answer it here",
  );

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
  {
    at,
    by,
    reason,
    lastMessage,
  }: Pick<ChatClear, "at" | "by" | "reason" | "lastMessage">,
  pendingWakeup: string | undefined,
) {
  const parts = [
    ...(by === "idle"
      ? [
          `[ADM] This chat is new: ADM emptied the previous one, ${wallClock(at)}, because it had been idle. Your files, loops and goals are as they were.`,
        ]
      : []),
    ...(by === "bot"
      ? [
          `${STARTED_BY_BOT}${wallClock(at)}: ${reason}. Your files, loops and goals are as they were.`,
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
