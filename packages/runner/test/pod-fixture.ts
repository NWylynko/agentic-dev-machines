// Lifecycle-owned Pod runners for end-to-end tests. The fake lifecycle grants
// each registered workspace its own lease and authorizes callers by their
// projected identity token, as the controller does after TokenReview. Runtime
// connector routes are forwarded to a real connector authority, exactly as the
// controller proxies them, after the same identity check.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { nextHistoryEvent } from "./attach-stream.ts";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const main = new URL("../src/main.ts", import.meta.url).pathname;

export async function startPodLifecycle({
  authorityUrl,
}: {
  authorityUrl: string;
}) {
  const identities = new Map<string, { id: string; role: "coding" | "bot" }>();
  const connectorRequests: { sourceId: string; path: string }[] = [];
  const agentsFileRequests: { sourceId: string; path: string }[] = [];
  let failAgentsFile = false;
  /** Agents file requests get no answer until it resolves. */
  let holdAgentsFile: Promise<void> | undefined;
  /** Every connector request answers 503. */
  let failConnectors = false;
  /** Connector requests get no answer until it resolves: a slow lifecycle. */
  let holdConnectors: Promise<void> | undefined;
  /** Pods' Claude login requests wait for it: a login that arrives late. */
  let holdClaudeLogin: Promise<void> | undefined;
  /** Refuses the lease checks runners make before each admission. */
  let rejectLeaseChecks = false;
  /** The workspaces' phase is `starting`: prompts may wait (ADM-68). */
  let starting = false;
  /** What agents reported (ADM-248), and what each report is answered. */
  const activityReports: {
    sourceId: string;
    status: number;
    state: string;
    reportId: string;
    agoMs: number;
  }[] = [];
  let activityStatus = 200;
  /** Model requests the runner reported (ADM-373), and the answer it got. */
  const tokenReports: {
    sourceId: string;
    status: number;
    requests: Record<string, string | number>[];
  }[] = [];
  let tokenUseStatus = 200;
  /** The refused prompt `runtime/authorize` names (ADM-322). */
  let refusedPrompt: number | undefined;
  const promptsTaken: { sourceId: string; refusedPrompt: number }[] = [];
  /** A report of a taken prompt is answered with this, once it resolves. */
  let promptTakenStatus: number | Promise<number> = 200;
  /** Messages delivered to a managing bot via /v1/workspaces/MANAGER/runtime/message. */
  const managerMessages: {
    sourceId: string;
    manager: string;
    text: string;
    requestId: string;
  }[] = [];
  let managerMessageResponse:
    | { status: number; body: Record<string, unknown> }
    | ((entry: {
        sourceId: string;
        manager: string;
        text: string;
        requestId: string;
      }) => { status: number; body: Record<string, unknown> }) = {
    status: 202,
    body: { status: "admitted" },
  };
  const server = createServer(async (request, response) => {
    const headers = { "content-type": "application/json" };
    const source = identities.get(
      request.headers.authorization?.replace(/^Bearer /, "") ?? "",
    );
    const requestUrl = request.url ?? "/";
    let raw = "";
    for await (const chunk of request) raw += chunk;
    if (!source)
      return response
        .writeHead(403, headers)
        .end(JSON.stringify({ error: { message: "forbidden" } }));
    const sourceId = source.id;
    if (request.method === "GET" && requestUrl === "/v1/runtime/agents-file") {
      if (source.role !== "coding")
        return response.writeHead(403, headers).end(
          JSON.stringify({
            error: {
              message: "shared agents file is restricted to coding workspaces",
            },
          }),
        );
      agentsFileRequests.push({ sourceId, path: requestUrl });
      await holdAgentsFile;
      if (failAgentsFile)
        return response.writeHead(503, headers).end(
          JSON.stringify({
            error: { message: "agents file authority is down" },
          }),
        );
      const upstream = await fetch(authorityUrl + requestUrl);
      return response
        .writeHead(upstream.status, headers)
        .end(await upstream.text());
    }
    if (
      request.method === "POST" &&
      requestUrl === "/v1/runtime/claude/credentials"
    ) {
      await holdClaudeLogin;
      const upstream = await fetch(authorityUrl + requestUrl, {
        method: "POST",
      });
      return response
        .writeHead(upstream.status, headers)
        .end(await upstream.text());
    }
    if (
      request.method === "POST" &&
      requestUrl.startsWith("/v1/runtime/connectors/")
    ) {
      connectorRequests.push({ sourceId, path: requestUrl });
      await holdConnectors;
      if (failConnectors)
        return response
          .writeHead(503, headers)
          .end(JSON.stringify({ error: { message: "connectors are down" } }));
      const upstream = await fetch(authorityUrl + requestUrl, {
        method: "POST",
        headers,
        body: raw,
      });
      return response
        .writeHead(upstream.status, headers)
        .end(await upstream.text());
    }
    const runtime =
      /^\/v1\/workspaces\/([^/]+)\/runtime\/(authorize|lease|lease\/renew|check|activity|token-use|prompt-taken|message)$/.exec(
        requestUrl,
      );
    if (request.method === "POST" && runtime) {
      const value = raw ? JSON.parse(raw) : {};
      if (runtime[2] === "authorize")
        return response
          .writeHead(200, headers)
          .end(JSON.stringify({ allowed: true, refusedPrompt }));
      if (runtime[2] === "message") {
        const entry = {
          sourceId,
          manager: decodeURIComponent(runtime[1]!),
          text: String(value.text ?? ""),
          requestId: String(value.requestId ?? ""),
        };
        managerMessages.push(entry);
        const answer =
          typeof managerMessageResponse === "function"
            ? managerMessageResponse(entry)
            : managerMessageResponse;
        return response
          .writeHead(answer.status, headers)
          .end(JSON.stringify(answer.body));
      }
      if (decodeURIComponent(runtime[1]!) !== sourceId)
        return response
          .writeHead(403, headers)
          .end(JSON.stringify({ error: { message: "not authorized" } }));
      if (runtime[2] === "check" && rejectLeaseChecks)
        return response.writeHead(403, headers).end(
          JSON.stringify({
            error: { message: "the lease moved to another" },
          }),
        );
      if (runtime[2] === "activity") {
        activityReports.push({ sourceId, status: activityStatus, ...value });
        return response
          .writeHead(activityStatus, headers)
          .end(JSON.stringify({ recorded: true }));
      }
      if (runtime[2] === "token-use") {
        tokenReports.push({ sourceId, status: tokenUseStatus, ...value });
        return response
          .writeHead(tokenUseStatus, headers)
          .end(JSON.stringify({ recorded: value.requests.length, refused: 0 }));
      }
      if (runtime[2] === "prompt-taken") {
        promptsTaken.push({ sourceId, ...value });
        return response
          .writeHead(await promptTakenStatus, headers)
          .end(JSON.stringify({ cleared: true }));
      }
      return response.writeHead(200, headers).end(
        JSON.stringify({
          workspaceId: sourceId,
          holder: value.holder,
          fencingToken: 1,
          expiresAt: Math.floor(Date.now() / 1000) + 60,
          valid: true,
          starting,
        }),
      );
    }
    response
      .writeHead(404, headers)
      .end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    identities,
    connectorRequests,
    agentsFileRequests,
    activityReports,
    set activityStatus(value: number) {
      activityStatus = value;
    },
    tokenReports,
    set tokenUseStatus(value: number) {
      tokenUseStatus = value;
    },
    promptsTaken,
    managerMessages,
    set managerMessageResponse(value: typeof managerMessageResponse) {
      managerMessageResponse = value;
    },
    set refusedPrompt(value: number | undefined) {
      refusedPrompt = value;
    },
    set promptTakenStatus(value: number | Promise<number>) {
      promptTakenStatus = value;
    },
    get failAgentsFile() {
      return failAgentsFile;
    },
    set failAgentsFile(value: boolean) {
      failAgentsFile = value;
    },
    set holdAgentsFile(value: Promise<void> | undefined) {
      holdAgentsFile = value;
    },
    set failConnectors(value: boolean) {
      failConnectors = value;
    },
    set holdConnectors(value: Promise<void> | undefined) {
      holdConnectors = value;
    },
    set holdClaudeLogin(value: Promise<void> | undefined) {
      holdClaudeLogin = value;
    },
    set rejectLeaseChecks(value: boolean) {
      rejectLeaseChecks = value;
    },
    set starting(value: boolean) {
      starting = value;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export type PodLifecycle = Awaited<ReturnType<typeof startPodLifecycle>>;
export type RunnerEvent = {
  seq: number;
  kind: string;
  data: Record<string, any>;
};

/** Start one runner process that owns a single mounted Pod workspace. */
export async function startPodRunner(
  root: string,
  lifecycle: PodLifecycle,
  {
    id,
    name,
    role,
    model = true,
    env = {},
    repositories = false,
    harness,
    cwd,
    hiddenTools,
    browserUrl,
    manager,
  }: {
    id: string;
    name: string;
    role: "coding" | "bot";
    model?: boolean;
    env?: Record<string, string>;
    repositories?: boolean;
    /** "claude": Claude Code in tmux; "agy": agy over ACP. */
    harness?: "claude" | "agy";
    cwd?: string;
    /** CONNECTOR:TOOL, as the lifecycle writes them from a template (ADM-84). */
    hiddenTools?: string[];
    /** Remote Playwright MCP URL for a bot's browser (ADM-403). */
    browserUrl?: string;
    /** Immutable ID of the managing bot (TASK-140). */
    manager?: string;
  },
) {
  const directory = join(root, id);
  await mkdir(directory, { recursive: true });
  const token = `identity-${id}`;
  const tokenFile = join(directory, "projected-token");
  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });
  lifecycle.identities.set(token, { id, role });
  const workspaceConfig = join(directory, "workspace.json");
  await writeFile(
    workspaceConfig,
    JSON.stringify({
      id,
      name,
      role,
      environment: "pod",
      localRoot: join(directory, role === "coding" ? "repos" : "home"),
      ...(model
        ? {
            model:
              harness === "agy"
                ? { provider: "agy", id: "gemini-4-neon-high" }
                : { provider: "faux", id: "faux-1" },
          }
        : {}),
      ...(repositories ? { repositories: true } : {}),
      ...(harness ? { harness } : {}),
      ...(cwd ? { cwd } : {}),
      ...(hiddenTools ? { hiddenTools } : {}),
      ...(browserUrl ? { browserUrl } : {}),
      ...(manager ? { manager } : {}),
    }),
    { mode: 0o600 },
  );
  const child = spawn(
    process.execPath,
    [
      main,
      "--port",
      "0",
      "--state-dir",
      join(directory, "state"),
      "--token-file",
      tokenFile,
      "--workspace-config",
      workspaceConfig,
      "--lifecycle-url",
      lifecycle.url,
      "--pod-uid",
      randomUUID(),
      "--provider",
      "faux",
      ...(model ? ["--model", "faux-1"] : []),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...withoutHostAdmEnvironment(), HOME: directory, ...env },
    },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const url = await new Promise<string>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Runner exited ${code}: ${errors}`)),
    );
    lines.on("line", (line) => {
      try {
        const value = JSON.parse(line);
        if (value.ready) resolve(value.url);
      } catch {
        /* Other stdout is diagnostic. */
      }
    });
  });
  const path = `/v1/workspaces/${id}`;
  return {
    id,
    url,
    directory,
    tokenFile,
    workspaceConfig,
    get errors() {
      return errors;
    },
    async request(
      suffix = "",
      method = "GET",
      body?: unknown,
    ): Promise<{ status: number; body: any }> {
      const response = await fetch(url + path + suffix, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    },
    /** Wait for a history event after `after` that satisfies `predicate`. */
    event(
      predicate: (event: RunnerEvent) => boolean,
      after = 0,
    ): Promise<RunnerEvent> {
      return nextHistoryEvent(url, path, predicate, {
        after,
        diagnostics: true,
        headers: { authorization: `Bearer ${token}` },
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await exited;
      }
      lines.close();
    },
  };
}
