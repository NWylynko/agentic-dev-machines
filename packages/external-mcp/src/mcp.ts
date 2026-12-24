// POST /mcp: the bearer check with the lifecycle, then MCP over HTTP.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecuteTool } from "./execute.ts";
import { HttpError, type Lifecycle, type Log, readBody } from "./http.ts";
import { sha256 } from "./secrets.ts";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

export function createMcpEndpoint(options: {
  lifecycle: Lifecycle;
  log: Log;
  resourceMetadataUrl: string;
  tool: ExecuteTool;
}) {
  const { lifecycle, log, resourceMetadataUrl } = options;
  const { description: executeDescription, execute } = options.tool;

  const mcpMessage = async (
    clientId: string,
    message: any,
    signal: AbortSignal,
  ) => {
    const { id, method, params } = message ?? {};
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const failure = (code: number, text: string) => ({
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code, message: text },
    });
    if (message?.jsonrpc !== "2.0" || typeof method !== "string")
      return failure(-32600, "invalid JSON-RPC request");
    if (id === undefined) return undefined; // a notification
    if (method === "initialize")
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
          ? params.protocolVersion
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "adm", version: "1" },
        instructions:
          "Drive this ADM installation with the execute tool: it runs adm commands in the cluster.",
      });
    if (method === "ping") return reply({});
    if (method === "tools/list")
      return reply({
        tools: [
          {
            name: "execute",
            description: executeDescription,
            inputSchema: {
              type: "object",
              properties: {
                code: {
                  type: "string",
                  description:
                    "Body of an async JavaScript function; adm(args, options) is in scope.",
                },
              },
              required: ["code"],
            },
          },
        ],
      });
    if (method === "tools/call") {
      if (params?.name !== "execute")
        return failure(-32602, `unknown tool ${params?.name}`);
      return reply(await execute(clientId, params?.arguments?.code, signal));
    }
    return failure(-32601, `method ${method} not found`);
  };

  const unauthorized = (
    response: ServerResponse,
    ip: string,
    reason: string,
    invalid: boolean,
  ) => {
    log({ event: "auth_failed", ip, reason });
    response.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": invalid
        ? `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`
        : `Bearer resource_metadata="${resourceMetadataUrl}"`,
    });
    response.end(
      JSON.stringify({ error: "invalid_token", error_description: reason }),
    );
  };

  const handleMcp = async (
    request: IncomingMessage,
    response: ServerResponse,
    ip: string,
    context: { clientId?: string },
  ) => {
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" });
      return response.end();
    }
    const authorization = request.headers.authorization ?? "";
    const bearer = /^Bearer (\S+)$/i.exec(authorization)?.[1];
    if (!bearer) return unauthorized(response, ip, "no bearer token", false);
    const verified = await lifecycle("POST", "/v1/external-mcp/verify", {
      accessHash: sha256(bearer),
    });
    if (verified.status === 403)
      return unauthorized(
        response,
        ip,
        verified.body?.error?.message ?? "invalid token",
        true,
      );
    if (verified.status !== 200)
      throw new HttpError(
        503,
        `the ADM lifecycle could not check the token: ${verified.body?.error?.message ?? verified.status}`,
      );
    const clientId = verified.body.clientId as string;
    context.clientId = clientId;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readBody(request));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      response.writeHead(400, { "content-type": "application/json" });
      return response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "parse error" },
        }),
      );
    }
    const aborted = new AbortController();
    response.on("close", () => {
      if (!response.writableFinished) aborted.abort();
    });
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const replies = [];
    for (const message of messages) {
      const reply = await mcpMessage(clientId, message, aborted.signal);
      if (reply) replies.push(reply);
    }
    if (replies.length === 0) {
      response.writeHead(202);
      return response.end();
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(Array.isArray(parsed) ? replies : replies[0]));
  };

  return handleMcp;
}
