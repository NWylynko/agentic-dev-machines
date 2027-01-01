// The MCP connectors one workspace was given (the lifecycle leaves out the
// rest, ADM-218), inside its runtime. The cluster authority owns registration
// and OAuth; this runtime reads its token-free
// catalog on the way into a turn, at most once per CONNECTOR_CHECK_INTERVAL_MS
// (ADM-177), and tells the agent what is there and what needs sign-in.
// For Pi it also keeps one Streamable HTTP session per signed-in connector and
// offers every connector tool to the agent. Each call asks the authority for a
// current access token, so a removed or signed-out connector fails visibly
// even before its tools are withdrawn.
// Claude Code keeps its own sessions (image/adm-claude-mcp), so for a Claude
// workspace this only reads the catalog and renders the note its
// UserPromptSubmit hook delivers (`/notes`, image/adm-claude-notes).
import { readFile } from "node:fs/promises";
import {
  JSON_RPC_ERROR_CODES,
  McpClient,
  McpConnectionClosedError,
  McpError,
  McpHttpError,
  McpSessionExpiredError,
  StreamableHttpTransport,
  toLlmContent,
  type Tool,
} from "@earendil-works/pi-mcp";
import {
  defineExtension,
  defineTool,
  type createRegistry,
} from "@earendil-works/pi-durable";
import { connectorToolPrefix } from "./connector-authority.ts";

/**
 * How old the last connector check may be when a turn starts, for Pi and
 * Claude alike. Prompts, agent reports and loops often come in bursts, and one
 * check serves a burst. Yet it is shorter than the round trip it matters for:
 * an agent says a connector needs sign-in, a person signs in with the browser
 * and prompts again, and that prompt has to see it. Checked only on the way
 * into a turn, never by a timer. The variable is for tests.
 */
export const CONNECTOR_CHECK_INTERVAL_MS = Number(
  process.env.ADM_CONNECTOR_CHECK_INTERVAL_MS ?? 30_000,
);
/**
 * The longest a turn waits for its check. A slower one goes on without the
 * turn, which starts with what the last check found.
 */
const CONNECTOR_CHECK_WAIT_MS = 5_000;

export type ConnectorLifecycle = { url: string; tokenFile: string };

type CatalogEntry = {
  name: string;
  url: string;
  revision: number;
  signedIn: boolean;
  error?: string;
};

type ConnectorConnection = {
  name: string;
  url: string;
  revision: number;
  status: "connected" | "sign_in_required" | "error";
  error?: string;
  client?: McpClient;
  tools: Tool[];
  accessToken?: string;
};

type ConnectAttempt = { url: string; revision: number; done: Promise<void> };

export type ConnectorStatus = {
  name: string;
  status: ConnectorConnection["status"];
  tools: number;
  error?: string;
};

/** Current catalog view of a connector, for agy's MCP proxy (ADM-393). */
export type ConnectorCatalogView = {
  name: string;
  url: string;
  revision: number;
  status: ConnectorConnection["status"];
  error?: string;
};

/** Whether an MCP call error means the transport or server session is gone. */
export function isMcpConnectionLost(error: unknown): boolean {
  if (
    error instanceof McpSessionExpiredError ||
    error instanceof McpConnectionClosedError ||
    error instanceof TypeError ||
    (error instanceof McpHttpError && error.status === 404)
  )
    return true;
  return (
    error instanceof McpError &&
    error.code === JSON_RPC_ERROR_CODES.internalError &&
    error.message.startsWith("MCP response stream failed:")
  );
}

/** Readable single-line error text, including Node fetch's cause when present. */
export function describeMcpError(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 2000);
  const cause =
    error.cause instanceof Error
      ? error.cause.message
      : typeof error.cause === "object" &&
          error.cause !== null &&
          "code" in error.cause
        ? String((error.cause as { code?: unknown }).code)
        : undefined;
  return (
    cause && !error.message.includes(cause)
      ? `${error.message}: ${cause}`
      : error.message
  ).slice(0, 2000);
}

