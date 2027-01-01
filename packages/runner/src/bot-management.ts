import { readFile } from "node:fs/promises";

export type RuntimeWorkspace = {
  id: string;
  name: string;
  role: "coding";
  phase: string;
  namespace: string;
  /** pi or claude (TASK-141). */
  harness?: string;
  /** The bot this agent reports to with messageManager (TASK-140/161). */
  manager?: string | null;
  /** Since when it has been stopped, in Unix seconds (ADM-68). */
  stopped_at?: number | null;
  /** Its stop is the lifecycle's own, for idleness (ADM-198). */
  idle_stop?: boolean;
  /** Prompts delivered once it is ready. */
  waiting_prompts?: number;
  runtime_status?: {
    podIP?: string;
    podPhase?: string;
    /** Without a podPhase: why nobody read its Pod (ADM-315). */
    error?: string;
    /** The nodes with its files, all down (ADM-295); activity.error says so. */
    waitsForNodes?: string[];
    ready?: boolean;
    /** How long it has been idle, or why it doesn't count as idle. */
    idle?: { forSeconds: number; blockedBy?: string[] };
    /** What it waits for with its turn over (ADM-307). */
    waitsFor?: { kind: string; seconds: number; commands?: string[] };
    activity?: {
      status?: string;
      error?: string;
      /** A waiting Claude Code agent's AskUserQuestion (TASK-161). */
      pendingQuestions?: unknown[];
      /** Queued for a coding-agent slot (ADM-184): place in line, 1 is next. */
      place?: number;
      waiting?: number;
    };
  };
};

/** A prompt an agent that isn't up takes once it is ready (ADM-68). */
export type WaitingPrompt = {
  message: string;
  requestId: string;
  whenBusy: "steer" | "followUp" | "reject";
  conversation?: "continue" | "clear";
};

/**
 * Stopped, on its way back up, or going down only because it was idle: a
 * start operation takes its prompts.
 */
export function agentNeedsStart(agent: RuntimeWorkspace | undefined) {
  if (agent?.phase === "stopping") return agent.idle_stop === true;
  return !!agent?.stopped_at && agent.phase !== "deleting";
}

/** All that one bot sees of another (ADM-185). */
export type OtherBot = {
  id: string;
  name: string;
  harness: string;
  status: string;
};

