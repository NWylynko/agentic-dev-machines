// MCP itself, served by the official SDK. Every request gets a server of its
// own, so replicas share nothing: no sessions, no streams, no subscriptions.
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  createMcpHandler,
  isLegacyRequest,
  type McpRequestContext,
  ProtocolError,
  ProtocolErrorCode,
  Server,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ExecuteTool } from "./execute.ts";
import type { Log } from "./http.ts";

const ACCEPT = "application/json, text/event-stream";

export function createMcpProtocol(options: { log: Log; tool: ExecuteTool }) {
  const { log, tool } = options;

  // The SDK's own messages can quote the request, which is never logged.
  const sdkError = (error: Error) =>
    log({
      event: "mcp_error",
      name: error.name,
      code: (error as { code?: unknown }).code,
      at: error.stack
        ?.split("\n")
        .filter((line) => /^\s+at /.test(line))
        .slice(0, 3)
        .map((line) => line.trim()),
    });

  const createServer = ({ authInfo }: Pick<McpRequestContext, "authInfo">) => {
    const server = new Server(
      { name: "adm", version: "1" },
      {
        capabilities: { tools: {} },
        instructions:
          "Drive this ADM installation with the execute tool: it runs adm commands in the cluster.",
      },
    );
    server.onerror = sdkError;
    server.setRequestHandler("tools/list", () => ({
      tools: [
        {
          name: "execute",
          description: tool.description,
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
    }));
    server.setRequestHandler("tools/call", async ({ params }, context) => {
      if (params.name !== "execute")
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `unknown tool ${params.name}`,
        );
      try {
        return await tool.execute(
          authInfo!.clientId,
          params.arguments?.code,
          context.mcpReq.signal,
        );
      } catch (error) {
        // The SDK would answer with the error's own text.
        log({
          event: "error",
          path: "/mcp",
          clientId: authInfo!.clientId,
          message: (error as Error).message,
        });
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Internal error",
        );
      }
    });
    return server;
  };

  const current = createMcpHandler(createServer, {
    legacy: "reject",
    maxSubscriptions: 0,
    onerror: sdkError,
  });

  // Versions up to 2025-11-25. The SDK's own fallback for them answers as an
  // event stream; this answers in plain JSON, as it always has.
  const serveEarlierVersions: typeof current.fetch = async (
    request,
    requestOptions,
  ) => {
    const server = createServer({ authInfo: requestOptions?.authInfo });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const disconnected = new Promise<Response>((resolve) =>
      request.signal.addEventListener("abort", () => {
        resolve(new Response(null, { status: 499 }));
        void server.close();
      }),
    );
    return Promise.race([
      transport.handleRequest(request, requestOptions),
      disconnected,
    ]);
  };

  const handler = toNodeHandler(
    {
      fetch: async (request, requestOptions) =>
        (await isLegacyRequest(request, requestOptions?.parsedBody))
          ? serveEarlierVersions(request, requestOptions)
          : current.fetch(request, requestOptions),
    },
    { onerror: sdkError },
  );

  /** For a request whose token was checked; `body` is its parsed JSON. */
  return (
    request: IncomingMessage,
    response: ServerResponse,
    clientId: string,
    body: unknown,
  ) => {
    // The SDK refuses a client that doesn't list both. Ours never had to.
    request.headers.accept = ACCEPT;
    // The SDK only passes this on. The token itself stays out of it.
    const auth = { token: "", clientId, scopes: [] };
    return handler(Object.assign(request, { auth }), response, body);
  };
}