/** One MCP server tool as an agent tool; shared by connectors and the browser. */
export function defineMcpTool(options: {
  tool: Tool;
  name: string;
  description: string;
  assertActive: (signal?: AbortSignal) => Promise<void>;
  /** Returns the live client or throws the readable reason the tool is unavailable. */
  prepare: (signal?: AbortSignal) => Promise<McpClient>;
  /** Which errors mean the session is lost; defaults to expired or closed. */
  isLost?: (error: unknown) => boolean;
  /** The session died during a call; returns the error the agent sees. */
  onLost: (client: McpClient, error: unknown) => unknown;
}) {
  const { tool } = options;
  return defineTool({
    name: options.name,
    description: options.description,
    parameters: {
      ...tool.inputSchema,
      type: "object",
      properties: tool.inputSchema.properties ?? {},
    } as never,
    callers: ["model", "tools"],
    replay: tool.annotations?.readOnlyHint ? "safe" : "unsafe",
    execute: async (args, _api, context) => {
      await options.assertActive(context.abortSignal);
      const client = await options.prepare(context.abortSignal);
      try {
        const result = await client.callTool(
          tool.name,
          args as Record<string, unknown>,
          { signal: context.abortSignal },
        );
        return {
          output: toLlmContent(result),
          isError: result.isError === true,
        };
      } catch (error) {
        const lost = options.isLost
          ? options.isLost(error)
          : error instanceof McpSessionExpiredError ||
            error instanceof McpConnectionClosedError;
        throw lost ? options.onLost(client, error) : error;
      }
    },
  });
}

class ConnectorSignInRequired extends Error {}

export function connectorLifecycleFromEnvironment(options: {
  lifecycleUrl?: string;
  tokenFile?: string;
}): ConnectorLifecycle | undefined {
  return options.lifecycleUrl && options.tokenFile
    ? { url: options.lifecycleUrl, tokenFile: options.tokenFile }
    : undefined;
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(
    0,
    2000,
  );
}

const CONNECTORS_INTRODUCTION =
  "These are the MCP connectors this workspace was given from its ADM installation, normally fixed when the workspace is created (`adm create --mcp` or `--with-mcp`), so one that is missing may need a new workspace. The user adds one to the installation with `adm mcp add NAME URL` and signs in with `adm mcp login NAME`; you cannot add or sign in to connectors yourself, so ask the user when one is missing or needs sign-in.";

/** The same words for both harnesses. */
const unavailableLine = (connection: ConnectorConnection) =>
  `- ${connection.name}: unavailable. ${connection.error ?? ""}`.trim();

export class WorkspaceConnectors {
  private connections = new Map<string, ConnectorConnection>();
  /** The sessions being opened, by connector name; a newer one replaces it. */
  private connecting = new Map<string, ConnectAttempt>();
  private reading?: Promise<void>;
  private catalogError?: string;
  private catalogRead = false;
  private closed = false;
  /** When the last check started (monotonic); unset: the next turn checks. */
  private checkedAt?: number;
  private lifecycle: ConnectorLifecycle;
  private registry?: ReturnType<typeof createRegistry>;
  private assertActive: (signal?: AbortSignal) => Promise<void>;
  private hiddenTools: ReadonlySet<string>;

  /**
   * `registry` gets Pi's tools and prompt section; none for Claude Code.
   * `hiddenTools` (CONNECTOR:TOOL, from the workspace's template, ADM-84) never
   * become tools; image/adm-claude denies the same ones to Claude Code.
   */
  constructor(
    lifecycle: ConnectorLifecycle,
    registry: ReturnType<typeof createRegistry> | undefined,
    assertActive: (signal?: AbortSignal) => Promise<void>,
    hiddenTools: readonly string[] = [],
  ) {
    this.lifecycle = lifecycle;
    this.registry = registry;
    this.assertActive = assertActive;
    this.hiddenTools = new Set(hiddenTools);
    this.install();
  }

  status(): ConnectorStatus[] {
    return [...this.connections.values()].map((connection) => ({
      name: connection.name,
      status: connection.status,
      tools: connection.status === "connected" ? connection.tools.length : 0,
      ...(connection.error ? { error: connection.error } : {}),
    }));
  }

