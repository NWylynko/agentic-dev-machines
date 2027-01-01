import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { Context } from "hono";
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

export function bashRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const withId = workspaceId(runner);
  const opened = (c: Context) =>
    openedWorkspace(runner, c.get("id"), "Workspace was not found");
  const operationOf = (c: Context) =>
    decodeURIComponent(c.req.path.split("/")[5]!);

  const refuseAgyBash = (c: Context) => {
    const workspace = runner.workspaces.get(c.get("id"));
    if (workspace?.agy)
      throw new ApiError(
        409,
        "AGY_AGENT",
        `!command is not supported for agy agents; use adm shell ${workspace.config.name}`,
      );
  };

  routes.post("/bash", withId, async (c) => {
    refuseAgyBash(c);
    const { command, requestId, excludeFromContext } = await body(
      c.env.incoming,
    );
    if (
      typeof command !== "string" ||
      typeof requestId !== "string" ||
      (excludeFromContext !== undefined &&
        typeof excludeFromContext !== "boolean")
    )
      throw new ApiError(
        400,
        "INVALID_BASH",
        "Bash requires command, requestId, and an optional boolean excludeFromContext",
      );
    return reply(
      c,
      202,
      await opened(c).startBash(
        command,
        requestId,
        excludeFromContext === true,
      ),
    );
  });

  // With any method: the operation and the workspace are looked at first.
  for (const path of ["", "/events", "/abort"])
    routes.use(`/bash/:operation${path}`, withId, async (c, next) => {
      refuseAgyBash(c);
      operationOf(c);
      c.set("workspace", opened(c));
      await next();
    });

  routes.post("/bash/:operation/abort", async (c) =>
    reply(c, 200, await c.get("workspace").abortBash(operationOf(c))),
  );

  routes.get("/bash/:operation/events", async (c) => {
    const workspace = c.get("workspace");
    const operationId = operationOf(c);
    const response = nodeResponse(c);
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    response.flushHeaders();
    let closed = false;
    let cursor = Number(c.req.query("after") ?? 0);
    const sendChunk = (chunk: {
      operationId: string;
      sequence: number;
      text: string;
      stream: "stdout" | "stderr";
    }) => {
      if (
        chunk.operationId !== operationId ||
        chunk.sequence <= cursor ||
        closed
      )
        return;
      cursor = chunk.sequence;
      response.write(
        `id: ${cursor}\nevent: output\ndata: ${JSON.stringify(chunk)}\n\n`,
      );
    };
    const onOutput = (chunk: {
      operationId: string;
      text: string;
      stream: "stdout" | "stderr";
    }) => {
      sendChunk(chunk as typeof chunk & { sequence: number });
    };
    const waiting = new AbortController();
    workspace.events.on("bash", onOutput);
    response.once("close", () => {
      closed = true;
      waiting.abort();
      workspace.events.off("bash", onOutput);
    });
    const replay = await workspace.bashReplay(operationId, cursor);
    for (const chunk of replay.chunks) sendChunk(chunk);
    const result =
      replay.result ??
      (await workspace.waitForBash(operationId, waiting.signal));
    if (closed) return RESPONSE_ALREADY_SENT;
    closed = true;
    workspace.events.off("bash", onOutput);
    if (!result)
      throw new ApiError(
        404,
        "BASH_NOT_FOUND",
        "No bash operation with this ID ran in this conversation",
      );
    if (result.output && cursor === 0)
      response.write(
        `event: output\ndata: ${JSON.stringify({ operationId, text: result.output, stream: "stdout" })}\n\n`,
      );
    response.end(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
    return RESPONSE_ALREADY_SENT;
  });
  return routes;
}
