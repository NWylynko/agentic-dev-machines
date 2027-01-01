import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type Conversation,
  type ConversationId,
  type TaskRuntime,
  type Tx,
} from "@earendil-works/pi-durable";
import { nextDaily, wallClock } from "./clock.ts";
import { admDocCheckpointWhen, ApiError } from "./types.ts";

/** Shortest recurrence the runner will admit. Terminal commands already speak in whole seconds. */
export const minimumLoopIntervalMs = 1000;
export const maximumLoopIntervalMs = 366 * 24 * 60 * 60 * 1000;

export type GoalRecord = {
  id: string;
  description: string;
  status: "active" | "completed" | "cancelled";
  createdAt: number;
};

export type LoopRecord = {
  id: string;
  prompt: string;
  /** Either every so often, or `daily` at a time of day (ADM-202). */
  intervalMs?: number;
  /** `HH:MM` on the workspace's clock. */
  daily?: string;
  /** A bot's loop: each run starts in an empty chat. */
  newChat?: boolean;
  /**
   * The bot asked for a new chat (ADM-211, `clearChat`): one run, as soon as
   * its turn is over, of the message that goes along, or of none.
   */
  once?: { reason: string; cleared?: boolean };
  nextAt: number;
  /** When its prompt was last delivered. */
  lastAt?: number;
  /** Why its last run was not delivered. */
  error?: string;
  status: "active" | "cancelled";
  generation?: number;
  taskStatus?: "running" | "stopped";
  /** Set before the prompt is admitted so a crash still delivers this occurrence exactly once. */
  pendingRequestId: string;
};

/**
 * A bot's one pending check-in (TASK-225): the model picks the delay each turn
 * with scheduleWakeup, like Claude Code's dynamic /loop. Fires once; a new one
 * replaces it, and not re-arming ends the loop.
 */
export type WakeupRecord = {
  id: string;
  prompt: string;
  reason: string;
  at: number;
  /** Who gets the prompt: this conversation's Pi agent, or the bot's Claude Code. */
  target: "pi" | "claude";
  /** failed: delivery was refused; kept, with error, until replaced or stopped. */
  status: "pending" | "failed";
  error?: string;
  /** Set before delivery so a crash repeats the same request id. */
  pendingRequestId: string;
};

/** Claude Code's ScheduleWakeup bounds: every wake stays inside the prompt-cache lifetime. */
export const minimumWakeupDelaySeconds = 60;
export const maximumWakeupDelaySeconds = 3600;

export type ScheduleState = {
  goals: GoalRecord[];
  loops: LoopRecord[];
  wakeup?: WakeupRecord | null;
};

type ScheduleReceipts = {
  requests: { id: string; fingerprint: string; result: string }[];
};

type LoopInput = { loopId: string; generation?: number };
type LoopState =
  | { phase: "wait" }
  | { phase: "arm"; scheduledAt: number }
  | { phase: "deliver"; scheduledAt: number; requestId: string };
type LoopResult = { scheduledAt: number };

const Schedule = defineDoc<ScheduleState>({
  kind: "adm.schedule",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ goals: [], loops: [] }),
});

const ScheduleRequests = defineDoc<ScheduleReceipts>({
  kind: "adm.schedule-requests",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ requests: [] }),
});

async function commitRequest<T>(
  conversation: Conversation,
  action: "goal" | "loop" | "wakeup",
  requestId: string | undefined,
  input: unknown,
  mutate: (tx: Tx) => Promise<T>,
) {
  if (requestId === undefined) return conversation.commit(mutate, context);
  if (!requestId.trim() || requestId.length > 512)
    throw new ApiError(
      400,
      "INVALID_REQUEST_ID",
      "requestId must be a nonempty string up to 512 characters",
    );
  const fingerprint = JSON.stringify([action, input]);
  return conversation.commit(async (tx) => {
    const receipts = await tx.doc(ScheduleRequests, conversation.id);
    const previous = receipts.requests.find((item) => item.id === requestId);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new ApiError(
          409,
          "REQUEST_ID_REUSED",
          "requestId was already used with a different request",
        );
      return JSON.parse(previous.result) as T;
    }
    const result = await mutate(tx);
    receipts.requests.push({
      id: requestId,
      fingerprint,
      result: JSON.stringify(result),
    });
    return result;
  }, context);
}

/** A Durable document holds JSON: a field that is gone is left out. */
const stored = (loop: LoopRecord) =>
  Object.fromEntries(
    Object.entries(loop).filter(([, value]) => value !== undefined),
  ) as LoopRecord;

/**
 * This run was handed over, or failed. A Pi bot's is noted in the commit that
 * submits its prompt: a runner killed between the two would start another
 * clean chat for the same run.
 */