  /** Snapshot of the connectors currently known to this workspace. */
  catalogEntries(): ConnectorCatalogView[] {
    return [...this.connections.values()].map((connection) => ({
      name: connection.name,
      url: connection.url,
      revision: connection.revision,
      status: connection.status,
      ...(connection.error ? { error: connection.error } : {}),
    }));
  }

  /**
   * On the way into a turn: check the installation's connectors unless the
   * last check is recent. A failed check counts too, so a lifecycle that is
   * down holds up at most one turn per interval.
   */
  async refresh(): Promise<void> {
    if (
      this.checkedAt !== undefined &&
      performance.now() - this.checkedAt < CONNECTOR_CHECK_INTERVAL_MS
    )
      return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.reconcile(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CONNECTOR_CHECK_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Bring this runtime's connectors up to date with the installation. Reading
   * the catalog never waits for a session that is still being opened, so a
   * slow connector server doesn't hide another connector's sign-out.
   */
  async reconcile(): Promise<void> {
    this.checkedAt = performance.now();
    this.reading ??= this.applyCatalog().finally(() => {
      this.reading = undefined;
    });
    await this.reading;
    await Promise.all([...this.connecting.values()].map(({ done }) => done));
  }

  async close() {
    this.closed = true;
    const connections = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(
      connections.map((connection) => connection.client?.close()),
    );
  }

  private async request(path: string, body: unknown, signal?: AbortSignal) {
    const token = (await readFile(this.lifecycle.tokenFile, "utf8")).trim();
    if (!token) throw new Error("Projected lifecycle identity token is empty");
    const response = await fetch(
      `${this.lifecycle.url.replace(/\/$/, "")}/v1/runtime/connectors/${path}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
          : AbortSignal.timeout(15_000),
      },
    );
    const value = (await response.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    if (response.status === 401)
      throw new ConnectorSignInRequired(
        value.error?.message ?? "MCP connector needs sign-in",
      );
    if (!response.ok)
      throw new Error(
        value.error?.message ??
          `MCP connector request ${path} failed (${response.status})`,
      );
    return value as any;
  }

  /** Ask the authority for a current access token; it refreshes centrally. */
  private async refreshAccessToken(
    connection: ConnectorConnection,
    rejectedToken?: string,
    signal?: AbortSignal,
  ) {
    const value = await this.request(
      "token",
      { name: connection.name, ...(rejectedToken ? { rejectedToken } : {}) },
      signal,
    );
    connection.accessToken = value.accessToken;
  }

  private async connect(entry: CatalogEntry): Promise<ConnectorConnection> {
    const connection: ConnectorConnection = {
      name: entry.name,
      url: entry.url,
      revision: entry.revision,
      status: "sign_in_required",
      tools: [],
    };
    if (!this.registry) {
      connection.status = "connected";
      return connection;
    }
    try {
      await this.refreshAccessToken(connection);
      const client = new McpClient({ name: `adm-${entry.name}`, version: "1" });
      connection.client = client;
      client.onClose(() => {
        if (this.connections.get(entry.name) !== connection) return;
        connection.client = undefined;
        connection.status = "error";
        connection.error = `MCP connector ${entry.name} disconnected; it reconnects on the next turn`;
        this.checkedAt = undefined;
      });
      await client.connect(
        new StreamableHttpTransport({
          url: entry.url,
          openGetStream: false,
          authProvider: {
            token: async () => connection.accessToken,
            onUnauthorized: ({ token }) =>
              this.refreshAccessToken(connection, token),
          },
        }),
      );
      connection.tools = (await client.listTools()).filter(
        (tool) => !this.hiddenTools.has(`${entry.name}:${tool.name}`),
      );
      connection.status = "connected";
    } catch (error) {
      await connection.client?.close().catch(() => {});
      connection.client = undefined;
      connection.status =
        error instanceof ConnectorSignInRequired ? "sign_in_required" : "error";
      connection.error =
        error instanceof ConnectorSignInRequired
          ? message(error)
          : `MCP connector ${entry.name} is unavailable: ${message(error)}`;
    }
    return connection;
  }

  /**
   * Open a session and only then replace the one before it, so a turn that
   * doesn't wait for this still has the connector (ADM-235).
   */
  private startConnecting(entry: CatalogEntry) {
    const attempt: ConnectAttempt = {
      url: entry.url,
      revision: entry.revision,
      done: Promise.resolve(),
    };
    this.connecting.set(entry.name, attempt);
    attempt.done = this.connect(entry).then(async (connection) => {
      if (this.closed || this.connecting.get(entry.name) !== attempt) {
        await connection.client?.close().catch(() => {});
        return;
      }
      this.connecting.delete(entry.name);
      const previous = this.connections.get(entry.name);
      this.connections.set(entry.name, connection);
      this.install();
      await previous?.client?.close().catch(() => {});
    });
  }

  private async applyCatalog() {
    if (this.closed) return;
    let catalog: CatalogEntry[];
    try {
      catalog = await this.request("catalog", {});
      if (
        !Array.isArray(catalog) ||
        !catalog.every(
          (entry) =>
            typeof entry?.name === "string" &&
            typeof entry.url === "string" &&
            Number.isSafeInteger(entry.revision) &&
            typeof entry.signedIn === "boolean",
        )
      )
        throw new Error("the lifecycle returned an invalid catalog");
      this.catalogError = undefined;
      this.catalogRead = true;
    } catch (error) {
      // Keep the current sessions; each call still verifies its connector.
      this.catalogError = `MCP connector catalog is unavailable: ${message(error)}`;
      process.stderr.write(
        `${JSON.stringify({
          time: new Date().toISOString(),
          level: "warn",
          event: "connectors_unavailable",
          cause: message(error).slice(0, 500),
        })}\n`,
      );
      this.install();
      return;
    }
    if (this.closed) return;
    const wanted = new Map(catalog.map((entry) => [entry.name, entry]));
    for (const name of this.connecting.keys())
      if (!wanted.get(name)?.signedIn) this.connecting.delete(name);
    const withdrawn: ConnectorConnection[] = [];
    for (const connection of [...this.connections.values()]) {
      const entry = wanted.get(connection.name);
      // Another URL is another connector under the same name: the session with
      // the old server must never be given the new one's token.
      if (entry?.signedIn && entry.url === connection.url) continue;
      this.connections.delete(connection.name);
      withdrawn.push(connection);
    }
    for (const entry of catalog) {
      if (!entry.signedIn) {
        this.connections.set(entry.name, {
          name: entry.name,
          url: entry.url,
          revision: entry.revision,
          status: "sign_in_required",
          error: `MCP connector ${entry.name} needs sign-in: run adm mcp login ${entry.name}${entry.error ? ` (${entry.error})` : ""}`,
          tools: [],
        });
        continue;
      }
      const connection = this.connections.get(entry.name);
      if (
        connection?.revision === entry.revision &&
        (!this.registry || connection.client)
      )
        continue;
      const attempt = this.connecting.get(entry.name);
      if (attempt?.url !== entry.url || attempt.revision !== entry.revision)
        this.startConnecting(entry);
    }
    this.install();
    // Not waited for: a turn needs nothing from a session that is going away.
    for (const connection of withdrawn)
      void connection.client?.close().catch(() => {});
  }

  private install() {
    if (!this.registry) return;
    const tools = [];
    const names = new Set<string>();
    for (const connection of this.connections.values()) {
      if (connection.status !== "connected") continue;
      for (const tool of connection.tools) {
        const name = `${connectorToolPrefix(connection.name)}${tool.name.replace(/[^A-Za-z0-9_]/g, "_")}`;
        if (name.length > 64 || names.has(name)) {
          connection.error = `MCP connector ${connection.name} tool ${tool.name} has no unique tool name`;
          continue;
        }
        names.add(name);
        tools.push(this.defineConnectorTool(connection, tool, name));
      }
    }
    this.registry.install(
      defineExtension({
        name: "mcp-connectors",
        tools,
        sections: [
          {
            key: "mcp-connectors",
            render: () => this.describe(),
          },
        ],
      }),
    );
  }

  private defineConnectorTool(
    connection: ConnectorConnection,
    tool: Tool,
    name: string,
  ) {
    return defineMcpTool({
      tool,
      name,
      description: `${connection.name} MCP connector: ${tool.description ?? tool.title ?? tool.name}`,
      assertActive: this.assertActive,
      prepare: async (signal) => {
        const client = connection.client;
        if (this.connections.get(connection.name) !== connection || !client)
          throw new Error(
            connection.error ??
              `MCP connector ${connection.name} changed; its tools refresh on the next turn`,
          );
        // Revalidates the connector: removal or sign-out fails this call, and
        // the next turn checks again.
        try {
          await this.refreshAccessToken(connection, undefined, signal);
        } catch (error) {
          this.checkedAt = undefined;
          throw error;
        }
        return client;
      },
      onLost: (client, error) => {
        connection.status = "error";
        connection.error = `MCP connector ${connection.name} lost its session; it reconnects on the next turn`;
        connection.client = undefined;
        this.checkedAt = undefined;
        void client.close().catch(() => {});
        return error;
      },
    });
  }

  private describe() {
    const lines = [...this.connections.values()].map((connection) =>
      connection.status === "connected"
        ? `- ${connection.name}: connected; its tools are named ${connectorToolPrefix(connection.name)}*`
        : unavailableLine(connection),
    );
    if (this.catalogError) lines.push(`- ${this.catalogError}`);
    if (!lines.length) return undefined;
    return [CONNECTORS_INTRODUCTION, ...lines].join("\n");
  }

  /**
   * Claude Code's version of Pi's section (ADM-177), checked on the same
   * cadence. `loaded` is what the running Claude started with (name to URL).
   * Measured with Claude Code 2.1.354: it reads its MCP config only at start
   * (`/mcp reconnect` does not find a server added later), and a connector
   * signed out at start stays disconnected after sign-in until
   * `/mcp reconnect`. ADM does neither for it; the note says what to ask for.
   * A failed check is logged and left out: Claude keeps a note in its context,
   * so an outage would be told twice, at its start and its end.
   */
  async claudeNote(
    loaded: Map<string, string>,
    workspace: string,
  ): Promise<string | undefined> {
    await this.refresh();
    if (!this.catalogRead) return undefined;
    const connections = [...this.connections.values()];
    const lines = connections.map((connection) => {
      if (connection.status !== "connected") return unavailableLine(connection);
      const tools = `mcp__${connection.name}__*`;
      return loaded.get(connection.name) === connection.url
        ? `- ${connection.name}: signed in; its tools are named ${tools}`
        : `- ${connection.name}: signed in, but added or changed after this Claude Code started: its tools (${tools}) load only when Claude Code restarts`;
    });
    for (const name of loaded.keys())
      if (!this.connections.has(name))
        lines.push(
          `- ${name}: removed from this installation; do not use its tools (mcp__${name}__*)`,
        );
    if (!lines.length) return undefined;
    return [
      CONNECTORS_INTRODUCTION,
      ...lines,
      `When a connector needs a Claude Code restart, ask the user for one: \`adm ${workspace}\`, then \`/exit\`, then \`adm ${workspace}\` again, which continues this conversation. When the tools of a connector that is signed in are missing, ask the user to type \`/mcp reconnect NAME\` in this Claude Code. Do not use mcp__NAME__authenticate tools: connectors are signed in with \`adm mcp login NAME\` only.`,
    ].join("\n");
  }

  /**
   * agy's version of Pi's and Claude's connector note (ADM-393), checked on
   * the same cadence. Written into agy's instructions file before each turn.
   */
  async agyNote(): Promise<string | undefined> {
    await this.refresh();
    if (!this.catalogRead) return undefined;
    const connections = [...this.connections.values()];
    const lines = connections.map((connection) =>
      connection.status === "connected"
        ? `- ${connection.name}: signed in; its tools are on MCP server ${connection.name}`
        : unavailableLine(connection),
    );
    if (!lines.length) return undefined;
    return [
      CONNECTORS_INTRODUCTION,
      ...lines,
      "Do not use authenticate tools on connectors: connectors are signed in with `adm mcp login NAME` only.",
    ].join("\n");
  }
}
