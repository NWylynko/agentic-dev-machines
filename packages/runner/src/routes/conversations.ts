import { importedPiTree } from "../pi-import.ts";
import { ApiError } from "../types.ts";
import {
  activeWorkspace,
  body,
  change,
  reply,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** Which conversation a workspace is in, and what is in it. */
export function conversationRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const active = activeWorkspace(runner);

  routes.get("/branches", active, async (c) =>
    reply(c, 200, await c.get("workspace").branches()),
  );

  routes.post("/new", active, async (c) => {
    await body(c.env.incoming);
    return change(runner, c, (workspace) => workspace.newSession());
  });

  routes.post("/import", active, async (c) => {
    const workspace = c.get("workspace");
    const data = await body(c.env.incoming, 9 * 1024 * 1024);
    const imported = importedPiTree(data.entries, data.selectedLeafId);
    let sourceSession: { id?: string; cwd?: string } | undefined;
    if (data.session !== undefined) {
      if (
        !data.session ||
        typeof data.session !== "object" ||
        Array.isArray(data.session)
      )
        throw new ApiError(
          400,
          "INVALID_IMPORT",
          "Pi session header must be an object",
        );
      const session = data.session as Record<string, unknown>;
      if (
        (session.id !== undefined &&
          (typeof session.id !== "string" || session.id.length > 128)) ||
        (session.cwd !== undefined &&
          (typeof session.cwd !== "string" || session.cwd.length > 4096))
      )
        throw new ApiError(
          400,
          "INVALID_IMPORT",
          "Pi session header fields are invalid",
        );
      sourceSession = {
        ...(typeof session.id === "string" ? { id: session.id } : {}),
        ...(typeof session.cwd === "string" ? { cwd: session.cwd } : {}),
      };
    }
    return runner.serialized(async () => {
      await runner.assertActive(workspace.config.id);
      return reply(
        c,
        201,
        await workspace.importMessages(
          imported.branches,
          imported.selectedLeafId,
          sourceSession,
        ),
      );
    });
  });

  routes.put("/branch", active, async (c) => {
    const data = await body(c.env.incoming);
    if (
      !Number.isSafeInteger(data.conversationId) ||
      (data.conversationId as number) < 1
    )
      throw new ApiError(
        400,
        "INVALID_CONVERSATION_ID",
        "conversationId must be a positive Durable conversation ID",
      );
    return change(runner, c, (workspace) =>
      workspace.selectBranch(data.conversationId as number),
    );
  });

  routes.get("/tree", active, async (c) => {
    const after = Number(c.req.query("after") ?? 0);
    const limit = Number(c.req.query("limit") ?? 200);
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 1000
    )
      throw new ApiError(
        400,
        "INVALID_CURSOR",
        "after must be nonnegative; limit must be 1..1000",
      );
    return reply(
      c,
      200,
      await c
        .get("workspace")
        .tree(after, limit, c.req.query("diagnostics") === "true"),
    );
  });

  routes.post("/tree", active, async (c) => {
    const data = await body(c.env.incoming);
    if (!Number.isSafeInteger(data.entryId) || (data.entryId as number) < 1)
      throw new ApiError(
        400,
        "INVALID_ENTRY_ID",
        "entryId must be a positive Durable entry ID",
      );
    return change(runner, c, (workspace) =>
      workspace.forkBranch(data.entryId as number),
    );
  });

  routes.post("/compact", active, async (c) => {
    const data = await body(c.env.incoming);
    if (
      data.instructions !== undefined &&
      typeof data.instructions !== "string"
    )
      throw new ApiError(
        400,
        "INVALID_COMPACTION_INSTRUCTIONS",
        "instructions must be text",
      );
    return change(
      runner,
      c,
      (workspace) => workspace.compact(data.instructions as string | undefined),
      202,
    );
  });

  routes.post("/reset", active, async (c) => {
    const data = await body(c.env.incoming);
    if (data.handoff !== undefined && typeof data.handoff !== "string")
      throw new ApiError(400, "INVALID_HANDOFF", "handoff must be text");
    return change(
      runner,
      c,
      (workspace) => workspace.reset(data.handoff as string | undefined),
      202,
    );
  });
  return routes;
}