export function loopRunOver(
  doc: ScheduleState,
  loopId: string,
  requestId: string,
  now: number,
  error?: string,
) {
  const once = doc.loops.findIndex(
    (loop) =>
      loop.id === loopId && loop.once && loop.pendingRequestId === requestId,
  );
  if (once >= 0) {
    doc.loops.splice(once, 1);
    return;
  }
  replaceLoop(doc.loops, loopId, (item) =>
    item.pendingRequestId === requestId
      ? stored({
          ...item,
          pendingRequestId: "",
          error,
          ...(error ? {} : { lastAt: now }),
          // It may have waited past later runs: they were this one.
          ...(item.nextAt > now ? {} : { nextAt: nextRun(item, now) }),
        })
      : item,
  );
}

/** One run however many were missed: always the next one from `after`. */
const nextRun = (
  { daily, intervalMs }: Pick<LoopRecord, "daily" | "intervalMs">,
  after: number,
) => (daily ? nextDaily(daily, after) : after + (intervalMs ?? 0));

function requestIdFor(loopId: string, scheduledAt: number) {
  return `loop:${loopId}:${scheduledAt}`;
}

function scheduledAtFrom(requestId: string) {
  const value = Number(requestId.slice(requestId.lastIndexOf(":") + 1));
  if (!Number.isFinite(value))
    throw new Error(`Invalid loop delivery ${requestId}`);
  return value;
}

function replaceLoop(
  loops: LoopRecord[],
  loopId: string,
  update: (loop: LoopRecord) => LoopRecord,
) {
  const index = loops.findIndex((loop) => loop.id === loopId);
  if (index < 0) return;
  const current = loops[index];
  if (!current) return;
  loops[index] = update(current);
}

async function readLoop(
  runtime: TaskRuntime<LoopInput, LoopState, LoopResult, object>,
  call: Context,
  loopId: string,
) {
  const schedule = await runtime.snapshot(
    Schedule,
    runtime.conversationId,
    call,
  );
  return schedule?.loops.find((loop) => loop.id === loopId);
}

function finish(scheduledAt: number) {
  return {
    status: "terminal" as const,
    outcome: { status: "completed" as const, result: { scheduledAt } },
  };
}

async function stopCancelledLoop(
  task: { input: LoopInput },
  runtime: TaskRuntime<LoopInput, LoopState, LoopResult, object>,
  call: Context,
  scheduledAt: number,
) {
  await runtime.commit(async (tx) => {
    const doc = await tx.doc(Schedule, runtime.conversationId);
    const current = doc.loops.find((loop) => loop.id === task.input.loopId);
    if (current && (current.generation ?? 1) === (task.input.generation ?? 1)) {
      if (current.status === "active")
        return {
          status: "running",
          checkpoint: { phase: "wait" },
        };
      replaceLoop(doc.loops, task.input.loopId, (loop) => ({
        ...loop,
        taskStatus: "stopped",
      }));
    }
    return finish(scheduledAt);
  }, call);
}

export type AdmitLoop = (
  loopId: string,
  requestId: string,
  generation: number,
  conversationId: ConversationId,
  call: Context,
) => Promise<void>;

function createLoopTask(admit: AdmitLoop) {
  return defineTask<LoopInput, LoopState, LoopResult>({
    name: "adm.loop",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      // Reruns from the top after every stored sleep, so a loop changed or
      // cancelled while this task slept is seen when it wakes.
      wait: async (task, runtime, call) => {
        const loop = await readLoop(runtime, call, task.input.loopId);
        if (!loop || (loop.generation ?? 1) !== (task.input.generation ?? 1)) {
          await runtime.commit(async () => finish(0), call);
          return;
        }
        if (loop.status !== "active") {
          await stopCancelledLoop(task, runtime, call, loop.nextAt);
          return;
        }
        if (loop.pendingRequestId) {
          await runtime.commit(
            async () => ({
              status: "running",
              checkpoint: {
                phase: "deliver",
                scheduledAt: scheduledAtFrom(loop.pendingRequestId),
                requestId: loop.pendingRequestId,
              },
            }),
            call,
          );
          return;
        }
        if (loop.nextAt > runtime.now()) {
          await runtime.sleepUntil(loop.nextAt, { phase: "wait" }, call);
          return;
        }
        await runtime.commit(
          async () => ({
            status: "running",
            checkpoint: { phase: "arm", scheduledAt: loop.nextAt },
          }),
          call,
        );
      },
      arm: async (task, runtime, call) => {
        const scheduledAt = task.state.checkpoint.scheduledAt;
        const requestId = requestIdFor(task.input.loopId, scheduledAt);
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(Schedule, runtime.conversationId);
          replaceLoop(doc.loops, task.input.loopId, (loop) => {
            if (
              loop.status !== "active" ||
              (loop.generation ?? 1) !== (task.input.generation ?? 1) ||
              loop.pendingRequestId ||
              loop.nextAt !== scheduledAt
            )
              return loop;
            const now = runtime.now();
            let nextAt = nextRun(loop, scheduledAt);
            if (!(nextAt > now)) nextAt = nextRun(loop, now);
            return { ...loop, nextAt, pendingRequestId: requestId };
          });
          return {
            status: "running",
            checkpoint: { phase: "deliver", scheduledAt, requestId },
          };
        }, call);
      },
      deliver: async (task, runtime, call) => {
        const { scheduledAt, requestId } = task.state.checkpoint;
        const loop = await readLoop(runtime, call, task.input.loopId);
        let error: string | undefined;
        if (
          loop?.status === "active" &&
          (loop.generation ?? 1) === (task.input.generation ?? 1) &&
          loop.pendingRequestId === requestId
        ) {
          // Admission is idempotent: a restarted phase repeats this request id instead of sending another prompt.
          // A throwing phase would fault this task and end the loop silently.
          try {
            await admit(
              loop.id,
              requestId,
              task.input.generation ?? 1,
              runtime.conversationId,
              call,
            );
          } catch (cause) {
            if (call.abortSignal?.aborted) throw cause;
            error = cause instanceof Error ? cause.message : String(cause);
          }
        }
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(Schedule, runtime.conversationId);
          const current = doc.loops.find(
            (item) => item.id === task.input.loopId,
          );
          loopRunOver(doc, task.input.loopId, requestId, runtime.now(), error);
          replaceLoop(doc.loops, task.input.loopId, (item) =>
            stored({
              ...item,
              ...(item.status === "cancelled" &&
              (item.generation ?? 1) === (task.input.generation ?? 1)
                ? { taskStatus: "stopped" }
                : {}),
            }),
          );
          if (
            !current ||
            current.status !== "active" ||
            (current.generation ?? 1) !== (task.input.generation ?? 1)
          )
            return finish(scheduledAt);
          return {
            status: "running",
            checkpoint: { phase: "wait" },
          };
        }, call);
      },
    },
    abort: async (task, runtime, call) => {
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(Schedule, runtime.conversationId);
        replaceLoop(doc.loops, task.input.loopId, (loop) =>
          (loop.generation ?? 1) === (task.input.generation ?? 1)
            ? {
                ...loop,
                status: "cancelled",
                taskStatus: "stopped",
                pendingRequestId: "",
              }
            : loop,
        );
        return {
          status: "terminal",
          outcome: { status: "aborted", reason: "cancelled" },
        };
      }, call);
    },
  });
}

