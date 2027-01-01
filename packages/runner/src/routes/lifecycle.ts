import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { streamWorkspaceDrain } from "../drain.ts";
import { ApiError } from "../types.ts";
import {
  body,
  nodeResponse,
  openedWorkspace,
  reply,
  workspaceId,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** What only the lifecycle asks, around a start and a stop. */
export function lifecycleRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const withId = workspaceId(runner);

  routes.post("/drain", withId, async (c) => {
    const { force, idleSeconds } = await body(c.env.incoming);
    const workspace = openedWorkspace(runner, c.get("id"));
    await streamWorkspaceDrain(
      workspace,
      force === true,
      nodeResponse(c),
      // After any prompt that is being taken right now.
      typeof idleSeconds === "number"
        ? () =>
            runner.serialized(async () =>
              workspace.idle.notIdleFor(idleSeconds),
            )
        : undefined,
    );
    return RESPONSE_ALREADY_SENT;
  });

  routes.post("/agent-ready", withId, async (c) => {
    await body(c.env.incoming);
    const workspace = openedWorkspace(runner, c.get("id"));
    return reply(
      c,
      200,
      (await workspace.claudeCode?.whenReady()) ?? { status: "ready" },
    );
  });

  const openedBot = (id: string) => {
    const workspace = openedWorkspace(runner, id);
    if (workspace.config.role !== "bot")
      throw new ApiError(409, "NOT_A_BOT", "Only a bot has a key");
    return workspace;
  };

  // What a service with the bot's key asks (ADM-379): what the bot does now,
  // and its last turn, or the one that read `requestId`.
  routes.post("/owner-turn", withId, async (c) => {
    const { requestId } = await body(c.env.incoming);
    const workspace = openedBot(c.get("id"));
    const asked = typeof requestId === "string" ? requestId : undefined;
    return reply(
      c,
      200,
      await (workspace.claudeCode ?? workspace).ownerTurn(asked),
    );
  });

  // The same service's look at the bot's schedule, or its one change to it
  // (ADM-387).
  routes.post("/owner-schedule", withId, async (c) => {
    const change = await body(c.env.incoming);
    const workspace = openedBot(c.get("id"));
    return reply(
      c,
      200,
      change.action === undefined
        ? await workspace.ownerSchedule()
        : await runner.serialized(() => workspace.changeOwnerSchedule(change)),
    );
  });
  return routes;
}
