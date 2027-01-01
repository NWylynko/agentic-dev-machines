import type { ServerResponse } from "node:http";
import type { Context, MiddlewareHandler } from "hono";
import type { HttpBindings } from "@hono/node-server";
import {
  agyAgentUnsupported,
  agyAgentUnsupportedActions,
} from "../agy-agent.ts";
import {
  claudeAgentUnsupported,
  claudeAgentUnsupportedActions,
} from "../claude-agent.ts";
import { answer, createApp } from "../http-app.ts";
import { jsonBodyReader } from "../http-body.ts";
import type { AgentMessageAuthorization } from "../manager-messages.ts";
import type { WorkspaceResources } from "../resources.ts";
import {
  ApiError,
  workspaceIdPattern,
  type WorkspaceConfig,
} from "../types.ts";
import type { Workspace } from "../workspace.ts";

/** What the runner's routes share (ADM-169). main.ts has the one instance. */
export type Runner = {
  stateDirectory: string;
  configs: ReadonlyMap<string, WorkspaceConfig>;
  workspaces: ReadonlyMap<string, Workspace>;
  /** Throws unless this runner still holds the workspace, which still exists. */
  assertActive(id: string, signal?: AbortSignal): Promise<void>;
  /** How often an open stream says that it is still there. */
  eventsKeepaliveMs: number;
  /** Runs one change at a time. */
  serialized<T>(operation: () => Promise<T>): Promise<T>;
  /** After a prompt was taken: clears an earlier refused one (ADM-322). */
  reportPromptTaken(
    id: string,
    authorization: AgentMessageAuthorization | undefined,
  ): void;
};

export type RunnerVariables = {
  /** Aborts when the client is gone before its answer. */
  signal: AbortSignal;
  authorization: AgentMessageAuthorization | undefined;
};
type WorkspaceVariables = RunnerVariables & {
  /** Set by `workspaceId`. */
  id: string;
  /** Set by `activeWorkspace` and `presentWorkspace`. */
  workspace: Workspace;
  /** Both set by resources.ts, for its own routes. */
  resources: WorkspaceResources;
  operation: NonNullable<Awaited<ReturnType<Workspace["extensionOperation"]>>>;
};
type WorkspaceEnvironment = {
  Bindings: HttpBindings;
  Variables: WorkspaceVariables;
};
type WorkspaceContext = Context<WorkspaceEnvironment>;

/** Mounted at /v1/workspaces/:id, after authorization. */
export const workspaceRoutes = () => createApp<WorkspaceVariables>();

export const reply = (c: Context, status: number, value: unknown) => {
  c.header("cache-control", "no-store");
  return answer(c, status, value);
};

export const body = jsonBodyReader(
  {
    tooLarge: () =>
      new ApiError(
        413,
        "BODY_TOO_LARGE",
        "Request body exceeds the route limit",
      ),
    notJson: () =>
      new ApiError(400, "INVALID_JSON", "Request body must be JSON"),
    notAnObject: () =>
      new ApiError(400, "INVALID_BODY", "Request body must be a JSON object"),
  },
  1024 * 1024,
);

/** The workspace ID in a path segment, of a workspace that has an agent. */
export function agentWorkspaceId(
  segment: string,
  configs: Runner["configs"],
): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw new ApiError(
      400,
      "INVALID_ID",
      "Workspace ID must use valid URL encoding",
    );
  }
  if (!workspaceIdPattern.test(id))
    throw new ApiError(400, "INVALID_ID", "Invalid immutable workspace ID");
  if (configs.get(id)?.harness === "none")
    throw new ApiError(
      409,
      "NO_AGENT",
      "This workspace has no agent (harness none); use adm shell or adm exec",
    );
  return id;
}

/** Refuses what a non-Pi agent can't do. Claude bots keep loops and wakeups. */
export function refuseUnsupported(
  workspace: Workspace | undefined,
  action: string,
) {
  const claude = workspace?.claudeCode;
  // A Claude bot keeps its wakeups (TASK-225), armed by its Claude through the
  // bot MCP server (target claude), and its loops (ADM-202).
  const botSchedule =
    ["wakeup", "loops", "loops/delete"].includes(action) &&
    claude?.config.role === "bot";
  if (claude && claudeAgentUnsupportedActions.has(action) && !botSchedule)
    throw claudeAgentUnsupported(action);
  if (workspace?.agy && agyAgentUnsupportedActions.has(action))
    throw agyAgentUnsupported(action);
}

