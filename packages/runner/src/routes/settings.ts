import { ApiError } from "../types.ts";
import {
  activeWorkspace,
  body,
  change,
  reply,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

const MODEL_CATALOG_TIMEOUT_MS = 15_000;

export function settingsRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const active = activeWorkspace(runner);

  routes.get("/settings", active, async (c) =>
    reply(c, 200, await c.get("workspace").settings()),
  );
  routes.put("/settings", active, async (c) => {
    const data = await body(c.env.incoming);
    return change(runner, c, (workspace) => workspace.changeSettings(data));
  });

  routes.get("/models", active, async (c) => {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), MODEL_CATALOG_TIMEOUT_MS);
    try {
      return reply(
        c,
        200,
        await c
          .get("workspace")
          .modelCatalog(
            AbortSignal.any([c.get("signal"), deadline.signal]),
            c.req.query("refresh") === "true",
          ),
      );
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      return reply(c, 200, {
        models: [],
        providers: [],
        providerErrors: [],
        error: "Model catalog timed out",
      });
    } finally {
      clearTimeout(timer);
    }
  });
  routes.put("/model", active, async (c) => {
    const { provider, modelId } = await body(c.env.incoming);
    if (
      typeof provider !== "string" ||
      !provider ||
      typeof modelId !== "string" ||
      !modelId
    )
      throw new ApiError(
        400,
        "INVALID_MODEL",
        "Model selection requires provider and modelId",
      );
    return change(runner, c, (workspace) =>
      workspace.changeModel(provider, modelId),
    );
  });

  routes.get("/tools", active, async (c) =>
    reply(c, 200, await c.get("workspace").toolMetadata()),
  );
  return routes;
}
