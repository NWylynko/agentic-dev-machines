import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { agyAgentUnsupported } from "../agy-agent.ts";
import { agentMessageInput } from "../manager-messages.ts";
import { ApiError } from "../types.ts";
import {
  activeWorkspace,
  body,
  change,
  claudeAnswer,
  externalAgentAnswer,
  openedWorkspace,
  reply,
  workspaceId,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** `waitMs` of an input that waits for its turn (TASK-244): 1 ms to 1 h. */
function turnWaitMs(value: unknown) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 3_600_000
  )
    throw new ApiError(
      400,
      "INVALID_WAIT",
      "waitMs must be a whole number of milliseconds from 1 to 3600000",
    );
  return value;
}

/** Input's `conversation`: keep it ("continue") or start fresh ("clear"). */
function conversationChoice(value: unknown) {
  if (value === undefined) return undefined;
  if (value !== "continue" && value !== "clear")
    throw new ApiError(
      400,
      "INVALID_CONVERSATION",
      'conversation must be "continue" or "clear"',
    );
  return value;
}

/** What someone, or another agent, tells an agent to do. */
export function inputRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const withId = workspaceId(runner);
  const active = activeWorkspace(runner);

  // A message to this bot from an agent it manages (TASK-140) or another
  // bot (ADM-185): a follow-up turn after the current one, never a steer.
  routes.post("/agent-messages", withId, async (c) => {
    const data = await body(c.env.incoming);
    const id = c.get("id");
    const workspace = runner.workspaces.get(id);
    if (!workspace || workspace.config.role !== "bot")
      throw new ApiError(
        404,
        "WORKSPACE_NOT_FOUND",
        "Agent messages go to a bot workspace on this runner",
      );
    const { content, requestId } = agentMessageInput(
      c.get("authorization"),
      data,
    );
    // One harness per workspace (TASK-255): a Claude bot gets every
    // report typed into its Claude session, a Pi bot as a follow-up turn.
    // Before `serialized`, which a prompt may hold until Claude is up.
    if (workspace.claudeCode?.kept) {
      await runner.assertActive(id, c.get("signal"));
      if (await workspace.claudeCode.kept.keep(content, requestId))
        return reply(c, 202, { status: "waiting" });
    }
    return runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      return reply(
        c,
        202,
        workspace.claudeCode
          ? await workspace.claudeCode.message(content, requestId)
          : await workspace.input(content, requestId, "followUp"),
      );
    });
  });

  // adm clear (ADM-201), for Claude and Pi bots alike.
  routes.post("/clear", withId, async (c) => {
    const { value } = await body(c.env.incoming);
    const id = c.get("id");
    const workspace = openedWorkspace(runner, id);
    // A Claude bot's own clearChat (ADM-211), in the middle of its turn.
    if (value !== undefined) {
      await runner.assertActive(id, c.get("signal"));
      return reply(c, 200, await workspace.askNewChat(value));
    }
    return runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      return reply(c, 200, await workspace.clearChat("person"));
    });
  });

  // The workspace notes Pi has as prompt sections, for Claude's
  // UserPromptSubmit hook (TASK-314, image/adm-claude-notes). With any method,
  // a Pi agent is refused first.
  routes.use("/notes", withId, async (c, next) => {
    const workspace = runner.workspaces.get(c.get("id"));
    if (workspace?.agy) throw agyAgentUnsupported("notes");
    if (!workspace?.claudeCode)
      throw new ApiError(
        409,
        "NOT_A_CLAUDE_AGENT",
        "Workspace notes are for a Claude Code agent's hook; a Pi agent has them in its prompt",
      );
    await next();
  });
  routes.get(
    "/notes",
    claudeAnswer(runner, async (c, claudeCode) =>
      reply(c, 200, { notes: await claudeCode.notes() }),
    ),
  );

  routes.get("/queue", active, async (c) =>
    reply(c, 200, await c.get("workspace").inputQueue()),
  );
  routes.post("/queue/clear", active, async (c) => {
    await body(c.env.incoming);
    return change(runner, c, (workspace) => workspace.clearInputQueue());
  });

  const externalInput = externalAgentAnswer(runner, async (c, agent) => {
    const id = c.get("id");
    const data = await body(c.env.incoming);
    if (typeof data.message !== "string" || data.images !== undefined)
      throw new ApiError(
        400,
        "INVALID_MESSAGE",
        agent.harness === "claude"
          ? "A Claude Code agent takes text input only"
          : "An agy agent takes text input only",
      );
    if (data.requestId !== undefined && typeof data.requestId !== "string")
      throw new ApiError(
        400,
        "INVALID_REQUEST_ID",
        "requestId must be a string",
      );
    const whenBusy = data.whenBusy ?? "steer";
    if (!["steer", "followUp", "reject"].includes(whenBusy as string))
      throw new ApiError(400, "INVALID_QUEUE_MODE", "Invalid whenBusy");
    const conversation = conversationChoice(data.conversation);
    const waitMs = turnWaitMs(data.waitMs);
    const { admitted, turn } = await runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      const message = data.message as string,
        requestId = data.requestId as string | undefined,
        mode = whenBusy as "steer" | "followUp" | "reject";
      // agy names the turn it admitted the prompt to; turnId stays here.
      if (agent.harness === "agy") {
        const { turnId, ...admitted } = await agent.input(
          message,
          requestId,
          mode,
          conversation,
        );
        return {
          admitted,
          turn: (waitMs: number) => agent.waitForTurn(turnId, waitMs),
        };
      }
      // Claude's turn is what its history gets after `before`; after /clear
      // it is everything in the new conversation.
      const before =
        waitMs !== undefined && conversation !== "clear"
          ? await agent.historyLength()
          : 0;
      const { clearedSession, ...admitted } = await agent.input(
        message,
        requestId,
        mode,
        conversation,
      );
      return {
        admitted,
        turn: (waitMs: number) =>
          agent.waitForTurn(before, waitMs, clearedSession),
      };
    });
    runner.reportPromptTaken(id, c.get("authorization"));
    if (waitMs === undefined) return reply(c, 202, admitted);
    return reply(c, 200, { ...admitted, turn: await turn(waitMs) });
  });
  routes.post("/input", withId, externalInput, active, async (c) => {
    const workspace = c.get("workspace");
    const { id } = workspace.config;
    const data = await body(c.env.incoming, 6 * 1024 * 1024);
    const message = data.message,
      images = data.images,
      requestId = data.requestId,
      whenBusy = data.whenBusy;
    if (
      typeof message !== "string" ||
      (!message.trim() && images === undefined)
    )
      throw new ApiError(
        400,
        "INVALID_MESSAGE",
        "Input requires text or image content",
      );
    if (
      images !== undefined &&
      (!Array.isArray(images) || images.length < 1 || images.length > 4)
    )
      throw new ApiError(
        400,
        "INVALID_IMAGES",
        "Input images must contain one to four images",
      );
    let imageBytes = 0;
    const content =
      images === undefined
        ? message
        : [
            ...(message.trim()
              ? [{ type: "text" as const, text: message }]
              : []),
            ...images.map((image) => {
              if (!image || typeof image !== "object" || Array.isArray(image))
                throw new ApiError(
                  400,
                  "INVALID_IMAGE",
                  "Image content must be an object",
                );
              const candidate = image as Record<string, unknown>;
              if (
                candidate.type !== "image" ||
                !["image/png", "image/jpeg", "image/webp"].includes(
                  String(candidate.mimeType),
                ) ||
                typeof candidate.data !== "string" ||
                !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                  candidate.data,
                )
              )
                throw new ApiError(
                  400,
                  "INVALID_IMAGE",
                  "Image must use base64 PNG, JPEG, or WebP content",
                );
              const bytes = Buffer.from(candidate.data, "base64");
              if (!bytes.length || bytes.toString("base64") !== candidate.data)
                throw new ApiError(
                  400,
                  "INVALID_IMAGE",
                  "Image data must be canonical base64",
                );
              const signatureMatches =
                (candidate.mimeType === "image/png" &&
                  bytes.length >= 8 &&
                  bytes
                    .subarray(0, 8)
                    .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
                (candidate.mimeType === "image/jpeg" &&
                  bytes.length >= 3 &&
                  bytes[0] === 255 &&
                  bytes[1] === 216 &&
                  bytes[2] === 255) ||
                (candidate.mimeType === "image/webp" &&
                  bytes.length >= 12 &&
                  bytes.toString("ascii", 0, 4) === "RIFF" &&
                  bytes.toString("ascii", 8, 12) === "WEBP");
              if (!signatureMatches)
                throw new ApiError(
                  400,
                  "IMAGE_MIME_MISMATCH",
                  "Image bytes do not match their declared PNG, JPEG, or WebP MIME type",
                );
              imageBytes += bytes.length;
              if (imageBytes > 4 * 1024 * 1024)
                throw new ApiError(
                  413,
                  "IMAGES_TOO_LARGE",
                  "Prompt images must total at most 4 MiB",
                );
              return {
                type: "image" as const,
                mimeType: candidate.mimeType as string,
                data: candidate.data,
              };
            }),
          ];
    if (requestId !== undefined && typeof requestId !== "string")
      throw new ApiError(
        400,
        "INVALID_REQUEST_ID",
        "requestId must be a string",
      );
    if (
      whenBusy !== undefined &&
      whenBusy !== "steer" &&
      whenBusy !== "followUp" &&
      whenBusy !== "reject"
    )
      throw new ApiError(400, "INVALID_QUEUE_MODE", "Invalid whenBusy");
    const conversation = conversationChoice(data.conversation);
    const waitMs = turnWaitMs(data.waitMs);
    const { admitted, after } = await runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      // A new conversation's turn is everything in it.
      const after =
        waitMs !== undefined && conversation !== "clear"
          ? await workspace.latestEntryId()
          : 0;
      const admitted =
        conversation === "clear"
          ? await workspace.inputInNewConversation(
              content,
              requestId,
              whenBusy ?? "steer",
            )
          : await workspace.input(content, requestId, whenBusy);
      return { admitted, after };
    });
    runner.reportPromptTaken(id, c.get("authorization"));
    if (waitMs === undefined) return reply(c, 202, admitted);
    // Outside `serialized`: waiting must not hold up other requests.
    return reply(c, 200, {
      ...admitted,
      turn: await workspace.waitForTurn(after, waitMs, c.get("signal")),
    });
  });

  const externalAbort = externalAgentAnswer(runner, async (c, agent) => {
    const id = c.get("id");
    await body(c.env.incoming);
    return runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      return reply(c, 200, {
        id,
        name: agent.config.name,
        harness: agent.harness,
        ...(await agent.abort()),
      });
    });
  });
  routes.post("/abort", withId, externalAbort, active, async (c) => {
    const { background } = await body(c.env.incoming);
    return change(runner, c, async (workspace) => {
      await workspace.conversation.abort(BACKGROUND_CONTEXT, {
        background: background === true,
      });
      return workspace.status();
    });
  });

  // Before `adm NAME` attaches to agy's own screen (ADM-406).
  routes.post("/screen", withId, async (c) => {
    const id = c.get("id");
    await body(c.env.incoming);
    return runner.serialized(async () => {
      await runner.assertActive(id, c.get("signal"));
      const { agy } = openedWorkspace(runner, id);
      if (!agy)
        throw new ApiError(
          409,
          "NO_AGY_SCREEN",
          "Only an agy agent has agy's own screen",
        );
      return reply(c, 200, { id, ...(await agy.openScreen()) });
    });
  });

  for (const path of ["/resume", "/retry"])
    routes.post(path, active, async (c) => {
      await body(c.env.incoming);
      return change(runner, c, (workspace) => workspace.resume(), 202);
    });
  return routes;
}