type WakeupInput = { wakeupId: string };
type WakeupState = { phase: "wait" } | { phase: "deliver"; requestId: string };

export type AdmitWakeup = (
  wakeup: WakeupRecord,
  conversationId: ConversationId,
  call: Context,
) => Promise<void>;

async function readWakeup(
  runtime: TaskRuntime<WakeupInput, WakeupState, LoopResult, object>,
  call: Context,
) {
  const schedule = await runtime.snapshot(
    Schedule,
    runtime.conversationId,
    call,
  );
  return schedule?.wakeup ?? undefined;
}

function createWakeupTask(admitWakeup: AdmitWakeup) {
  return defineTask<WakeupInput, WakeupState, LoopResult>({
    name: "adm.wakeup",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      // Reruns after its stored sleep: a wakeup replaced or stopped meanwhile
      // has another id (or none), and this task just ends.
      wait: async (task, runtime, call) => {
        const wakeup = await readWakeup(runtime, call);
        if (
          !wakeup ||
          wakeup.id !== task.input.wakeupId ||
          wakeup.status !== "pending"
        ) {
          await runtime.commit(async () => finish(0), call);
          return;
        }
        if (!wakeup.pendingRequestId && wakeup.at > runtime.now()) {
          await runtime.sleepUntil(wakeup.at, { phase: "wait" }, call);
          return;
        }
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(Schedule, runtime.conversationId);
          const requestId = `wakeup:${task.input.wakeupId}`;
          if (doc.wakeup?.id === task.input.wakeupId)
            doc.wakeup = { ...doc.wakeup, pendingRequestId: requestId };
          return {
            status: "running",
            checkpoint: { phase: "deliver", requestId },
          };
        }, call);
      },
      deliver: async (task, runtime, call) => {
        const { requestId } = task.state.checkpoint;
        const wakeup = await readWakeup(runtime, call);
        let error: string | undefined;
        if (
          wakeup?.id === task.input.wakeupId &&
          wakeup.pendingRequestId === requestId
        ) {
          // A throwing phase would fault this task and lose the wakeup
          // silently: a refused delivery is kept as failed instead.
          try {
            await admitWakeup(wakeup, runtime.conversationId, call);
          } catch (cause) {
            // The runner is closing: the next one delivers it.
            if (call.abortSignal?.aborted) throw cause;
            error = cause instanceof Error ? cause.message : String(cause);
          }
        }
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(Schedule, runtime.conversationId);
          if (doc.wakeup?.id === task.input.wakeupId)
            doc.wakeup = error
              ? { ...doc.wakeup, status: "failed", error, pendingRequestId: "" }
              : null;
          return finish(wakeup?.at ?? 0);
        }, call);
      },
    },
    abort: async (_task, runtime, call) => {
      await runtime.commit(
        async () => ({
          status: "terminal",
          outcome: { status: "aborted", reason: "cancelled" },
        }),
        call,
      );
    },
  });
}

