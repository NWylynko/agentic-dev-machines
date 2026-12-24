// A stop waits for the agent's work (ADM-68). The lifecycle posts
// /v1/workspaces/ID/drain and keeps the answer open: JSON lines,
// {"waitingFor":[...]} whenever that changes and {"drained":true} at the end,
// with a blank line every 15 s so it can tell a quiet runner from a gone one.
// For an idle agent's stop (ADM-198) the runner first looks whether the agent
// still is idle, and answers {"notIdle":"why"} and ends if not.
// While the connection is open no waiting loop or wakeup starts a turn (loops
// still run for an active goal, which the stop waits for); closing it, by
// `adm start` or a lifecycle restart, lets them run again.
import type { ServerResponse } from "node:http";
import { coalesced } from "./coalesce.ts";
import type { Workspace } from "./workspace.ts";
import { ApiError } from "./types.ts";

const DRAIN_KEEPALIVE_MS = 15_000;

/** `Goal "…"`-sized: these reasons end up on one CLI line. */
export function shortReason(text: string) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export async function streamWorkspaceDrain(
  workspace: Workspace,
  force: boolean,
  response: ServerResponse,
  /** An idle agent's stop (ADM-198): why it is not idle after all. */
  notIdle?: () => Promise<string | undefined>,
) {
  const release = workspace.holdSchedules(force);
  const cleanups: (() => void)[] = [release];
  let ended = false;
  response.once("close", () => {
    ended = true;
    for (const cleanup of cleanups) cleanup();
  });
  response.writeHead(200, {
    "content-type": "application/x-ndjson",
    "cache-control": "no-store",
  });
  response.flushHeaders();
  const send = (value: unknown) => response.write(`${JSON.stringify(value)}\n`);
  if (notIdle) {
    // Loops and wakeups are held from here on, and new prompts cancel the
    // stop at the lifecycle, so an idle agent stays one.
    const reason = await notIdle();
    if (ended) return;
    if (reason !== undefined) {
      send({ notIdle: reason });
      response.end();
      return;
    }
  }
  let reported = "";
  let drained = false;
  const recheck = coalesced(
    async () => {
      if (ended || drained) return;
      const waitingFor = await workspace.unfinishedWork(force);
      if (ended) return;
      if (!waitingFor.length) {
        // What a stop ends is over: no start carries it on (ADM-180).
        await workspace.claudeCode?.restart?.end(true);
        drained = true;
        send({ drained: true });
        return;
      }
      const reasons = JSON.stringify(waitingFor);
      if (reasons !== reported) {
        reported = reasons;
        send({ waitingFor });
      }
    },
    (error) => {
      if (ended) return;
      send({ error: error instanceof Error ? error.message : String(error) });
      response.end();
    },
  );
  const closed = () => response.end();
  workspace.events.once("close", closed);
  cleanups.push(() => workspace.events.off("close", closed));
  const keepalive = setInterval(() => {
    response.write("\n");
    recheck();
  }, DRAIN_KEEPALIVE_MS);
  cleanups.push(() => clearInterval(keepalive));
  cleanups.push(await workspace.whenWorkChanges(recheck));
  if (ended) for (const cleanup of cleanups) cleanup();
  else recheck();
}

/** Ending a goal, loop or wakeup is how a stop gets done; a new one is new work. */
export function refuseNewScheduleWhileStopping(
  authorization: { stopping?: boolean } | undefined,
  value: unknown,
) {
  const { id, status, stop, run } = (value ?? {}) as Record<string, unknown>;
  if (
    !authorization?.stopping ||
    stop === true ||
    (id !== undefined && status !== "active" && run !== true)
  )
    return;
  throw new ApiError(
    409,
    "WORKSPACE_STOPPING",
    "The workspace is stopping and takes no new work; adm start cancels a stop that still waits",
  );
}
