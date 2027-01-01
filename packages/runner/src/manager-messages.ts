// A coding agent reports to the bot that manages it (TASK-140).
//
// Coding side: a workspace with a `manager` (a bot's immutable ID) gets the
// messageManager tool, which posts to the lifecycle's
// /v1/workspaces/MANAGER/runtime/message with the Pod's token. Coding Pods
// cannot reach bot Pods, so the lifecycle forwards the text to the bot runner's
// /v1/workspaces/MANAGER/agent-messages with a one-delivery bearer, and its
// authorize answer names the agent (src/manager_messages.rs).
//
// Bot side: agentMessageInput turns that into a follow-up turn marked
// `[agent NAME ID]`, deduplicated by the agent's request ID. A Claude bot whose
// Claude is starting keeps it first (kept-messages.ts).
import { randomUUID } from "node:crypto";
import { obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { readFile } from "node:fs/promises";
import { OTHER_BOTS_NOTE } from "./bot-messages.ts";
import { OWNER_REQUEST_PREFIX } from "./owner-messages.ts";
import type { ConnectorLifecycle } from "./connectors.ts";
import { ApiError, type WorkspaceConfig } from "./types.ts";

export type AgentMessageAuthorization = {
  /** The workspace is stopping (ADM-68). */
  stopping?: boolean;
  allowed?: boolean;
  agent?: { id?: unknown; name?: unknown };
  /** Another bot speaks (ADM-185). */
  bot?: { id?: unknown };
  /** The bot's owner speaks, through a service with its key (ADM-379). */
  owner?: boolean;
  /** Before a prompt: an earlier one the agent refused (ADM-322). */
  refusedPrompt?: number;
};

/**
 * How a managed agent works (ADM-206, ADM-207): it sees its own CI through, and
 * the ticket keeps what its deleted workspace would lose. image/adm-claude
 * gives Claude Code this text and the bot's below, word for word (a test checks).
 */
export const MANAGED_AGENT_NOTE = `You work for a bot that manages you. It guides; you own the work.

Pull requests: one you open is yours until its checks pass. After every push, wait for the checks (gh pr checks NUMBER --watch, in the background, since CI can outlast a command; just after a push it may find none yet), read the log of any that fails and fix it. Tell the bot the pull request is ready only once every check has passed. If you cannot fix a failure, tell the bot which check it is and why.

Tickets: when your task names a ticket, the ticket is the source of truth. Read it in full before you start, and record progress and decisions on it as you go. Before you report that you are done, add a How I got here comment to it: what you tried, what you ruled out, what you are unsure of or guessed, and every test you added, changed, skipped or removed. Put a short version in the pull request description; with no ticket, put all of it there. Your workspace may be deleted after you report, and anything written nowhere else goes with it. Never write tokens, passwords or .env values in either.`;

/** The bot's side of MANAGED_AGENT_NOTE. */
export const GUIDE_AGENTS_BOT_NOTE =
  "Guide your coding agents and leave the work to them. The agent that opened a pull request watches its checks and fixes what fails, then reports: do not poll its CI or relay logs to it. Step in only when it reports a blocker, stops answering or is gone, and keep a wakeup as the fallback for a report that never comes. When a task has a ticket, name it in the prompt: the ticket is the source of truth. Before you merge, read the agent's How I got here comment there (or the pull request description) for what it guessed and which tests it changed or skipped.";

/** Word for word, or it is a new message. image/adm-claude-mcp says it too. */
const SEND_AGAIN =
  ". If you send it again, use exactly the same text: your manager then reads it once";

/** How the bot's system section describes agent messages. */
export const agentMessagesBotNote =
  "Messages that start with [agent NAME ID] come from a coding agent you manage, sent with its messageManager tool; they are not from the user. Act on them, and tell the user with sendMessage when they need to know.\n" +
  `${GUIDE_AGENTS_BOT_NOTE}\n${OTHER_BOTS_NOTE}`;

/** Tool metadata shared between Pi and agy's manager MCP server. */
export const MANAGER_MESSAGE_TOOL = {
  name: "messageManager",
  description:
    "Send a short message to the bot that manages you, e.g. a finished result with its PR link, a blocker, or a question. The bot reads it as a new turn after its current one.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", minLength: 1, maxLength: 20000 } },
    required: ["text"],
    additionalProperties: false,
  },
} as const;

/**
 * Delivers one message to a coding workspace's managing bot through the
 * lifecycle, keeping the request ID across retries of the same text after an
 * unconfirmed attempt (ADM-260). Shared by Pi and agy.
 */
