// POST /mcp: the bearer check with the lifecycle, then the body, and only
// then the MCP SDK (mcp-protocol.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecuteTool } from "./execute.ts";
import { HttpError, type Lifecycle, type Log, readBody } from "./http.ts";
import { createMcpProtocol } from "./mcp-protocol.ts";
import { sha256 } from "./secrets.ts";

export function createMcpEndpoint(options: {
  lifecycle: Lifecycle;
  log: Log;
  resourceMetadataUrl: string;
  tool: ExecuteTool;
}) {
  const { lifecycle, log, resourceMetadataUrl } = options;
  const serveMcp = createMcpProtocol({ log, tool: options.tool });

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
    await serveMcp(request, response, clientId, parsed);
  };

  return handleMcp;
}