/**
 * Arms, replaces or stops the conversation's wakeup, for the model's
 * scheduleWakeup tool and the HTTP wakeup route alike. Returns the public
 * wakeup, or null once stopped.
 */
async function saveWakeup(
  tx: Tx,
  conversationId: ConversationId,
  input: Record<string, unknown>,
  id: string,
  wakeupTask: ReturnType<typeof createWakeupTask>,
) {
  const doc = await tx.doc(Schedule, conversationId);
  if (input.stop === true) {
    doc.wakeup = null;
    return null;
  }
  if (doc.wakeup?.id === id) return publicWakeup(doc.wakeup);
  const delaySeconds = input.delaySeconds;
  if (
    typeof delaySeconds !== "number" ||
    !Number.isSafeInteger(delaySeconds) ||
    delaySeconds < minimumWakeupDelaySeconds ||
    delaySeconds > maximumWakeupDelaySeconds
  )
    throw new ApiError(
      400,
      "INVALID_WAKEUP",
      `delaySeconds must be a whole number of seconds from ${minimumWakeupDelaySeconds} to ${maximumWakeupDelaySeconds}`,
    );
  if (
    input.at !== undefined &&
    (typeof input.at !== "number" || !Number.isSafeInteger(input.at))
  )
    throw new ApiError(
      400,
      "INVALID_WAKEUP",
      "at must be a safe integer timestamp",
    );
  const target = input.target ?? "pi";
  if (target !== "pi" && target !== "claude")
    throw new ApiError(400, "INVALID_WAKEUP", "target must be pi or claude");
  const wakeup: WakeupRecord = {
    id,
    prompt: text(input.prompt, "prompt", "INVALID_WAKEUP"),
    reason: text(input.reason, "reason", "INVALID_WAKEUP"),
    at:
      typeof input.at === "number"
        ? input.at
        : Date.now() + delaySeconds * 1000,
    target,
    status: "pending",
    pendingRequestId: "",
  };
  doc.wakeup = wakeup;
  await tx.createTask(
    wakeupTask,
    { wakeupId: id },
    { ownership: { kind: "conversation" }, conversationId, background: true },
  );
  return publicWakeup(wakeup);
}

function publicWakeup(wakeup: WakeupRecord) {
  return {
    id: wakeup.id,
    prompt: wakeup.prompt,
    reason: wakeup.reason,
    at: wakeup.at,
    target: wakeup.target,
    status: wakeup.status,
    ...(wakeup.error === undefined ? {} : { error: wakeup.error }),
  };
}

export async function applyWakeup(
  conversation: Conversation,
  input: unknown,
  wakeupTask: ReturnType<typeof createWakeupTask>,
  requestId?: string,
) {
  const body = objectBody(input, "INVALID_WAKEUP");
  const id = randomUUID();
  return commitRequest(conversation, "wakeup", requestId, input, (tx) =>
    saveWakeup(tx, conversation.id, body, id, wakeupTask),
  );
}

async function insertGoal(
  tx: Tx,
  conversationId: ConversationId,
  description: string,
) {
  const doc = await tx.doc(Schedule, conversationId);
  const goal: GoalRecord = {
    id: randomUUID(),
    description,
    status: "active",
    createdAt: Date.now(),
  };
  doc.goals.push(goal);
  return goal;
}

function text(value: unknown, field: string, code: string) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    value.length > 100_000
  )
    throw new ApiError(400, code, `${field} must be a nonempty string`);
  return value.trim();
}

function objectBody(input: unknown, code: string) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ApiError(400, code, "JSON object required");
  return input as Record<string, unknown>;
}

function publicLoop(loop: LoopRecord) {
  return {
    id: loop.id,
    prompt: loop.prompt,
    intervalMs: loop.intervalMs,
    daily: loop.daily,
    newChat: loop.newChat,
    ...(loop.once ? { once: true } : {}),
    nextAt: loop.nextAt,
    lastAt: loop.lastAt,
    status: loop.status,
    error: loop.error,
  };
}

/** What the model reads: its loops with times on the user's clock. */
export const loopForModel = (loop: ReturnType<typeof publicLoop>) => ({
  ...loop,
  ...(loop.status === "active" ? { nextRun: wallClock(loop.nextAt) } : {}),
  ...(loop.lastAt ? { lastRun: wallClock(loop.lastAt) } : {}),
});

export function publicSchedule(state: ScheduleState | undefined) {
  return {
    goals: (state?.goals ?? []).map((goal) => ({
      id: goal.id,
      description: goal.description,
      status: goal.status,
      createdAt: goal.createdAt,
    })),
    loops: (state?.loops ?? []).map(publicLoop),
    wakeup: state?.wakeup ? publicWakeup(state.wakeup) : null,
  };
}

export const scheduleDocument = Schedule;

/**
 * For the first input of a bot's new conversation, which knows nothing of a
 * wakeup set before it (ADM-185): the next scheduleWakeup replaces that one,
 * and its prompt often holds everything the bot was doing. Not for the wakeup
 * that is itself this input.
 */
