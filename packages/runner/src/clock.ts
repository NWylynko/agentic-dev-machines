// A bot knows the time and the user's timezone (ADM-116): without them it
// guessed when "the limit resets at 9:30pm" is, and scheduled too early.
import type { Message } from "@earendil-works/pi-ai";
import {
  GenerationTask,
  defineExtension,
  hook,
} from "@earendil-works/pi-durable";

/** The workspace's timezone: the Pod's TZ, from adm setup; UTC without one. */
const workspaceTimeZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone;

/** `at` on the wall clock of `timeZone`, e.g. `Tue 2026-11-17 21:17 America/Toronto (UTC-05:00)`. */
export function wallClock(at: number, timeZone = workspaceTimeZone()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  // "GMT-05:00", or a bare "GMT" at UTC.
  const offset = parts.timeZoneName!.slice("GMT".length) || "+00:00";
  return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${timeZone} (UTC${offset})`;
}

const guidance =
  'Clock times the user gives are in this timezone. A time they name ("at 9:30pm") wins over a vague one ("in a couple of minutes"). In a long turn, run `date` for the time now.';

/** A Claude bot's note, given with each prompt by image/adm-claude-notes. */
export const clockNote = () =>
  `It is now ${wallClock(Date.now())}. ${guidance}`;

const messageTimePrefix = "[Time of this message: ";

export const isMessageTime = (text: string) =>
  text.startsWith(messageTimePrefix);

/**
 * Each user message with the time it reached the conversation after it. The
 * time is the message's own, not the request's, so earlier messages read the
 * same in every request and the provider's prompt cache keeps matching.
 */
export function withMessageTimes(messages: readonly Message[]): Message[] {
  return messages.map((message) =>
    message.role === "user"
      ? {
          ...message,
          content: [
            ...(typeof message.content === "string"
              ? [{ type: "text" as const, text: message.content }]
              : message.content),
            {
              type: "text" as const,
              text: `${messageTimePrefix}${wallClock(message.timestamp)}]`,
            },
          ],
        }
      : message,
  );
}

/** A Pi bot's clock. Only the model sees the times; the history has none. */
export const clockExtension = defineExtension({
  name: "clock",
  sections: [
    {
      key: "clock",
      render: () =>
        `Every message ends with the time it arrived, in the timezone ${workspaceTimeZone()}. ${guidance}`,
    },
  ],
  hooks: [
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => ({
        messages: withMessageTimes(messages),
      }),
    }),
  ],
});