/** For a known path, with a method that it has no route for. */
export const notImplemented = () => {
  throw new ApiError(404, "NOT_FOUND", "Endpoint is not implemented");
};

/** For a route that has checks of its own after the ID (`id`). */
export const workspaceId =
  (runner: Runner): MiddlewareHandler<{ Variables: WorkspaceVariables }> =>
  async (c, next) => {
    c.set("id", agentWorkspaceId(c.req.path.split("/")[3]!, runner.configs));
    await next();
  };

export function openedWorkspace(
  runner: Runner,
  id: string,
  message = "Unknown workspace",
) {
  const workspace = runner.workspaces.get(id);
  if (!workspace) throw new ApiError(404, "WORKSPACE_NOT_FOUND", message);
  return workspace;
}

/**
 * For a route that asks nothing of the lifecycle about an open workspace: a
 * deleted one is open too.
 */
export const presentWorkspace =
  (runner: Runner): MiddlewareHandler<{ Variables: WorkspaceVariables }> =>
  async (c, next) => {
    const id = agentWorkspaceId(c.req.path.split("/")[3]!, runner.configs);
    if (!runner.workspaces.has(id))
      await runner.assertActive(id, c.get("signal"));
    c.set("workspace", openedWorkspace(runner, id));
    await next();
  };

/**
 * Node's own response, for a route that streams. It returns
 * `RESPONSE_ALREADY_SENT`; an error it throws after that ends the stream.
 */
export const nodeResponse = (c: Context) =>
  (c.env as HttpBindings).outgoing as ServerResponse;

/**
 * For a route that needs its workspace open and still this runner's: every
 * check in the order that decides which error a request gets.
 */
export const activeWorkspace =
  (runner: Runner): MiddlewareHandler<{ Variables: WorkspaceVariables }> =>
  async (c, next) => {
    const [, , , segment, ...action] = c.req.path.split("/");
    const id = agentWorkspaceId(segment!, runner.configs);
    const workspace = runner.workspaces.get(id);
    refuseUnsupported(workspace, action.join("/"));
    await runner.assertActive(id, c.get("signal"));
    c.set("workspace", openedWorkspace(runner, id));
    await next();
  };

/**
 * After `workspaceId`: a non-Pi agent's (Claude Code or agy) own answer, before
 * the checks of a Pi agent's.
 */
export const externalAgentAnswer =
  (
    runner: Runner,
    answer: (
      c: WorkspaceContext,
      agent: NonNullable<Workspace["externalAgent"]>,
    ) => Promise<Response>,
  ): MiddlewareHandler<WorkspaceEnvironment> =>
  async (c, next) => {
    const agent = runner.workspaces.get(c.get("id"))?.externalAgent;
    if (agent) return answer(c, agent);
    await next();
  };

/**
 * After `workspaceId`: a Claude agent's own answer, before the checks of a Pi
 * agent's.
 */
export const claudeAnswer =
  (
    runner: Runner,
    answer: (
      c: WorkspaceContext,
      claudeCode: NonNullable<Workspace["claudeCode"]>,
    ) => Promise<Response>,
  ): MiddlewareHandler<WorkspaceEnvironment> =>
  async (c, next) => {
    const claudeCode = runner.workspaces.get(c.get("id"))?.claudeCode;
    if (claudeCode) return answer(c, claudeCode);
    await next();
  };

/** Answers with what `operation` returns, once every change before it is done. */
export const change = (
  runner: Runner,
  c: WorkspaceContext,
  operation: (workspace: Workspace) => Promise<unknown>,
  status = 200,
) =>
  runner.serialized(async () => {
    const workspace = c.get("workspace");
    await runner.assertActive(workspace.config.id, c.get("signal"));
    return reply(c, status, await operation(workspace));
  });
