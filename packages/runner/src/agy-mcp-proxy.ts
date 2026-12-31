// Loopback Streamable HTTP MCP proxy for an agy coding workspace (ADM-393).
//
// Serves ADM's installation MCP connectors (`/mcp/connectors/:name`) and the
// managing-bot tool (`/mcp/manager`) over 127.0.0.1 so that:
// - No connector credential (access token, refresh token, or client secret)
//   ever enters agy's mcpServers config, environment, or workspace files.
// - Each upstream connector call fetches a current access token from the
//   lifecycle (same path as Pi and adm-claude-mcp), so sign-out or removal
//   fails calls immediately.
// - Hidden tools (`config.hiddenTools`, CONNECTOR:TOOL) are stripped from
//   `tools/list` and refused on `tools/call` before reaching the upstream MCP.
// - Requests with an `Origin` header, a mismatched `Host`, or a non-JSON
//   content type are refused so pages opened in the workspace's Chromium
//   cannot reach the proxy via CSRF or DNS rebinding.
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  McpClient,
  StreamableHttpTransport,
  type CallToolResult,
  type Tool,
} from "@earendil-works/pi-mcp";
import {
  describeMcpError,
  isMcpConnectionLost,
  type ConnectorCatalogView,
  type ConnectorLifecycle,
  type WorkspaceConnectors,
} from "./connectors.ts";
import { jsonBodyReader } from "./http-body.ts";
import {
  createManagerMessageDeliverer,
  MANAGER_MESSAGE_TOOL,
} from "./manager-messages.ts";
import type { WorkspaceConfig } from "./types.ts";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const TOOL_LIST_PROBE_TIMEOUT_MS = 2_000;

class ProxyBodyError extends Error {
  readonly kind: "tooLarge" | "notJson" | "notAnObject";
  constructor(kind: "tooLarge" | "notJson" | "notAnObject", message: string) {
    super(message);
    this.kind = kind;
  }
}

const readProxyBody = jsonBodyReader(
  {
    tooLarge: () => new ProxyBodyError("tooLarge", "Request body too large"),
    notJson: () => new ProxyBodyError("notJson", "Invalid JSON"),
    notAnObject: () =>
      new ProxyBodyError("notAnObject", "Request body must be a JSON object"),
    emptyIsObject: false,
  },
  MAX_BODY_BYTES,
);

export type AgyMcpServerConfig =
  | {
      type: "http";
      name: string;
      url: string;
      headers: { name: string; value: string }[];
    }
  | {
      name: string;
      command: string;
      args: string[];
      env: { name: string; value: string }[];
    };

type CachedUpstream = {
  url: string;
  revision: number;
  client: McpClient;
  accessToken?: string;
};

export type AgyMcpProxyOptions = {
  config: WorkspaceConfig;
  connectors?: WorkspaceConnectors;
  connectorLifecycle?: ConnectorLifecycle;
  assertActive?: (signal?: AbortSignal) => Promise<void>;
};

export class AgyMcpProxy {
  private readonly config: WorkspaceConfig;
  private readonly connectors?: WorkspaceConnectors;
  private readonly lifecycle?: ConnectorLifecycle;
  private readonly assertActive: (signal?: AbortSignal) => Promise<void>;
  private readonly hiddenTools: ReadonlySet<string>;
  private readonly deliverManagerMessage?: (
    text: string,
    options?: { taskId?: string; signal?: AbortSignal },
  ) => Promise<string>;

  private server?: Server;
  private port?: number;
  private upstreams = new Map<string, CachedUpstream>();
  private failedToolLists = new Set<string>();
  private closed = false;

  constructor(options: AgyMcpProxyOptions) {
    this.config = options.config;
    this.connectors = options.connectors;
    this.lifecycle = options.connectorLifecycle;
    this.assertActive = options.assertActive ?? (async () => {});
    this.hiddenTools = new Set(options.config.hiddenTools ?? []);
    if (
      options.config.role === "coding" &&
      options.config.manager &&
      options.connectorLifecycle
    ) {
      this.deliverManagerMessage = createManagerMessageDeliverer(
        options.config,
        options.connectorLifecycle,
        this.assertActive,
      );
    }
  }

