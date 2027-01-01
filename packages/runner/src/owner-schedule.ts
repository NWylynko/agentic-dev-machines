// A bot's schedule as a service with the bot's key sees and changes it
// (ADM-387, src/bot_key_schedule.rs): its loops and pending wakeup, for Pi and
// Claude bots alike. There is no way here to make a loop or change a prompt.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, type Conversation } from "@earendil-works/pi-durable";
import { workspaceTimeZone } from "./clock.ts";
import {
  dropLoop,
  saveLoop,
  scheduleDocument,
  type ScheduleState,
} from "./schedule.ts";
import { admDocCheckpointWhen, ApiError } from "./types.ts";

/**
 * Every change that was done, written in the commit that did it. The bot's and
 * not the chat's: the schedule moves from chat to chat, and a request ID that
 * comes again must still be known there.
 */
const OwnerChanges = defineDoc<{
  changes: { requestId: string; change: string }[];
}>({
  kind: "adm.owner-schedule-changes",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "session",
  initial: () => ({ changes: [] }),
});

/** Without the bot's own clear of its chat (ADM-211), which is no schedule. */
function ownerTasks({ loops, wakeup }: ScheduleState) {
  return [
    ...loops
      .filter((loop) => !loop.once)
      .map((loop) => ({
        id: loop.id,
        kind: "loop",
        prompt: loop.prompt,
        daily: loop.daily ?? null,
        everySeconds: loop.intervalMs
          ? Math.max(1, Math.round(loop.intervalMs / 1000))
          : null,
        newChat: loop.newChat === true,
        state: loop.status === "active" ? "active" : "paused",
        lastRunFailed: loop.error !== undefined,
        nextAt: loop.status === "active" ? loop.nextAt : null,
        lastAt: loop.lastAt ?? null,
      })),
    ...(wakeup?.status === "pending"
      ? [
          {
            id: wakeup.id,
            kind: "wakeup",
            prompt: wakeup.prompt,
            daily: null,
            everySeconds: null,
            newChat: false,
            state: "active",
            lastRunFailed: false,
            nextAt: wakeup.at,
            lastAt: null,
          },
        ]
      : []),
  ];
}

export const ownerSchedule = (state: ScheduleState | undefined) => ({
  timezone: workspaceTimeZone(),
  tasks: state ? ownerTasks(state) : [],
});

/** The one change to a loop that an action stands for. */
function loopChange({ action, daily, everySeconds }: Record<string, unknown>) {
  switch (action) {
    case "pause":
      return { status: "cancelled" };
    case "resume":
      return { status: "active" };
    case "run":
      return { run: true };
    case "retime":
      return daily === undefined
        ? { intervalMs: Number(everySeconds) * 1000 }
        : { daily };
    default:
      throw new ApiError(400, "INVALID_CHANGE", "Unknown change");
  }
}

/** Does one change, once per `requestId`, and tells the task as it is then. */
export function changeOwnerSchedule(
  conversation: Conversation,
  input: Record<string, unknown>,
  loopTask: Parameters<typeof saveLoop>[4],
) {
  const { id, requestId, action } = input;
  if (typeof id !== "string")
    throw new ApiError(400, "INVALID_CHANGE", "A change needs a task's id");
  return conversation.commit(async (tx) => {
    const schedule = await tx.doc(scheduleDocument, conversation.id);
    const find = () => ownerTasks(schedule).find((task) => task.id === id);
    const task = find();
    if (action === "delete") {
      if (task?.kind === "loop") dropLoop(schedule, id);
      if (task?.kind === "wakeup") schedule.wakeup = null;
      return { deleted: true };
    }
    if (typeof requestId !== "string")
      throw new ApiError(400, "INVALID_CHANGE", "A change needs a requestId");
    const change = loopChange(input);
    const asked = JSON.stringify([id, change]);
    const { changes } = await tx.doc(OwnerChanges);
    const done = changes.find((item) => item.requestId === requestId);
    if (done && done.change !== asked)
      throw new ApiError(
        409,
        "REQUEST_ID_REUSED",
        "requestId was already used for a different change",
      );
    if (!task) throw new ApiError(404, "LOOP_NOT_FOUND", "Loop not found");
    if (task.kind === "wakeup")
      throw new ApiError(
        409,
        "TASK_IS_WAKEUP",
        "A wakeup can only be deleted, which stops it",
      );
    if (done) return { task };
    await saveLoop(tx, conversation.id, { id, ...change }, id, loopTask, true);
    changes.push({ requestId, change: asked });
    return { task: find() };
  }, context);
}