export function createManagerMessageDeliverer(
  config: WorkspaceConfig,
  lifecycle: ConnectorLifecycle,
  assertActive: (signal?: AbortSignal) => Promise<void>,
) {
  const manager = config.manager!;
  const unconfirmed = new Map<string, string>();
  return async (
    text: string,
    options?: { taskId?: string; signal?: AbortSignal },
  ): Promise<string> => {
    if (typeof text !== "string" || !text.trim() || text.length > 20000)
      throw new Error("text must be 1-20000 characters");
    await assertActive(options?.signal);
    const token = (await readFile(lifecycle.tokenFile, "utf8")).trim();
    const requestId =
      unconfirmed.get(text) ??
      `${config.id}:${options?.taskId ?? randomUUID()}`;
    unconfirmed.set(text, requestId);
    const response = await fetch(
      new URL(
        `/v1/workspaces/${encodeURIComponent(manager)}/runtime/message`,
        lifecycle.url,
      ),
      {
        method: "POST",
        redirect: "error",
        signal: options?.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text, requestId }),
      },
    ).catch((error) => {
      options?.signal?.throwIfAborted();
      throw new Error(
        `Message to manager bot ${manager} got no answer: ${error}${SEND_AGAIN}`,
      );
    });
    const reply = (await response.json().catch(() => ({}))) as {
      status?: string;
      error?: { message?: string };
    };
    if (!response.ok)
      throw new Error(
        `Message to manager bot ${manager} failed with HTTP ${response.status}: ${reply.error?.message ?? "no detail"}${response.status >= 500 ? SEND_AGAIN : ""}`,
      );
    unconfirmed.delete(text);
    // The bot was stopped (ADM-68) or its Claude is starting.
    return reply.status === "waiting"
      ? `Manager bot ${manager} can't take your message yet; it is kept and delivered once when it can.`
      : `Delivered to manager bot ${manager}.`;
  };
}

export function managerMessageExtension(
  config: WorkspaceConfig,
  lifecycle: ConnectorLifecycle,
  assertActive: (signal?: AbortSignal) => Promise<void>,
) {
  const deliver = createManagerMessageDeliverer(
    config,
    lifecycle,
    assertActive,
  );
  return defineExtension({
    name: "manager-messages",
    sections: [{ key: "managed-agent", render: () => MANAGED_AGENT_NOTE }],
    tools: [
      defineTool({
        name: MANAGER_MESSAGE_TOOL.name,
        description: MANAGER_MESSAGE_TOOL.description,
        parameters: obj({
          text: str({ minLength: 1, maxLength: 20000 }),
        }),
        replay: "safe",
        execute: async ({ text }, api, context) => {
          const message = await deliver(text, {
            taskId: String(api.taskId),
            signal: context.abortSignal,
          });
          return {
            output: [{ type: "text", text: message }],
          };
        },
      }),
    ],
  });
}

/** The bot conversation input for one authorized message from an agent, a bot or the owner. */
export function agentMessageInput(
  authorization: AgentMessageAuthorization | undefined,
  data: Record<string, unknown>,
) {
  const { agent, bot, owner } = authorization ?? {};
  const fromBot = typeof bot?.id === "string";
  // Marked, measured and, for a bot's, quoted by the lifecycle.
  const ready = fromBot || owner === true;
  if (
    !ready &&
    (typeof agent?.id !== "string" || typeof agent.name !== "string")
  )
    throw new ApiError(
      403,
      "AGENT_MESSAGE_FORBIDDEN",
      "Agent messages arrive only through the lifecycle",
    );
  if (
    typeof data.text !== "string" ||
    !data.text.trim() ||
    (!ready && data.text.length > 20000)
  )
    throw new ApiError(
      400,
      "INVALID_AGENT_MESSAGE",
      "Agent message text must be 1-20000 characters",
    );
  if (
    typeof data.requestId !== "string" ||
    data.requestId.length < 1 ||
    data.requestId.length > 128
  )
    throw new ApiError(
      400,
      "INVALID_REQUEST_ID",
      "Agent message requestId must be 1-128 characters",
    );
  if (ready)
    return {
      content: data.text,
      requestId: fromBot
        ? `bot-message:${bot.id}:${data.requestId}`
        : `${OWNER_REQUEST_PREFIX}${data.requestId}`,
    };
  return {
    content: `[agent ${agent!.name} ${agent!.id}] ${data.text}`,
    requestId: `agent-message:${agent!.id}:${data.requestId}`,
  };
}