  /** Whether this workspace needs the HTTP proxy at all. */
  needsProxy(): boolean {
    return Boolean(
      this.deliverManagerMessage || (this.connectors && this.lifecycle),
    );
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) throw new Error("agy MCP proxy is closed");
    if (this.server || !this.needsProxy()) return;
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((error) => {
        if (!res.headersSent) {
          res
            .writeHead(500, {
              "content-type": "application/json",
              "cache-control": "no-store",
            })
            .end(
              JSON.stringify({
                error:
                  error instanceof Error
                    ? error.message
                    : "Internal proxy error",
              }),
            );
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /** Builds the HTTP `mcpServers` entries (no credentials) for agy. */
  httpServers(): AgyMcpServerConfig[] {
    if (!this.port) return [];
    const base = `http://127.0.0.1:${this.port}`;
    const servers: AgyMcpServerConfig[] = [];
    if (this.deliverManagerMessage) {
      servers.push({
        type: "http",
        name: "manager",
        url: `${base}/mcp/manager`,
        headers: [],
      });
    }
    if (this.connectors && this.lifecycle) {
      for (const entry of this.connectors.catalogEntries()) {
        servers.push({
          type: "http",
          name: entry.name,
          url: `${base}/mcp/connectors/${encodeURIComponent(entry.name)}`,
          headers: [],
        });
      }
    }
    return servers;
  }

  /** Whether any connector `tools/list` failed since the last agy load. */
  hasFailedToolList(): boolean {
    return this.failedToolLists.size > 0;
  }

  /** Clears the failed `tools/list` set right before loading agy. */
  clearFailedToolList(): void {
    this.failedToolLists.clear();
  }

  /**
   * Re-probes connectors whose `tools/list` failed since the last agy load,
   * with a short time limit. Returns true only if at least one now succeeds
   * so agy does not restart before every prompt while a connector stays broken.
   */
  async probeRecoveredToolLists(
    timeoutMs = TOOL_LIST_PROBE_TIMEOUT_MS,
  ): Promise<boolean> {
    if (this.failedToolLists.size === 0) return false;
    let recovered = false;
    for (const name of [...this.failedToolLists]) {
      const entry = this.findConnector(name);
      if (!entry) {
        this.failedToolLists.delete(name);
        continue;
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.listConnectorTools(name, controller.signal),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("tool list probe timed out"));
            }, timeoutMs);
            timer.unref();
          }),
        ]);
        if (!controller.signal.aborted) {
          this.failedToolLists.delete(name);
          recovered = true;
        }
      } catch {
        // Still broken or timed out: leave recorded and do not restart agy.
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return recovered;
  }

  /** Closes cached upstream clients for connectors that moved or disappeared. */
  async syncUpstreams(): Promise<void> {
    if (!this.connectors) return;
    const wanted = new Map(
      this.connectors.catalogEntries().map((entry) => [entry.name, entry]),
    );
    for (const [name, cached] of [...this.upstreams.entries()]) {
      const entry = wanted.get(name);
      if (
        !entry ||
        entry.status !== "connected" ||
        entry.url !== cached.url ||
        entry.revision !== cached.revision
      ) {
        this.upstreams.delete(name);
        await cached.client.close().catch(() => {});
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.upstreams.values()];
    this.upstreams.clear();
    await Promise.allSettled(clients.map((entry) => entry.client.close()));
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, body: unknown) =>
      res
        .writeHead(status, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        .end(JSON.stringify(body));

    // Refuse browser cross-origin requests and mismatched Host headers.
    if (req.headers.origin !== undefined)
      return json(403, { error: "Origin header is not allowed" });
    if (req.headers.host !== `127.0.0.1:${this.port}`)
      return json(403, { error: "Invalid Host header" });

    if (req.method === "DELETE") return res.writeHead(204).end();
    if (req.method !== "POST") return res.writeHead(405).end();

    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("application/json"))
      return json(415, { error: "application/json required" });

    let message: {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      message = (await readProxyBody(req)) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };
    } catch (error) {
      if (error instanceof ProxyBodyError) {
        if (error.kind === "tooLarge")
          return json(413, { error: error.message });
        if (error.kind === "notJson")
          return json(200, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON" },
          });
        return json(400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: error.message },
        });
      }
      throw error;
    }

    const url = req.url ?? "/";
    if (message.id === undefined) return res.writeHead(202).end();

    const reply = (result: unknown) =>
      json(200, { jsonrpc: "2.0", id: message.id, result });
    const rpcError = (code: number, msg: string) =>
      json(200, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code, message: msg },
      });

    if (url === "/mcp/manager") {
      if (!this.deliverManagerMessage)
        return json(404, { error: "No manager configured" });
      return this.handleManagerRpc(message, reply, rpcError);
    }

    const match = /^\/mcp\/connectors\/([^/?#]+)$/.exec(url);
    if (match) {
      let name: string;
      try {
        name = decodeURIComponent(match[1]!);
      } catch {
        return json(400, { error: "Invalid connector name" });
      }
      return this.handleConnectorRpc(name, message, reply, rpcError);
    }

    json(404, { error: "Not found" });
  }

  private async handleManagerRpc(
    message: {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    },
    reply: (result: unknown) => void,
    rpcError: (code: number, msg: string) => void,
  ) {
    const { method, params } = message;
    if (method === "initialize") {
      return reply({
        protocolVersion:
          typeof params?.protocolVersion === "string"
            ? params.protocolVersion
            : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "adm-manager", version: "1" },
      });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list")
      return reply({ tools: [MANAGER_MESSAGE_TOOL] });
    if (method === "tools/call") {
      if (params?.name !== MANAGER_MESSAGE_TOOL.name)
        return rpcError(-32602, `Unknown tool ${String(params?.name ?? "")}`);
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const text = await this.deliverManagerMessage!(args.text as string);
        return reply({ content: [{ type: "text", text }] });
      } catch (error) {
        return reply({
          isError: true,
          content: [{ type: "text", text: describeMcpError(error) }],
        });
      }
    }
    return rpcError(-32601, `Unsupported method ${String(method ?? "")}`);
  }

  private async handleConnectorRpc(
    name: string,
    message: {
      id?: unknown;
      method?: string;
      params?: Record<string, unknown>;
    },
    reply: (result: unknown) => void,
    rpcError: (code: number, msg: string) => void,
  ) {
    const { method, params } = message;
    if (method === "initialize") {
      return reply({
        protocolVersion:
          typeof params?.protocolVersion === "string"
            ? params.protocolVersion
            : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: `adm-${name}`, version: "1" },
      });
    }
    if (method === "ping") return reply({});
    if (method === "tools/list") {
      try {
        const tools = await this.listConnectorTools(name);
        this.failedToolLists.delete(name);
        return reply({ tools });
      } catch (error) {
        this.failedToolLists.add(name);
        return rpcError(
          -32000,
          `Failed to list tools for MCP connector ${name}: ${describeMcpError(error)}`,
        );
      }
    }
    if (method === "tools/call") {
      const toolName = typeof params?.name === "string" ? params.name : "";
      const args = (params?.arguments ?? {}) as Record<string, unknown>;
      const result = await this.callConnectorTool(name, toolName, args);
      return reply(result);
    }
    return rpcError(-32601, `Unsupported method ${String(method ?? "")}`);
  }

  private findConnector(name: string): ConnectorCatalogView | undefined {
    return this.connectors
      ?.catalogEntries()
      .find((entry) => entry.name === name);
  }

  private async fetchAccessToken(
    name: string,
    rejectedToken?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!this.lifecycle)
      throw new Error(`No lifecycle configured for connector ${name}`);
    const identity = (await readFile(this.lifecycle.tokenFile, "utf8")).trim();
    if (!identity)
      throw new Error("Projected lifecycle identity token is empty");
    const response = await fetch(
      `${this.lifecycle.url.replace(/\/$/, "")}/v1/runtime/connectors/token`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${identity}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name,
          ...(rejectedToken ? { rejectedToken } : {}),
        }),
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(15_000), signal])
          : AbortSignal.timeout(15_000),
      },
    );
    const value = (await response.json().catch(() => ({}))) as {
      accessToken?: unknown;
      error?: { message?: string };
    };
    if (!response.ok)
      throw new Error(
        value.error?.message ??
          `MCP connector ${name} token request failed (${response.status})`,
      );
    if (typeof value.accessToken !== "string" || !value.accessToken)
      throw new Error(`no access token for ${name}; run adm mcp login ${name}`);
    return value.accessToken;
  }

  private async getUpstream(
    entry: ConnectorCatalogView,
    signal?: AbortSignal,
  ): Promise<CachedUpstream> {
    const existing = this.upstreams.get(entry.name);
    if (
      existing &&
      existing.url === entry.url &&
      existing.revision === entry.revision
    ) {
      // Revalidate token on every call: sign-out or removal fails immediately.
      existing.accessToken = await this.fetchAccessToken(
        entry.name,
        undefined,
        signal,
      );
      return existing;
    }
    if (existing) {
      this.upstreams.delete(entry.name);
      await existing.client.close().catch(() => {});
    }
    const token = await this.fetchAccessToken(entry.name, undefined, signal);
    const client = new McpClient({ name: `adm-${entry.name}`, version: "1" });
    const cached: CachedUpstream = {
      url: entry.url,
      revision: entry.revision,
      client,
      accessToken: token,
    };
    client.onClose(() => {
      if (this.upstreams.get(entry.name) === cached)
        this.upstreams.delete(entry.name);
    });
    try {
      await client.connect(
        new StreamableHttpTransport({
          url: entry.url,
          openGetStream: false,
          authProvider: {
            token: async () => cached.accessToken,
            onUnauthorized: async ({ token: rejected }) => {
              cached.accessToken = await this.fetchAccessToken(
                entry.name,
                rejected,
              );
            },
          },
        }),
      );
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
    if (this.closed || signal?.aborted) {
      await client.close().catch(() => {});
      throw new Error(
        this.closed ? "agy MCP proxy is closed" : "tool list probe aborted",
      );
    }
    this.upstreams.set(entry.name, cached);
    return cached;
  }

  private async listConnectorTools(
    name: string,
    signal?: AbortSignal,
  ): Promise<Tool[]> {
    const entry = this.findConnector(name);
    if (!entry)
      throw new Error(
        `MCP connector ${name} is not configured for this workspace`,
      );
    if (entry.status === "sign_in_required") return [];
    if (entry.status !== "connected")
      throw new Error(entry.error ?? `MCP connector ${name} is unavailable`);
    const upstream = await this.getUpstream(entry, signal);
    const tools = await upstream.client.listTools();
    return tools.filter(
      (tool) => !this.hiddenTools.has(`${name}:${tool.name}`),
    );
  }

  private async callConnectorTool(
    name: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    if (!toolName) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing tool name" }],
      };
    }
    if (this.hiddenTools.has(`${name}:${toolName}`)) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Tool ${toolName} on connector ${name} is hidden for this workspace`,
          },
        ],
      };
    }
    const entry = this.findConnector(name);
    if (!entry) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `MCP connector ${name} is not configured for this workspace`,
          },
        ],
      };
    }
    try {
      await this.assertActive();
      const upstream = await this.getUpstream(entry);
      return await upstream.client.callTool(toolName, args);
    } catch (error) {
      if (isMcpConnectionLost(error)) {
        const dropped = this.upstreams.get(name);
        if (dropped) {
          this.upstreams.delete(name);
          void dropped.client.close().catch(() => {});
        }
      }
      return {
        isError: true,
        content: [{ type: "text", text: describeMcpError(error) }],
      };
    }
  }
}