export function pendingWakeupNote(
  wakeup: WakeupRecord | null | undefined,
  requestId: string | undefined,
) {
  if (wakeup?.status !== "pending" || wakeup.pendingRequestId === requestId)
    return undefined;
  return `[ADM] You set a wakeup before this conversation started, and it is still pending, for ${wallClock(wakeup.at)}. A new wakeup replaces it, so take over what you still need from its prompt:\n\n${wakeup.prompt}`;
}

const KEPT_STOPPED_LOOPS = 20;

/**
 * Moves a bot's active goals, loops and pending wakeup from one conversation
 * to another, whenever its active one changes: they are the bot's, not the
 * chat's (TASK-149, ADM-202). In the commit that creates a new one. Each moved loop
 * and the wakeup get a task in the new conversation, keeping their
 * pendingRequestId, so an occurrence that was being delivered is delivered
 * there. The old conversation's tasks find their record gone when they wake
 * and end without firing.
 */
export async function carrySchedule(
  tx: Tx,
  from: ConversationId,
  to: ConversationId,
  loopTask: ReturnType<typeof createLoopTask>,
  wakeupTask: ReturnType<typeof createWakeupTask>,
) {
  const source = await tx.doc(Schedule, from);
  const target = await tx.doc(Schedule, to);
  const options = {
    ownership: { kind: "conversation" as const },
    conversationId: to,
    background: true,
  };
  for (const goal of source.goals.filter((item) => item.status === "active"))
    target.goals.push({ ...goal });
  source.goals = source.goals.filter((item) => item.status !== "active");
  for (const loop of source.loops.filter((item) => item.status === "active")) {
    target.loops.push({ ...loop, taskStatus: "running" });
    await tx.createTask(
      loopTask,
      { loopId: loop.id, generation: loop.generation ?? 1 },
      options,
    );
  }
  // A stopped loop can be resumed, so it moves too, but not every one ever made.
  for (const loop of source.loops
    .filter((item) => item.status !== "active")
    .slice(-KEPT_STOPPED_LOOPS))
    target.loops.push({ ...loop, taskStatus: "stopped", pendingRequestId: "" });
  source.loops = [];
  if (source.wakeup?.status === "pending") {
    target.wakeup = { ...source.wakeup };
    source.wakeup = null;
    await tx.createTask(wakeupTask, { wakeupId: target.wakeup.id }, options);
  }
}

/**
 * Pacing guidance for the model, adapted from Claude Code's ScheduleWakeup
 * (dynamic /loop). Shared with the bot MCP server's scheduleWakeup. A bot
 * without control (ADM-378) has no agents to wait for.
 */
export const scheduleWakeupDescription = (
  noControl = false,
) => `Schedule when you next wake up and keep working on your own, picking the delay yourself. Use it when work is ongoing (watching ${noControl ? "a page" : "agents"}, a queue, a deploy) instead of stopping and waiting to be asked.

At the end of a turn, decide whether another check is worth it. If so, call this with:
- delaySeconds (${minimumWakeupDelaySeconds}-${maximumWakeupDelaySeconds}): match how fast what you are waiting on actually changes. A CI run that takes ~8 minutes deserves one ~480 s check, not eight 60 s ones. With nothing specific to watch, wait 1200-1800 s. Quiet: wait longer. Lots in flight: wait shorter.${noControl ? "" : " Agents you manage already wake you the moment they report (messageManager), so when you wait on them, the wakeup is only a fallback: lean 1200-1800 s."}
- reason: one short sentence on why that delay. It is shown to the user.
- prompt: what to do when you wake, written so it stands on its own: it may open a new conversation with none of this one's history (when the prompt cache has expired by then), so name the ${noControl ? "files, pages" : "tickets, PRs, agents"} and next step it needs.

There is one pending wakeup: calling again replaces it. Re-arming is a per-turn choice, not a default: when the work is done, or further checks can't make progress, don't re-arm, or call with stop: true to cancel a pending one. The wakeup survives restarts.`;

export async function applyGoal(
  conversation: Conversation,
  input: unknown,
  requestId?: string,
) {
  const body = objectBody(input, "INVALID_GOAL");
  if (body.id === undefined) {
    const description = text(body.description, "description", "INVALID_GOAL");
    return commitRequest(conversation, "goal", requestId, input, (tx) =>
      insertGoal(tx, conversation.id, description),
    );
  }
  if (typeof body.id !== "string" || body.id === "")
    throw new ApiError(400, "INVALID_GOAL", "Goal id must be a string");
  const description =
    body.description === undefined
      ? undefined
      : text(body.description, "description", "INVALID_GOAL");
  const status = body.status === undefined ? undefined : body.status;
  if (
    status !== undefined &&
    status !== "active" &&
    status !== "completed" &&
    status !== "cancelled"
  )
    throw new ApiError(
      400,
      "INVALID_GOAL",
      "Goal status must be active, completed, or cancelled",
    );
  return commitRequest(conversation, "goal", requestId, input, async (tx) => {
    const doc = await tx.doc(Schedule, conversation.id);
    const current = doc.goals.find((goal) => goal.id === body.id);
    if (!current) throw new ApiError(404, "GOAL_NOT_FOUND", "Goal not found");
    const index = doc.goals.findIndex((goal) => goal.id === body.id);
    const next: GoalRecord = {
      ...current,
      ...(description === undefined ? {} : { description }),
      ...(status === undefined ? {} : { status }),
    };
    doc.goals[index] = next;
    return next;
  });
}