export type BotAgentManagement = {
  list(signal?: AbortSignal): Promise<RuntimeWorkspace[]>;
  status(id: string, signal?: AbortSignal): Promise<unknown>;
  history(
    id: string,
    page: { after: number; limit: number } | { last: number },
    signal?: AbortSignal,
  ): Promise<unknown>;
  prompt(
    id: string,
    message: string,
    requestId: string,
    whenBusy: "steer" | "followUp" | "reject",
    conversation: "continue" | "clear" | undefined,
    signal?: AbortSignal,
  ): Promise<unknown>;
  resume(id: string, signal?: AbortSignal): Promise<unknown>;
  abort(
    id: string,
    background: boolean,
    signal?: AbortSignal,
  ): Promise<unknown>;
  saveGoal(
    id: string,
    value: unknown,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  saveLoop(
    id: string,
    value: unknown,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  changeModel(
    id: string,
    provider: string,
    modelId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  createAgent(
    operationId: string,
    spec: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  destroyAgent(
    operationId: string,
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
  /** ADM-68: scale it to 0, keeping its work. */
  stopAgent(
    operationId: string,
    workspaceId: string,
    force: boolean,
    signal?: AbortSignal,
  ): Promise<unknown>;
  startAgent(
    operationId: string,
    workspaceId: string,
    prompt: WaitingPrompt | undefined,
    signal?: AbortSignal,
  ): Promise<unknown>;
  operationStatus(operationId: string, signal?: AbortSignal): Promise<unknown>;
  /** TASK-161: become the manager of an agent whose manager bot is deleted. */
  adopt(id: string, signal?: AbortSignal): Promise<unknown>;
  listBots(signal?: AbortSignal): Promise<OtherBot[]>;
  /** `bot` is a name or an ID. */
  messageBot(
    bot: string,
    text: string,
    requestId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
};

/** Actions that the agent would do twice when a tool is called twice. */
const NEW_REQUEST_EACH_CALL = new Set(["prompt", "goal", "loop"]);

export function botAgentManagementFromEnvironment(config: {
  lifecycleUrl?: string;
  tokenFile?: string;
  runtimePort?: string;
}): BotAgentManagement {
  const lifecycleUrl = config.lifecycleUrl?.trim();
  const tokenFile = config.tokenFile;
  const runtimePort = Number(config.runtimePort ?? 7432);
  if (!Number.isInteger(runtimePort) || runtimePort < 1 || runtimePort > 65535)
    throw new Error("ADM_RUNTIME_PORT must be a valid TCP port");

  async function token() {
    if (!tokenFile)
      throw new Error(
        "Runner --token-file is required for bot agent management",
      );
    const value = (await readFile(tokenFile, "utf8")).trim();
    if (!value || value.includes("\n"))
      throw new Error("Projected lifecycle identity token is empty or invalid");
    return value;
  }

  async function request(
    url: string | undefined,
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = 15000,
  ) {
    if (!url)
      throw new Error("ADM_LIFECYCLE_URL is required for bot agent management");
    const response = await fetch(new URL(path, url), {
      method,
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${await token()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let value: unknown = {};
    if (text) {
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error(`${method} ${path} returned invalid JSON`);
      }
    }
    if (!response.ok) {
      const detail =
        value && typeof value === "object" && "error" in value
          ? (value as { error?: { message?: unknown } }).error?.message
          : undefined;
      throw new Error(
        `${method} ${path} failed with HTTP ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`,
      );
    }
    return value;
  }

  async function target(
    id: string,
    action: string,
    path: string,
    method = "GET",
    body?: unknown,
    signal?: AbortSignal,
  ) {
    const encodedId = encodeURIComponent(id);
    await request(
      lifecycleUrl,
      `/v1/workspaces/${encodedId}/runtime/authorize`,
      "POST",
      { action },
      signal,
    );
    const directory = await request(
      lifecycleUrl,
      "/v1/runtime/workspaces",
      "GET",
      undefined,
      signal,
    );
    if (!Array.isArray(directory))
      throw new Error(
        "Lifecycle runtime directory returned an invalid response",
      );
    const workspace = directory.find(
      (entry): entry is RuntimeWorkspace =>
        !!entry &&
        typeof entry === "object" &&
        (entry as RuntimeWorkspace).id === id,
    );
    const { podIP, podPhase, waitsForNodes, activity, ...status } =
      workspace?.runtime_status ?? {};
    // Its Pod wasn't read, so it isn't known to be gone (ADM-317), or can't
    // answer before its node is back.
    const error = waitsForNodes
      ? activity?.error
      : podPhase
        ? undefined
        : status.error;
    if (error)
      throw new Error(
        `Could not reach coding agent ${workspace!.name} (${id}): ${error}. ${
          NEW_REQUEST_EACH_CALL.has(action)
            ? "This try sent it nothing. The agent takes another call as a new request. If an earlier try may have arrived, look with monitorAgent first; otherwise trying again is safe."
            : "Trying again is safe."
        }`,
      );
    if (!podIP)
      throw new Error(`Coding workspace ${id} has no routable Pod IP`);
    const host = podIP.includes(":") ? `[${podIP}]` : podIP;
    return request(
      `http://${host}:${runtimePort}`,
      `/v1/workspaces/${encodedId}${path}`,
      method,
      body,
      signal,
    );
  }

  return {
    async list(signal) {
      const value = await request(
        lifecycleUrl,
        "/v1/runtime/workspaces",
        "GET",
        undefined,
        signal,
      );
      if (!Array.isArray(value))
        throw new Error(
          "Lifecycle runtime directory returned an invalid response",
        );
      return value as RuntimeWorkspace[];
    },
    status: (id, signal) => target(id, "read", "", "GET", undefined, signal),
    history: (id, page, signal) =>
      target(
        id,
        "read",
        `/history?${"last" in page ? `last=${page.last}` : `after=${page.after}&limit=${page.limit}`}&diagnostics=true`,
        "GET",
        undefined,
        signal,
      ),
    prompt: (id, message, requestId, whenBusy, conversation, signal) =>
      target(
        id,
        "prompt",
        "/input",
        "POST",
        {
          message,
          requestId,
          whenBusy,
          ...(conversation ? { conversation } : {}),
        },
        signal,
      ),
    resume: (id, signal) => target(id, "resume", "/resume", "POST", {}, signal),
    abort: (id, background, signal) =>
      target(id, "abort", "/abort", "POST", { background }, signal),
    saveGoal: (id, value, requestId, signal) =>
      target(id, "goal", "/goals", "POST", { requestId, value }, signal),
    saveLoop: (id, value, requestId, signal) =>
      target(id, "loop", "/loops", "POST", { requestId, value }, signal),
    changeModel: (id, provider, modelId, signal) =>
      target(id, "model", "/model", "PUT", { provider, modelId }, signal),
    createAgent: (operationId, spec, signal) =>
      request(
        lifecycleUrl,
        "/v1/runtime/operations",
        "POST",
        { operationId, kind: "create", spec },
        signal,
      ),
    destroyAgent: (operationId, workspaceId, signal) =>
      request(
        lifecycleUrl,
        "/v1/runtime/operations",
        "POST",
        { operationId, kind: "delete", workspaceId },
        signal,
      ),
    stopAgent: (operationId, workspaceId, force, signal) =>
      request(
        lifecycleUrl,
        "/v1/runtime/operations",
        "POST",
        { operationId, kind: "stop", workspaceId, force },
        signal,
      ),
    startAgent: (operationId, workspaceId, prompt, signal) =>
      request(
        lifecycleUrl,
        "/v1/runtime/operations",
        "POST",
        {
          operationId,
          kind: "start",
          workspaceId,
          ...(prompt ? { prompt } : {}),
        },
        signal,
      ),
    adopt: (id, signal) =>
      request(
        lifecycleUrl,
        `/v1/workspaces/${encodeURIComponent(id)}/runtime/adopt`,
        "POST",
        {},
        signal,
      ),
    listBots: async (signal) =>
      (await request(
        lifecycleUrl,
        "/v1/runtime/bots",
        "GET",
        undefined,
        signal,
      )) as OtherBot[],
    messageBot: async (bot, text, requestId, signal) => {
      // Not a name at all: the path would match no route.
      if (!/^[a-z0-9-]+$/i.test(bot))
        throw new Error(
          `there is no bot ${JSON.stringify(bot)}; listBots shows the bots you can message`,
        );
      return request(
        lifecycleUrl,
        `/v1/workspaces/${encodeURIComponent(bot)}/runtime/message`,
        "POST",
        { text, requestId },
        signal,
        // The lifecycle gives the receiver 25 s.
        30000,
      );
    },
    operationStatus: (operationId, signal) =>
      request(
        lifecycleUrl,
        `/v1/runtime/operations/${encodeURIComponent(operationId)}`,
        "GET",
        undefined,
        signal,
      ),
  };
}
