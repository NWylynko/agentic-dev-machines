import { join } from "node:path";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { WorkspaceResources } from "../resources.ts";
import { ApiError } from "../types.ts";
import {
  activeWorkspace,
  body,
  change,
  nodeResponse,
  notImplemented,
  reply,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** A workspace's Pi resources, whether it trusts them, and its extensions. */
export function resourceRoutes(runner: Runner) {
  const routes = workspaceRoutes();

  // With any method: a workspace that can't have resources is refused first,
  // then an operation that isn't there.
  for (const path of [
    "/resources",
    "/resources/reload",
    "/trust",
    "/extensions",
    "/extensions/commands",
    "/extensions/shortcuts",
    "/extensions/commands/:operation/:action{events|ui|cancel}",
  ])
    routes.use(path, activeWorkspace(runner), async (c, next) => {
      const workspace = c.get("workspace");
      const { id } = workspace.config;
      c.set(
        "resources",
        workspace.resources ??
          new WorkspaceResources(
            workspace.config,
            join(runner.stateDirectory, "sessions", id),
            () => runner.assertActive(id, c.get("signal")),
          ),
      );
      await next();
    });
  routes.use(
    "/extensions/commands/:operation/:action{events|ui|cancel}",
    async (c, next) => {
      const workspace = c.get("workspace");
      const operationId = c.req.path.split("/")[6]!;
      const operation = await workspace.extensionOperation(operationId);
      if (
        !operation &&
        (await workspace.extensionRequestByOperation(operationId))
      )
        throw new ApiError(
          410,
          "EXTENSION_EVENT_HISTORY_EXPIRED",
          "This operation receipt is retained, but its bounded event history has expired",
        );
      if (!operation)
        throw new ApiError(
          404,
          "EXTENSION_OPERATION_NOT_FOUND",
          "Unknown or completed extension operation",
        );
      c.set("operation", operation);
      await next();
    },
  );

  routes.get("/resources", async (c) =>
    reply(c, 200, await c.get("resources").get()),
  );
  routes.post("/resources/reload", async (c) =>
    change(runner, c, (workspace) => workspace.reloadResources()),
  );

  routes.get("/trust", (c) => reply(c, 200, c.get("resources").trust()));
  routes.put("/trust", async (c) => {
    const resources = c.get("resources");
    const data = await body(c.env.incoming);
    if (typeof data.trusted !== "boolean" && !Array.isArray(data.updates))
      throw new ApiError(
        400,
        "INVALID_TRUST",
        "trusted must be a boolean or updates must contain project trust decisions",
      );
    return change(runner, c, async (workspace) => {
      await workspace.clearExtensionRegistry();
      const snapshot = Array.isArray(data.updates)
        ? await resources.setTrustUpdates(
            data.updates as { path: string; decision: boolean | null }[],
          )
        : await resources.setTrust(data.trusted as boolean);
      workspace.refreshExtensionRegistry();
      return snapshot;
    });
  });

  routes.get("/extensions", async (c) => {
    const snapshot = await c.get("resources").get();
    return reply(c, 200, {
      extensions: snapshot.extensions,
      diagnostics: snapshot.diagnostics,
    });
  });
  routes.post("/extensions/commands", async (c) => {
    const data = await body(c.env.incoming);
    if (
      typeof data.name !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(data.name) ||
      (data.args !== undefined && typeof data.args !== "string") ||
      (data.requestId !== undefined &&
        (typeof data.requestId !== "string" ||
          data.requestId.length < 1 ||
          data.requestId.length > 128))
    )
      throw new ApiError(
        400,
        "INVALID_EXTENSION_COMMAND",
        "name and optional string args are required",
      );
    return reply(
      c,
      200,
      await c
        .get("workspace")
        .extensionCommand(
          data.name,
          (data.args as string | undefined) ?? "",
          data.requestId as string | undefined,
        ),
    );
  });
  routes.post("/extensions/shortcuts", async (c) => {
    const data = await body(c.env.incoming);
    const shortcut = data.name ?? data.shortcut;
    if (
      typeof shortcut !== "string" ||
      shortcut.length > 512 ||
      (data.requestId !== undefined &&
        (typeof data.requestId !== "string" ||
          data.requestId.length < 1 ||
          data.requestId.length > 128))
    )
      throw new ApiError(
        400,
        "INVALID_EXTENSION_SHORTCUT",
        "shortcut must be text",
      );
    return reply(
      c,
      200,
      await c
        .get("workspace")
        .extensionShortcut(shortcut, data.requestId as string | undefined),
    );
  });

  routes.get("/extensions/commands/:operation/events", async (c) => {
    const operation = c.get("operation");
    const after = Number(c.req.query("after") ?? 0);
    if (!Number.isSafeInteger(after) || after < 0)
      throw new ApiError(400, "INVALID_CURSOR", "after must be nonnegative");
    if (after < operation.oldestSequence - 1)
      throw new ApiError(
        410,
        "EXTENSION_EVENT_HISTORY_EXPIRED",
        "The requested extension event cursor is no longer retained",
      );
    const response = nodeResponse(c);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    response.flushHeaders();
    let ended = false;
    let lastSent = after;
    const write = (event: { seq: number }) => {
      if (!ended && event.seq > lastSent) {
        lastSent = event.seq;
        response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
      }
    };
    const close = () => {
      if (ended) return;
      ended = true;
      operation.off("event", write);
      operation.off("finish", finish);
      response.end();
    };
    const finish = () => {
      for (const event of operation.eventsAfter(after)) write(event);
      close();
    };
    operation.on("event", write);
    operation.once("finish", finish);
    response.once("close", close);
    if (operation.done) finish();
    else for (const event of operation.eventsAfter(after)) write(event);
    return RESPONSE_ALREADY_SENT;
  });
  routes.post("/extensions/commands/:operation/ui", async (c) => {
    const data = await body(c.env.incoming);
    if (
      typeof data.requestId !== "string" ||
      !("result" in data) ||
      !c.get("operation").respond(data.requestId, data.result)
    )
      throw new ApiError(
        409,
        "EXTENSION_UI_RESPONSE_REJECTED",
        "Unknown request or invalid UI response",
      );
    return reply(c, 200, { accepted: true });
  });
  routes.post("/extensions/commands/:operation/cancel", (c) => {
    c.get("operation").cancel();
    return reply(c, 202, { cancelled: true });
  });

  // Known, with nothing below it but the paths above.
  routes.all("/extensions/*", activeWorkspace(runner), notImplemented);
  return routes;
}