export async function applyLoop(
  conversation: Conversation,
  input: unknown,
  loopTask: ReturnType<typeof createLoopTask>,
  isBot: boolean,
  requestId?: string,
) {
  const body = objectBody(input, "INVALID_LOOP");
  const newId = randomUUID();
  return commitRequest(conversation, "loop", requestId, input, (tx) =>
    saveLoop(tx, conversation.id, body, newId, loopTask, isBot),
  );
}

const invalidLoop = (message: string) =>
  new ApiError(400, "INVALID_LOOP", message);

function checkLoopFields(body: Record<string, unknown>, isBot: boolean) {
  const { id, intervalMs, daily, newChat, nextAt, status, run } = body;
  if (id !== undefined && (typeof id !== "string" || id === ""))
    throw invalidLoop("Loop id must be a string");
  if (
    intervalMs !== undefined &&
    (!Number.isSafeInteger(intervalMs) ||
      (intervalMs as number) < minimumLoopIntervalMs ||
      (intervalMs as number) > maximumLoopIntervalMs)
  )
    throw invalidLoop(
      `intervalMs must be an integer number of milliseconds from ${minimumLoopIntervalMs} through one year`,
    );
  if (
    daily !== undefined &&
    (typeof daily !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(daily))
  )
    throw invalidLoop("daily must be a time of day as HH:MM, such as 07:00");
  if (intervalMs !== undefined && daily !== undefined)
    throw invalidLoop("A loop runs either every intervalMs or daily, not both");
  if (nextAt !== undefined && !Number.isSafeInteger(nextAt))
    throw invalidLoop("nextAt must be a safe integer timestamp");
  for (const [name, value] of Object.entries({ newChat, run }))
    if (value !== undefined && typeof value !== "boolean")
      throw invalidLoop(`${name} must be true or false`);
  if (newChat && !isBot)
    throw invalidLoop("newChat is for bots: a coding agent keeps its chat");
  if (status !== undefined && status !== "active" && status !== "cancelled")
    throw invalidLoop("Loop status must be active or cancelled");
  return {
    ...(body.prompt === undefined
      ? {}
      : { prompt: text(body.prompt, "prompt", "INVALID_LOOP") }),
    // The one replaces the other.
    ...(intervalMs === undefined
      ? {}
      : { intervalMs: intervalMs as number, daily: undefined }),
    ...(daily === undefined
      ? {}
      : { daily: daily as string, intervalMs: undefined }),
    ...(newChat === undefined ? {} : { newChat: newChat as boolean }),
    ...(nextAt === undefined ? {} : { nextAt: nextAt as number }),
    ...(status === undefined ? {} : { status: status as LoopRecord["status"] }),
  };
}

/**
 * Makes a loop, or changes, stops, resumes or runs the one with `id`: for the
 * HTTP route and the model's saveLoop tool alike.
 */
export async function saveLoop(
  tx: Tx,
  conversationId: ConversationId,
  body: Record<string, unknown>,
  newId: string,
  loopTask: ReturnType<typeof createLoopTask>,
  isBot: boolean,
) {
  const doc = await tx.doc(Schedule, conversationId);
  const fields = checkLoopFields(body, isBot);
  const now = Date.now();
  const id = (body.id as string | undefined) ?? newId;
  const index = doc.loops.findIndex((loop) => loop.id === id);
  const current = doc.loops[index];
  // The tool call that made it, replayed.
  if (current && body.id === undefined) return publicLoop(current);
  if (current?.once) {
    if (fields.status !== "cancelled")
      throw invalidLoop("A new chat that was asked for can only be cancelled");
    doc.loops.splice(index, 1);
    return publicLoop({ ...current, status: "cancelled" });
  }
  if (!current) {
    if (body.id !== undefined)
      throw new ApiError(404, "LOOP_NOT_FOUND", "Loop not found");
    if (body.run || fields.status === "cancelled")
      throw invalidLoop("Stopping or running a loop needs its id");
    if (!fields.prompt || !(fields.intervalMs || fields.daily))
      throw invalidLoop(
        "A new loop needs a prompt, and intervalMs or daily for when it runs",
      );
  }
  const status = fields.status ?? current?.status ?? "active";
  const running = current?.status === "active";
  if (body.run && status !== "active")
    throw new ApiError(
      409,
      "LOOP_STOPPED",
      "The loop is stopped: resume it before you run it",
    );
  const retimed = ["intervalMs", "daily", "nextAt"].some(
    (key) => key in fields,
  );
  const due = { ...current, ...fields } as LoopRecord;
  const nextAt =
    fields.nextAt ??
    // A run missed while the loop was stopped is not made up for.
    (!current || retimed || (!running && !(current.nextAt > now))
      ? nextRun(due, now)
      : current.nextAt);
  // A sleeping task sees a change only when it wakes, so a new one takes over
  // and the old one, of an earlier generation, ends by itself.
  const replaced = !current || retimed || body.run === true;
  const starts =
    status === "active" && (replaced || current.taskStatus === "stopped");
  const generation =
    (current?.generation ?? 0) + (starts || replaced || !current ? 1 : 0) || 1;
  const next: LoopRecord = stored({
    ...due,
    id,
    nextAt,
    status,
    generation,
    taskStatus: starts
      ? "running"
      : replaced
        ? "stopped"
        : (current.taskStatus ?? "running"),
    // Stopping drops a run that waits, so that resuming never starts it.
    pendingRequestId:
      status === "cancelled"
        ? ""
        : current?.pendingRequestId || (body.run ? requestIdFor(id, now) : ""),
  });
  if (current) doc.loops[index] = next;
  else doc.loops.push(next);
  if (starts)
    await tx.createTask(
      loopTask,
      { loopId: id, generation },
      { ownership: { kind: "conversation" }, conversationId, background: true },
    );
  return publicLoop(next);
}

