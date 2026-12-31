import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import {
  attachEntriesPage,
  attachEntriesPageFromList,
  attachWindow,
  publicBotView,
} from "../attach-view.ts";
import { ApiError } from "../types.ts";
import {
  activeWorkspace,
  nodeResponse,
  presentWorkspace,
  reply,
  workspaceRoutes,
  type Runner,
} from "./workspace-route.ts";

/** Minimum interval between streaming-text-only view pushes for agy (~4/s). */
const AGY_STREAM_UPDATE_INTERVAL_MS = 250;

/**
 * A history page: `after`/`limit` pages forward from a cursor; `last` is the
 * newest N events, for a bot catching up without reading everything.
 */
function historyPageQuery(
  url: URL,
): { after: number; limit: number } | { last: number } {
  const last = url.searchParams.get("last");
  if (last !== null) {
    const value = Number(last);
    if (url.searchParams.has("after") || url.searchParams.has("limit"))
      throw new ApiError(
        400,
        "INVALID_CURSOR",
        "last cannot be combined with after or limit",
      );
    if (!Number.isInteger(value) || value < 1 || value > 1000)
      throw new ApiError(400, "INVALID_CURSOR", "last must be 1..1000");
    return { last: value };
  }
  const after = Number(url.searchParams.get("after") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 200);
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
  return { after, limit };
}

