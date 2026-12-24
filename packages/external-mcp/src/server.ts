// The external MCP server (TASK-238): Claude connectors reach the real `adm`
// CLI through one Code Mode tool, `execute({code})`, after OAuth with PIN
// approval. Every piece of OAuth state is in the lifecycle store (operator
// routes under /v1/external-mcp/, src/external_mcp.rs), so replicas are
// stateless and interchangeable. Tokens never leave this process unhashed and
// are never logged.
import { createServer } from "node:http";
import { createExecuteTool } from "./execute.ts";
import { HttpError, json, type Lifecycle, type Log } from "./http.ts";
import { createMcpEndpoint } from "./mcp.ts";
import { createOAuth } from "./oauth.ts";
import { rateLimiter } from "./rate-limit.ts";
import { createReadiness } from "./readiness.ts";

export type ExternalMcpOptions = {
  /** The URL exactly as entered in Claude: https://HOST/mcp. */
  publicUrl: string;
  lifecycle: Lifecycle;
  admBinary: string;
  admEnvironment: Record<string, string>;
  /** The adm release this server was installed from (ADM_RELEASE); undefined for an unreleased build. */
  release?: string;
  log?: Log;
};

export function createExternalMcpServer(options: ExternalMcpOptions) {
  const { lifecycle, publicUrl } = options;
  const log: Log =
    options.log ??
    ((event) => process.stderr.write(`${JSON.stringify(event)}\n`));
  const origin = new URL(publicUrl).origin;
  const limited = rateLimiter();
  const readiness = createReadiness({
    lifecycle,
    release: options.release,
    log,
  });
  const handleMcp = createMcpEndpoint({
    lifecycle,
    log,
    resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
    tool: createExecuteTool({
      admBinary: options.admBinary,
      admEnvironment: options.admEnvironment,
      log,
    }),
  });
  const {
    resourceMetadata,
    serverMetadata,
    handleRegister,
    handleAuthorize,
    handleAuthorizeWait,
    handleToken,
  } = createOAuth({ publicUrl, lifecycle, log });

  return createServer(async (request, response) => {
    const started = Date.now();
    const url = new URL(request.url ?? "/", origin);
    const forwarded = request.headers["cf-connecting-ip"];
    const ip =
      (typeof forwarded === "string" && forwarded) ||
      (request.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
    const context: { clientId?: string } = {};
    // Every request, with the client once it is known; never the query or body.
    response.on("finish", () =>
      log({
        event: "request",
        method: request.method,
        path: url.pathname,
        status: response.statusCode,
        ip,
        clientId: context.clientId,
        durationMs: Date.now() - started,
      }),
    );
    try {
      const path = url.pathname;
      const route = `${request.method} ${path}`;
      // Liveness: the process serves. Readiness is /ready (ADM-182).
      if (route === "GET /health") return json(response, 200, { status: "ok" });
      if (route === "GET /ready") {
        const { status, body } = await readiness();
        return json(response, status, body);
      }
      if (
        route === "GET /.well-known/oauth-protected-resource" ||
        route === "GET /.well-known/oauth-protected-resource/mcp"
      )
        return json(response, 200, resourceMetadata);
      if (route === "GET /.well-known/oauth-authorization-server")
        return json(response, 200, serverMetadata);
      if (path === "/mcp")
        return await handleMcp(request, response, ip, context);
      const limitedRoute = (
        {
          "POST /register": "register",
          "GET /authorize": "authorize",
          "POST /token": "token",
        } as const
      )[route as "POST /register"];
      if (limitedRoute && limited(limitedRoute, ip)) {
        log({ event: "rate_limited", route: limitedRoute, ip });
        response.writeHead(429, {
          "retry-after": "60",
          "content-type": "application/json",
        });
        return response.end(
          JSON.stringify({
            error: "rate_limited",
            error_description: "too many requests; retry in a minute",
          }),
        );
      }
      if (route === "POST /register")
        return await handleRegister(request, response, ip);
      if (route === "GET /authorize")
        return await handleAuthorize(url, response, ip);
      if (route === "GET /authorize/wait")
        return await handleAuthorizeWait(url, response);
      if (route === "POST /token")
        return await handleToken(request, response, ip, context);
      json(response, 404, { error: "not_found" });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = (error as Error).message;
      log({ event: "error", path: url.pathname, ip, status, message });
      if (!response.headersSent)
        json(response, status, {
          error: "unavailable",
          error_description: message,
        });
      else response.end();
    }
  });
}