/**
 * Removes a loop for good (ADM-387); stopping one keeps it. Its task finds it
 * gone when it wakes, and ends. Returns whether there was one.
 */
export function dropLoop(doc: ScheduleState, loopId: string) {
  const index = doc.loops.findIndex((loop) => loop.id === loopId);
  if (index >= 0) doc.loops.splice(index, 1);
  return index >= 0;
}

/** The one new chat a bot can have asked for; asking again replaces it. */
export const CLEAR_CHAT_LOOP = "clear-chat";

/** Asks for a new chat once this turn is over, with `message` first in it. */
export async function askNewChat(
  tx: Tx,
  conversationId: ConversationId,
  reason: string,
  message: string,
  loopTask: ReturnType<typeof createLoopTask>,
) {
  const doc = await tx.doc(Schedule, conversationId);
  const index = doc.loops.findIndex((loop) => loop.id === CLEAR_CHAT_LOOP);
  const generation = (doc.loops[index]?.generation ?? 0) + 1;
  if (index >= 0) doc.loops.splice(index, 1);
  doc.loops.push({
    id: CLEAR_CHAT_LOOP,
    prompt: message,
    newChat: true,
    once: { reason },
    nextAt: Date.now(),
    status: "active",
    generation,
    taskStatus: "running",
    pendingRequestId: "",
  });
  await tx.createTask(
    loopTask,
    { loopId: CLEAR_CHAT_LOOP, generation },
    { ownership: { kind: "conversation" }, conversationId, background: true },
  );
}

export function checkClearChat(input: unknown) {
  const body = objectBody(input, "INVALID_CLEAR");
  const reason = text(body.reason, "reason", "INVALID_CLEAR")
    .replace(/\s+/g, " ")
    .trim();
  if (body.continueWith !== "message" && body.continueWith !== "nothing")
    throw new ApiError(
      400,
      "INVALID_CLEAR",
      'continueWith must be "message" or "nothing"',
    );
  return {
    reason: [...reason].slice(0, 300).join(""),
    withMessage: body.continueWith === "message",
  };
}

export const clearChatAnswer = (withMessage: boolean) =>
  withMessage
    ? "Your chat is emptied once this turn, and anything queued behind it, is over. The newest message then comes first in the new chat, word for word. End your turn now, without answering that message here."
    : "Your chat is emptied once this turn, and anything queued behind it, is over. End your turn now.";

/** Shared with the bot MCP server's clearChat. */
export const clearChatDescription = `Start a new, empty chat for yourself once this turn is over. A long chat makes every message cost more and mixes old context into new work, so do it between unrelated jobs.
- When the newest message starts a job that has nothing to do with this chat: call this first, with continueWith "message", and end your turn. That message comes first in the new chat and you answer it there.
- When a job is finished and nothing is open: continueWith "nothing".
- Not for a follow-up, not in the middle of a job, and not while you wait for an answer or a report that you could only understand with this chat.
The new chat knows nothing of this one. First write down what must survive: in a file, or on the ticket. Files, loops, goals and a pending wakeup stay. reason: one short line that the user sees.`;

export const clearChatParameters = {
  reason: str({ minLength: 1, maxLength: 300 }),
  continueWith: oneOf(["message", "nothing"]),
};

/** Shared with the bot MCP server's saveLoop. */
export const saveLoopDescription = `Repeat a prompt to yourself at fixed times, durably; for one next check that you time yourself, use scheduleWakeup instead. Call it with nothing to list your loops.
- To make one, pass prompt and either daily, a time of day as HH:MM on the user's clock, or intervalMs. nextAt, in Unix milliseconds, moves the first run.
- newChat: true gives each run an empty chat, for a job that needs nothing from the last run. The prompt must then stand on its own; your files stay.
- To change one, pass its id with what changes; status cancelled stops it and active resumes it; run: true runs it now as well. Without an id you always make a new loop.
A run that comes due while you work or wait for an answer waits until you are done. Runs missed while you were stopped count as one.`;