/** What someone who looks at a conversation reads. */
export function viewRoutes(runner: Runner) {
  const routes = workspaceRoutes();
  const active = activeWorkspace(runner);

  routes.get("/history", presentWorkspace(runner), async (c) => {
    const url = new URL(c.req.url);
    const workspace = c.get("workspace");
    if (workspace.externalAgent)
      return reply(
        c,
        200,
        await workspace.externalAgent.history(historyPageQuery(url)),
      );
    const diagnostics = url.searchParams.get("diagnostics") === "true";
    const page = historyPageQuery(url);
    return reply(
      c,
      200,
      "last" in page
        ? await workspace.newestHistory(page.last, diagnostics)
        : await workspace.history(page.after, page.limit, diagnostics),
    );
  });

  routes.get("/entries", active, async (c) => {
    const url = new URL(c.req.url);
    const workspace = c.get("workspace");
    if (workspace.agy) {
      await workspace.agy.waitForStartup(c.get("signal"));
      return reply(
        c,
        200,
        attachEntriesPageFromList(workspace.agy.viewEntries(), url),
      );
    }
    return reply(
      c,
      200,
      await attachEntriesPage(
        workspace.conversation,
        url,
        workspace.config.role === "bot" &&
          url.searchParams.get("diagnostics") !== "true",
      ),
    );
  });

  // Attach: the selected conversation's Durable view, then the Chord ops of
  // every commit that changes it. A bot's users get only its public view.
  routes.get("/events", active, async (c) => {
    const workspace = c.get("workspace");
    const response = nodeResponse(c);
    const { eventsKeepaliveMs } = runner;
    const { id } = workspace.config;
    const diagnostics = c.req.query("diagnostics") === "true";
    const publicOnly = workspace.config.role === "bot" && !diagnostics;
    const window = attachWindow(new URL(c.req.url));
    const conversationIdParam = c.req.query("conversationId") ?? null;
    const requestedConversationId = Number(conversationIdParam ?? 0);
    if (
      conversationIdParam !== null &&
      (!Number.isSafeInteger(requestedConversationId) ||
        requestedConversationId < 1)
    )
      throw new ApiError(
        400,
        "INVALID_CONVERSATION_ID",
        "conversationId must be a positive Durable conversation ID",
      );
    if (workspace.agy) {
      const agy = workspace.agy;
      await agy.waitForStartup(c.get("signal"));
      if (c.get("signal").aborted) return RESPONSE_ALREADY_SENT;
      const conversationId = agy.viewConversationId();
      if (requestedConversationId && requestedConversationId !== conversationId)
        throw new ApiError(
          409,
          "WORKSPACE_SESSION_CHANGED",
          "The selected workspace session changed; reconnect to load it",
        );
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-adm-events-keepalive-ms": String(eventsKeepaliveMs),
      });
      response.flushHeaders();
      const streamOpenedAt = Date.now();
      workspace.attached++;
      const eventsKeepalive = setInterval(() => {
        if (!response.destroyed) response.write(": keepalive\n\n");
      }, eventsKeepaliveMs);
      let ended = false;
      let throttleTimer: ReturnType<typeof setTimeout> | undefined;
      let lastSentAt = 0;
      let windowFrom = window?.from;
      const send = (event: "view" | "ops" | "error", data: unknown) => {
        if (!ended && !response.destroyed)
          response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const snapshot = () => {
        const view = agy.conversationView(
          windowFrom === undefined ? undefined : { from: windowFrom },
        );
        if (view.entries.length > 0 && view.before !== undefined) {
          const oldest = view.entries[0]!.id;
          if (windowFrom === undefined || Number(oldest) > Number(windowFrom))
            windowFrom = oldest;
        }
        return view;
      };
      const initial = snapshot();
      let lastSentJson = JSON.stringify(initial);
      const flush = () => {
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = undefined;
        }
        if (ended) return;
        if (agy.viewConversationId() !== conversationId) {
          close("branch");
          return;
        }
        const next = snapshot();
        const json = JSON.stringify(next);
        if (json === lastSentJson) return;
        lastSentJson = json;
        lastSentAt = Date.now();
        send("ops", { ops: [["r", next]] });
      };
      const stopWatching = agy.whenViewChanges(({ streamingOnly }) => {
        if (ended) return;
        if (!streamingOnly) {
          flush();
          return;
        }
        const elapsed = Date.now() - lastSentAt;
        if (elapsed >= AGY_STREAM_UPDATE_INTERVAL_MS) {
          flush();
          return;
        }
        if (!throttleTimer) {
          throttleTimer = setTimeout(
            flush,
            AGY_STREAM_UPDATE_INTERVAL_MS - elapsed,
          );
          throttleTimer.unref();
        }
      });
      const close = (cause: "client" | "branch" | "workspace") => {
        if (ended) return;
        ended = true;
        workspace.attached--;
        workspace.lastWorkAt = Date.now();
        clearInterval(eventsKeepalive);
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = undefined;
        }
        stopWatching();
        stopReset();
        workspace.events.off("close", closeOnWorkspace);
        process.stderr.write(
          `${JSON.stringify({
            event: "workspace_events_closed",
            workspaceId: id,
            conversationId,
            cause,
            upMs: Date.now() - streamOpenedAt,
          })}\n`,
        );
        response.end();
      };
      const stopReset = agy.whenViewResets(() => close("branch"));
      const closeOnWorkspace = () => close("workspace");
      workspace.events.once("close", closeOnWorkspace);
      response.once("close", () => close("client"));
      lastSentAt = Date.now();
      send("view", {
        workspaceId: id,
        conversationId,
        value: initial,
      });
      return RESPONSE_ALREADY_SENT;
    }
    const streamConversation = workspace.conversation;
    if (
      requestedConversationId &&
      requestedConversationId !== Number(streamConversation.id)
    )
      throw new ApiError(
        409,
        "WORKSPACE_SESSION_CHANGED",
        "The selected workspace session changed; reconnect to load it",
      );
    const watching = new AbortController();
    const watch = await streamConversation.watch(
      withAbortSignal(watching.signal, BACKGROUND_CONTEXT),
      window,
    );
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-adm-events-keepalive-ms": String(eventsKeepaliveMs),
    });
    response.flushHeaders();
    const streamOpenedAt = Date.now();
    workspace.attached++;
    const eventsKeepalive = setInterval(() => {
      if (!response.destroyed) response.write(": keepalive\n\n");
    }, eventsKeepaliveMs);
    let ended = false;
    const send = (event: "view" | "ops" | "error", data: unknown) => {
      if (!ended && !response.destroyed)
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const close = (cause: "client" | "branch" | "workspace" | "watch") => {
      if (ended) return;
      ended = true;
      workspace.attached--;
      workspace.lastWorkAt = Date.now();
      clearInterval(eventsKeepalive);
      process.stderr.write(
        `${JSON.stringify({
          event: "workspace_events_closed",
          workspaceId: id,
          conversationId: Number(streamConversation.id),
          cause,
          upMs: Date.now() - streamOpenedAt,
        })}\n`,
      );
      watching.abort();
      void watch.stop();
      workspace.events.off("branch", closeOnBranch);
      workspace.events.off("close", closeOnWorkspace);
      response.end();
    };
    const closeOnBranch = () => close("branch"),
      closeOnWorkspace = () => close("workspace");
    workspace.events.once("branch", closeOnBranch);
    workspace.events.once("close", closeOnWorkspace);
    response.once("close", () => close("client"));
    let shown = publicOnly ? publicBotView(watch.value) : watch.value;
    send("view", {
      workspaceId: id,
      conversationId: Number(streamConversation.id),
      value: shown,
    });
    watch.start(async (call) => {
      if (call.kind !== "value") return;
      if (!publicOnly) return send("ops", { ops: call.ops });
      const next = publicBotView(call.value);
      if (JSON.stringify(next) === JSON.stringify(shown)) return;
      shown = next;
      send("ops", { ops: [["r", next]] });
    });
    void watch.closed.then((end) => {
      if (ended) return;
      if (end.kind === "failed" || end.kind === "listener_error") {
        process.stderr.write(
          `${JSON.stringify({
            event: "workspace_events_failed",
            workspaceId: id,
            end: end.kind,
            error: String(end.error).slice(0, 2000),
          })}\n`,
        );
        send("error", { error: "The workspace conversation view failed" });
      }
      close("watch");
    });
    return RESPONSE_ALREADY_SENT;
  });
  return routes;
}
