// A Claude bot's remote browser bridge (ADM-403): a stdio MCP server that
// offers the pinned Playwright MCP tools from browser-tools.json immediately
// (without connecting), then connects to workspace.json's `browserUrl` over
// Streamable HTTP on the first `tools/call` and forwards calls unchanged
// (images included). When the connection or session is lost, that call fails
// with a readable error and the next call connects again; a call is never
// repeated on its own. Bundled to /opt/adm/browser-bridge.mjs.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  McpClient,
  StreamableHttpTransport,
  type CallToolResult,
} from "@earendil-works/pi-mcp";
import { describeMcpError, isMcpConnectionLost } from "./connectors.ts";
import snapshotTools from "./browser-tools.json" with { type: "json" };
import type { WorkspaceConfig } from "./types.ts";

const configFile =
  process.env.ADM_WORKSPACE_CONFIG ?? "/run/adm/workspace.json";
const config = JSON.parse(readFileSync(configFile, "utf8")) as WorkspaceConfig;
if (config.role !== "bot" || !config.browserUrl)
  throw new Error(
    `browser-bridge serves bots with browserUrl only; ${configFile} is a ${config.role}`,
  );
const browserUrl = config.browserUrl;

let client: McpClient | undefined;
let connecting: Promise<McpClient> | undefined;

async function connect(): Promise<McpClient> {
  const next = new McpClient({ name: "adm-browser-bridge", version: "1" });
  next.onClose(() => {
    if (client === next) client = undefined;
  });
  try {
    await next.connect(
      new StreamableHttpTransport({
        url: browserUrl,
        openGetStream: false,
      }),
    );
    client = next;
    return next;
  } catch (error) {
    await next.close().catch(() => {});
    throw new Error(
      `Browser tools are unavailable: ${describeMcpError(error)}`,
    );
  }
}

async function connected(): Promise<McpClient> {
  if (client) return client;
  connecting ??= connect().finally(() => {
    connecting = undefined;
  });
  return connecting;
}

async function callBrowserTool(
  name: unknown,
  args: unknown,
): Promise<CallToolResult> {
  if (typeof name !== "string" || !name)
    throw new Error("missing browser tool name");
  const active = await connected();
  try {
    return await active.callTool(name, (args ?? {}) as Record<string, unknown>);
  } catch (error) {
    if (isMcpConnectionLost(error)) {
      if (client === active) client = undefined;
      void active.close().catch(() => {});
      throw new Error(
        `Browser connection lost (${describeMcpError(error)}); the next browser call will reconnect.`,
      );
    }
    throw error;
  }
}

const reply = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

const lines = createInterface({ input: process.stdin });
lines.on("close", () => {
  const active = client;
  client = undefined;
  void active?.close().catch(() => {});
});

lines.on("line", async (line) => {
  if (!line.trim()) return;
  let request: { id?: unknown; method?: string; params?: Record<string, any> };
  try {
    request = JSON.parse(line);
  } catch {
    return reply({
      id: null,
      error: { code: -32700, message: "invalid JSON" },
    });
  }
  const { id, method, params } = request;
  if (id === undefined) return;
  if (method === "initialize")
    return reply({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "adm-browser-bridge", version: "1" },
      },
    });
  if (method === "tools/list")
    return reply({ id, result: { tools: snapshotTools } });
  if (method === "tools/call") {
    try {
      const result = await callBrowserTool(params?.name, params?.arguments);
      return reply({ id, result });
    } catch (error) {
      return reply({
        id,
        result: {
          content: [{ type: "text", text: describeMcpError(error) }],
          isError: true,
        },
      });
    }
  }
  if (method === "ping") return reply({ id, result: {} });
  reply({ id, error: { code: -32601, message: `unknown method ${method}` } });
});