export const saveLoopParameters = {
  prompt: opt(str({ minLength: 1, maxLength: 100000 })),
  daily: opt(str({ minLength: 5, maxLength: 5 })),
  intervalMs: opt(
    int({ minimum: minimumLoopIntervalMs, maximum: maximumLoopIntervalMs }),
  ),
  newChat: opt(bool()),
  id: opt(str({ minLength: 1 })),
  status: opt(oneOf(["active", "cancelled"])),
  run: opt(bool()),
  nextAt: opt(
    int({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
  ),
};

export function createScheduleExtension(
  isBot: boolean,
  noControl: boolean,
  admit: AdmitLoop,
  admitWakeup: AdmitWakeup,
  /** The message that a new chat starts with (ADM-211). */
  newestMessage: () => Promise<string>,
) {
  const LoopTask = createLoopTask(admit);
  const WakeupTask = createWakeupTask(admitWakeup);
  const extension = defineExtension({
    name: "adm-schedule",
    tasks: [LoopTask, WakeupTask],
    tools: [
      ...(isBot
        ? [
            defineTool({
              name: "clearChat",
              description: clearChatDescription,
              parameters: obj(clearChatParameters),
              replay: "safe",
              execute: async (args, api, call) => {
                const { reason, withMessage } = checkClearChat(args);
                const message = withMessage ? await newestMessage() : "";
                await api.commit(
                  (tx) =>
                    askNewChat(
                      tx,
                      api.conversationId,
                      reason,
                      message,
                      LoopTask,
                    ),
                  call,
                );
                return {
                  output: [
                    { type: "text", text: clearChatAnswer(withMessage) },
                  ],
                };
              },
            }),
          ]
        : []),
      defineTool({
        name: "scheduleWakeup",
        description: scheduleWakeupDescription(noControl),
        parameters: obj({
          delaySeconds: opt(
            int({
              minimum: minimumWakeupDelaySeconds,
              maximum: maximumWakeupDelaySeconds,
            }),
          ),
          reason: opt(str({ minLength: 1, maxLength: 1000 })),
          prompt: opt(str({ minLength: 1, maxLength: 100000 })),
          stop: opt(bool()),
        }),
        replay: "safe",
        execute: async (args, api, call) => {
          const id = await api.memo("wakeup-id", randomUUID(), call);
          const wakeup = await api.commit(
            (tx) =>
              saveWakeup(
                tx,
                api.conversationId,
                args.stop === true ? { stop: true } : { ...args, target: "pi" },
                id,
                WakeupTask,
              ),
            call,
          );
          return {
            output: [
              {
                type: "text",
                text: wakeup
                  ? JSON.stringify({
                      ...wakeup,
                      scheduledFor: new Date(wakeup.at).toISOString(),
                    })
                  : "Stopped: no wakeup is pending.",
              },
            ],
          };
        },
      }),
      defineTool({
        name: "saveGoal",
        description:
          "Create or update a durable goal for this session. Pass an id to revise it.",
        parameters: obj({
          description: str({ minLength: 1, maxLength: 100000 }),
          id: opt(str()),
          status: opt(oneOf(["active", "completed", "cancelled"])),
        }),
        replay: "safe",
        execute: async (args, api, call) => {
          const saved = await api.memo("goal", args.id ?? randomUUID(), call);
          const goal = await api.commit(async (tx) => {
            const doc = await tx.doc(Schedule, api.conversationId);
            const index = doc.goals.findIndex((item) => item.id === saved);
            if (index < 0) {
              const created: GoalRecord = {
                id: saved,
                description: args.description,
                status: args.status ?? "active",
                createdAt: Date.now(),
              };
              doc.goals.push(created);
              return created;
            }
            const next: GoalRecord = {
              ...doc.goals[index]!,
              description: args.description,
              ...(args.status ? { status: args.status } : {}),
            };
            doc.goals[index] = next;
            return next;
          }, call);
          return { output: [{ type: "text", text: JSON.stringify(goal) }] };
        },
      }),
      defineTool({
        name: "saveLoop",
        description: saveLoopDescription,
        parameters: obj(saveLoopParameters),
        replay: "safe",
        execute: async (args, api, call) => {
          const newId = await api.memo("loop-id", randomUUID(), call);
          const answer = await api.commit(async (tx) => {
            if (!Object.keys(args).length)
              return publicSchedule(await tx.doc(Schedule, api.conversationId))
                .loops.filter((loop) => !loop.once)
                .map(loopForModel);
            return loopForModel(
              await saveLoop(
                tx,
                api.conversationId,
                args,
                newId,
                LoopTask,
                isBot,
              ),
            );
          }, call);
          return { output: [{ type: "text", text: JSON.stringify(answer) }] };
        },
      }),
    ],
  });
  return { extension, loopTask: LoopTask, wakeupTask: WakeupTask };
}
