// Tells the lifecycle when a coding agent starts to work, goes idle or waits
// for an answer (ADM-248), which adm timeline adds up. Only the state and how
// long ago it began: never what the agent does.
//
// Looked at when Claude's session record or Pi's work changes, and on every
// lease renewal, which also sends what an unreachable lifecycle missed. No
// report ever touches the lease: a refused one is logged and dropped.
import { randomUUID } from "node:crypto";
import { coalesced } from "./coalesce.ts";
import type { Workspace } from "./workspace.ts";

/** What `src/agent_states.rs` takes. */
export type AgentActivity = "working" | "idle" | "waiting";

export type ActivityReport = {
  state: AgentActivity;
  reportId: string;
  agoMs: number;
};

/** Kept while the lifecycle is away; it fences the runner after 5 minutes. */
const MAX_UNSENT = 1000;

export async function reportActivity(
  workspace: Workspace,
  send: (report: ActivityReport) => Promise<unknown>,
  isUnavailable: (error: unknown) => boolean,
) {
  let last: AgentActivity | undefined;
  const unsent: { state: AgentActivity; reportId: string; at: number }[] = [];
  let sending = false;
  const logged = new Set<string>();
  const log = (event: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (logged.has(event)) return;
    logged.add(event);
    process.stderr.write(
      `${JSON.stringify({ level: "error", event, workspace: workspace.config.id, error: message })}\n`,
    );
  };

  const sendAll = async () => {
    if (sending) return;
    sending = true;
    try {
      while (unsent.length) {
        const { state, reportId, at } = unsent[0]!;
        try {
          // performance.now(): a clock set back must not move the change.
          const agoMs = Math.round(performance.now() - at);
          await send({ state, reportId, agoMs });
        } catch (error) {
          if (isUnavailable(error)) return;
          log("activity_report_refused", error);
        }
        unsent.shift();
      }
    } finally {
      sending = false;
    }
  };

  const look = coalesced(
    async () => {
      const state = await workspace.activity();
      if (state && state !== last) {
        last = state;
        if (unsent.length < MAX_UNSENT)
          unsent.push({ state, reportId: randomUUID(), at: performance.now() });
      }
      // Not awaited: a slow lifecycle must not hide the next change.
      void sendAll();
    },
    (error) => log("activity_not_known", error),
  );
  // Without the watch, the renewals still look every 10 s.
  await workspace.whenWorkChanges(look).then(
    (unwatch) => workspace.events.once("close", unwatch),
    (error) => log("activity_watch_failed", error),
  );
  look();
  return look;
}
