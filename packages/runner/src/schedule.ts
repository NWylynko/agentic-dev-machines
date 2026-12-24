import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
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
import { wallClock } from "./clock.ts";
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
  intervalMs: number;
  nextAt: number;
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

type ScheduleState = {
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

function createLoopTask(
  admit: (
    prompt: string,
    requestId: string,
    loopId: string,
    generation: number,
    conversationId: ConversationId,
    call: Context,
  ) => Promise<boolean>,
) {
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
            let nextAt = scheduledAt + loop.intervalMs;
            if (!(nextAt > now)) nextAt = now + loop.intervalMs;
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
        if (
          loop?.status === "active" &&
          (loop.generation ?? 1) === (task.input.generation ?? 1) &&
          loop.pendingRequestId === requestId
        ) {
          // Admission is idempotent: a restarted phase repeats this request id instead of sending another prompt.
          await admit(
            loop.prompt,
            requestId,
            task.input.loopId,
            task.input.generation ?? 1,
            runtime.conversationId,
            call,
          );
        }
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(Schedule, runtime.conversationId);
          const current = doc.loops.find(
            (item) => item.id === task.input.loopId,
          );
          replaceLoop(doc.loops, task.input.loopId, (item) => ({
            ...item,
            ...(item.pendingRequestId === requestId
              ? { pendingRequestId: "" }
              : {}),
            ...(item.status === "cancelled" &&
            (item.generation ?? 1) === (task.input.generation ?? 1)
              ? { taskStatus: "stopped" }
              : {}),
          }));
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

async function insertLoop(
  tx: Tx,
  conversationId: ConversationId,
  input: { prompt: string; intervalMs: number; nextAt: number },
  loopTask: ReturnType<typeof createLoopTask>,
) {
  const doc = await tx.doc(Schedule, conversationId);
  const loop: LoopRecord = {
    id: randomUUID(),
    prompt: input.prompt,
    intervalMs: input.intervalMs,
    nextAt: input.nextAt,
    status: "active",
    generation: 1,
    taskStatus: "running",
    pendingRequestId: "",
  };
  doc.loops.push(loop);
  await tx.createTask(
    loopTask,
    { loopId: loop.id, generation: loop.generation },
    { ownership: { kind: "conversation" }, conversationId, background: true },
  );
  return loop;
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

export function publicSchedule(state: ScheduleState | undefined) {
  return {
    goals: (state?.goals ?? []).map((goal) => ({
      id: goal.id,
      description: goal.description,
      status: goal.status,
      createdAt: goal.createdAt,
    })),
    loops: (state?.loops ?? []).map((loop) => ({
      id: loop.id,
      prompt: loop.prompt,
      intervalMs: loop.intervalMs,
      nextAt: loop.nextAt,
      status: loop.status,
    })),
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

/**
 * Moves a bot's active goals, active loops and pending wakeup from one
 * conversation to another (TASK-149, a new conversation after its prompt
 * cache expired), in the commit that creates the new one. Each moved loop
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
  source.loops = source.loops.filter((item) => item.status !== "active");
  if (source.wakeup?.status === "pending") {
    target.wakeup = { ...source.wakeup };
    source.wakeup = null;
    await tx.createTask(wakeupTask, { wakeupId: target.wakeup.id }, options);
  }
}

/**
 * Pacing guidance for the model, adapted from Claude Code's ScheduleWakeup
 * (dynamic /loop). Shared with the bot MCP server's scheduleWakeup.
 */
export const scheduleWakeupDescription = `Schedule when you next wake up and keep working on your own, picking the delay yourself. Use it when work is ongoing (watching agents, a queue, a deploy) instead of stopping and waiting to be asked.

At the end of a turn, decide whether another check is worth it. If so, call this with:
- delaySeconds (${minimumWakeupDelaySeconds}-${maximumWakeupDelaySeconds}): match how fast what you are waiting on actually changes. A CI run that takes ~8 minutes deserves one ~480 s check, not eight 60 s ones. With nothing specific to watch, wait 1200-1800 s. Quiet: wait longer. Lots in flight: wait shorter. Agents you manage already wake you the moment they report (messageManager), so when you wait on them, the wakeup is only a fallback: lean 1200-1800 s.
- reason: one short sentence on why that delay. It is shown to the user.
- prompt: what to do when you wake, written so it stands on its own: it may open a new conversation with none of this one's history (when the prompt cache has expired by then), so name the tickets, PRs, agents and next step it needs.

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
  requestId?: string,
) {
  const body = objectBody(input, "INVALID_LOOP");
  if (body.id === undefined) {
    const prompt = text(body.prompt, "prompt", "INVALID_LOOP");
    if (
      typeof body.intervalMs !== "number" ||
      !Number.isSafeInteger(body.intervalMs) ||
      body.intervalMs < minimumLoopIntervalMs ||
      body.intervalMs > maximumLoopIntervalMs
    ) {
      throw new ApiError(
        400,
        "INVALID_LOOP",
        `intervalMs must be an integer number of milliseconds from ${minimumLoopIntervalMs} through one year`,
      );
    }
    if (
      body.nextAt !== undefined &&
      (typeof body.nextAt !== "number" || !Number.isSafeInteger(body.nextAt))
    )
      throw new ApiError(
        400,
        "INVALID_LOOP",
        "nextAt must be a safe integer timestamp",
      );
    const nextAt =
      typeof body.nextAt === "number"
        ? body.nextAt
        : Date.now() + body.intervalMs;
    return commitRequest(conversation, "loop", requestId, input, (tx) =>
      insertLoop(
        tx,
        conversation.id,
        {
          prompt,
          intervalMs: body.intervalMs as number,
          nextAt,
        },
        loopTask,
      ),
    );
  }
  if (typeof body.id !== "string" || body.id === "")
    throw new ApiError(400, "INVALID_LOOP", "Loop id must be a string");
  const status = body.status === undefined ? undefined : body.status;
  if (status !== undefined && status !== "active" && status !== "cancelled")
    throw new ApiError(
      400,
      "INVALID_LOOP",
      "Loop status must be active or cancelled",
    );
  const id = body.id;
  return commitRequest(conversation, "loop", requestId, input, (tx) =>
    updateLoopStatus(tx, conversation.id, id, status, loopTask),
  );
}

/**
 * Cancels or reactivates a loop by id, for the HTTP loop route and the
 * model's own saveLoop tool alike.
 */
async function updateLoopStatus(
  tx: Tx,
  conversationId: ConversationId,
  id: string,
  status: "active" | "cancelled" | undefined,
  loopTask: ReturnType<typeof createLoopTask>,
) {
  const doc = await tx.doc(Schedule, conversationId);
  const index = doc.loops.findIndex((loop) => loop.id === id);
  const current = doc.loops[index];
  if (!current) throw new ApiError(404, "LOOP_NOT_FOUND", "Loop not found");
  const reactivating = current.status === "cancelled" && status === "active";
  const restartTask = reactivating && current.taskStatus === "stopped";
  const generation = (current.generation ?? 1) + (restartTask ? 1 : 0);
  const next: LoopRecord = {
    ...current,
    generation,
    ...(restartTask ? { taskStatus: "running" as const } : {}),
    ...(status === undefined ? {} : { status }),
  };
  doc.loops[index] = next;
  if (restartTask)
    await tx.createTask(
      loopTask,
      { loopId: next.id, generation },
      {
        ownership: { kind: "conversation" },
        conversationId: conversationId,
        background: true,
      },
    );
  return {
    id: next.id,
    prompt: next.prompt,
    intervalMs: next.intervalMs,
    nextAt: next.nextAt,
    status: next.status,
  };
}

export function createScheduleExtension(
  admit: (
    prompt: string,
    requestId: string,
    loopId: string,
    generation: number,
    conversationId: ConversationId,
    call: Context,
  ) => Promise<boolean>,
  admitWakeup: AdmitWakeup,
) {
  const LoopTask = createLoopTask(admit);
  const WakeupTask = createWakeupTask(admitWakeup);
  const extension = defineExtension({
    name: "adm-schedule",
    tasks: [LoopTask, WakeupTask],
    tools: [
      defineTool({
        name: "scheduleWakeup",
        description: scheduleWakeupDescription,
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
        description:
          "Create durable recurring work, or stop it. To create, pass prompt and intervalMs: the prompt is delivered with a stable request id and the next trigger is saved before delivery. nextAt is the first trigger, in Unix milliseconds (UTC); without it that is one intervalMs from now. For a clock time, compute it in your shell, where date uses the user's timezone: date -d '21:30' +%s000. To cancel or resume a loop, pass its id with status cancelled or active, and nothing else; calling without id always creates a new loop.",
        parameters: obj({
          prompt: opt(str({ minLength: 1, maxLength: 100000 })),
          intervalMs: opt(
            int({
              minimum: minimumLoopIntervalMs,
              maximum: maximumLoopIntervalMs,
            }),
          ),
          id: opt(str({ minLength: 1 })),
          status: opt(oneOf(["active", "cancelled"])),
          nextAt: opt(
            int({
              minimum: Number.MIN_SAFE_INTEGER,
              maximum: Number.MAX_SAFE_INTEGER,
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api, call) => {
          if (args.id !== undefined) {
            if (args.status === undefined)
              throw new Error("Pass status cancelled or active with a loop id");
            if (
              args.prompt !== undefined ||
              args.intervalMs !== undefined ||
              args.nextAt !== undefined
            )
              throw new Error(
                "A loop id only changes its status; create a new loop to change its prompt or interval",
              );
            const id = args.id,
              status = args.status;
            const updated = await api.commit(
              (tx) =>
                updateLoopStatus(tx, api.conversationId, id, status, LoopTask),
              call,
            );
            return {
              output: [{ type: "text", text: JSON.stringify(updated) }],
            };
          }
          if (args.status !== undefined)
            throw new Error("status needs the id of the loop to change");
          if (args.prompt === undefined || args.intervalMs === undefined)
            throw new Error("A new loop needs prompt and intervalMs");
          const prompt = args.prompt,
            intervalMs = args.intervalMs;
          if (
            !Number.isSafeInteger(args.intervalMs) ||
            intervalMs < minimumLoopIntervalMs ||
            intervalMs > maximumLoopIntervalMs
          )
            throw new Error("intervalMs is outside the supported range");
          if (args.nextAt !== undefined && !Number.isSafeInteger(args.nextAt))
            throw new Error("nextAt must be a safe integer timestamp");
          const loopId = await api.memo("loop-id", randomUUID(), call);
          const loop = await api.commit(async (tx) => {
            const doc = await tx.doc(Schedule, api.conversationId);
            const existing = doc.loops.find((item) => item.id === loopId);
            if (existing) return existing;
            const created: LoopRecord = {
              id: loopId,
              prompt: prompt,
              intervalMs: intervalMs,
              nextAt: args.nextAt ?? Date.now() + intervalMs,
              status: "active",
              generation: 1,
              taskStatus: "running",
              pendingRequestId: "",
            };
            doc.loops.push(created);
            await tx.createTask(
              LoopTask,
              { loopId, generation: created.generation },
              {
                ownership: { kind: "conversation" },
                conversationId: api.conversationId,
                background: true,
              },
            );
            return created;
          }, call);
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  id: loop.id,
                  prompt: loop.prompt,
                  intervalMs: loop.intervalMs,
                  nextAt: loop.nextAt,
                  status: loop.status,
                }),
              },
            ],
          };
        },
      }),
    ],
  });
  return { extension, loopTask: LoopTask, wakeupTask: WakeupTask };
}
