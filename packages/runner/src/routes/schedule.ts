import type { IncomingMessage } from "node:http";
import { claudeAgentUnsupported } from "../claude-agent.ts";
import { refuseNewScheduleWhileStopping } from "../drain.ts";
import {
  activeWorkspace,
  body,
  change,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** A goal, loop or wakeup, sent alone or as `value` beside a `requestId`. */
async function scheduled(request: IncomingMessage) {
  const data = await body(request);
  return {
    value: "value" in data ? data.value : data,
    requestId: typeof data.requestId === "string" ? data.requestId : undefined,
  };
}

export function scheduleRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const active = activeWorkspace(runner);

  routes.post("/goals", active, async (c) => {
    const { value, requestId } = await scheduled(c.env.incoming);
    refuseNewScheduleWhileStopping(c.get("authorization"), value);
    return change(runner, c, (workspace) =>
      workspace.saveGoal(value, requestId),
    );
  });

  routes.post("/loops", active, async (c) => {
    const { value, requestId } = await scheduled(c.env.incoming);
    refuseNewScheduleWhileStopping(c.get("authorization"), value);
    return change(runner, c, (workspace) =>
      workspace.saveLoop(value, requestId),
    );
  });

  routes.post("/loops/delete", active, async (c) => {
    const { id } = await body(c.env.incoming);
    return change(runner, c, (workspace) => workspace.deleteLoop(id));
  });

  // A bot's own next check-in (TASK-225), also armed by its Claude Code
  // through the bot MCP server with target claude.
  routes.post("/wakeup", active, async (c) => {
    const { value, requestId } = await scheduled(c.env.incoming);
    refuseNewScheduleWhileStopping(c.get("authorization"), value);
    const { stop, target } = (value ?? {}) as Record<string, unknown>;
    if (c.get("workspace").claudeCode && stop !== true && target !== "claude")
      throw claudeAgentUnsupported("a Pi wakeup");
    return change(runner, c, (workspace) =>
      workspace.saveWakeup(value, requestId),
    );
  });
  return routes;
}
