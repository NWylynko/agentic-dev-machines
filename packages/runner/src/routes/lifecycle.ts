import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { streamWorkspaceDrain } from "../drain.ts";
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
  return routes;
}
