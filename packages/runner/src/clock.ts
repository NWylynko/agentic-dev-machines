// A bot knows the time and the user's timezone (ADM-116): without them it
// guessed when "the limit resets at 9:30pm" is, and scheduled too early.
import type { Message } from "@earendil-works/pi-ai";
import {
  GenerationTask,
  defineExtension,
  hook,
} from "@earendil-works/pi-durable";

/** The workspace's timezone: the Pod's TZ, from adm setup; UTC without one. */
export const workspaceTimeZone = () =>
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

const minuteMs = 60_000;

/** `at` on the wall clock of `timeZone`, as if that clock showed UTC. */
function localTime(at: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, Number(value)]),
  );
  return Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
  );
}

/**
 * The first moment after `after` at which the clock shows `time` (`HH:MM`).
 * Once a day, also when the clock changes: a time that it skips runs at the
 * first minute after the gap, one that it shows twice runs the first time.
 */
export function nextDaily(
  time: string,
  after: number,
  timeZone = workspaceTimeZone(),
) {
  const [hour, minute] = time.split(":").map(Number);
  const today = new Date(localTime(after, timeZone));
  for (let day = 0; ; day++) {
    const wanted = Date.UTC(
      today.getUTCFullYear(),
      today.getUTCMonth(),
      today.getUTCDate() + day,
      hour,
      minute,
    );
    // The zone's offset a day earlier and a day later: the earlier of the two
    // moments they give is never too late, and right but on a change.
    const aDay = 24 * 60 * minuteMs;
    let at = Math.min(
      ...[wanted - aDay, wanted + aDay].map(
        (near) => wanted - (localTime(near, timeZone) - near),
      ),
    );
    while (localTime(at, timeZone) < wanted) at += minuteMs;
    if (at > after) return at;
  }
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
