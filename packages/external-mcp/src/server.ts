// The external MCP server (TASK-238): Claude connectors reach the real `adm`
// CLI through one Code Mode tool, `execute({code})`, after OAuth with PIN
// approval. Every piece of OAuth state is in the lifecycle store (operator
// routes under /v1/external-mcp/, src/external_mcp.rs), so replicas are
// stateless and interchangeable. Tokens never leave this process unhashed and
// are never logged.
import {
  CodemodeSandbox,
  renderDeclarations,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import { createHash, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  AdmRefused,
  DEFAULT_TIMEOUT_SECONDS,
  MAXIMUM_TIMEOUT_SECONDS,
  runAdm,
} from "./adm.ts";
import { type Attachment, attachmentGlobals } from "./attachments.ts";

export type Lifecycle = (
  method: string,
  path: string,
  body?: unknown,
  options?: { timeoutMs?: number },
) => Promise<{ status: number; body: any }>;

export type ExternalMcpOptions = {
  /** The URL exactly as entered in Claude: https://HOST/mcp. */
  publicUrl: string;
  lifecycle: Lifecycle;
  admBinary: string;
  admEnvironment: Record<string, string>;
  /** The adm release this server was installed from (ADM_RELEASE); undefined for an unreleased build. */
  release?: string;
  log?: (event: Record<string, unknown>) => void;
};

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SANDBOX_MEMORY_BYTES = 64 * 1024 * 1024;
/** A script may run several adm calls; each is bounded by its own timeout. */
const SCRIPT_TIMEOUT_MS = (MAXIMUM_TIMEOUT_SECONDS + 60) * 1000;
const BODY_LIMIT_BYTES = 1024 * 1024;
/** Requests per client address per minute, per replica. */
const RATE_LIMITS = { register: 10, authorize: 30, token: 60 } as const;
const APPROVAL_POLL_SECONDS = 25;

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const secret = (prefix: string) =>
  `${prefix}_${randomBytes(32).toString("base64url")}`;

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES)
      throw new HttpError(413, "request body exceeds 1 MiB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const admSignature =
  "(args: string[], options?: { stdin?: string; timeoutSeconds?: number }): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: true }>";

export const EXECUTE_DESCRIPTION_HEADER = `Run JavaScript that drives the ADM CLI (\`adm\`) of this installation, in its cluster. The code is the body of an async function: use await and return a value. The main capability is adm(args, options): it runs the real adm binary with the argument array (no shell), with no TTY and no stdin unless options.stdin is given, and returns {exitCode, stdout, stderr}. A non-zero exit is returned, not thrown, so read stderr for the CLI's own error. Calls time out after options.timeoutSeconds (default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAXIMUM_TIMEOUT_SECONDS}) and are killed, with timedOut: true. Learn a command with adm help <command>, for example adm(["help", "create"]), and prefer --json where a command has it. Interactive commands (attach, port, claude, an interactive shell) and client-machine commands (setup, update, herdr, ...) are refused with the reason. To see a page or a file, call screenshot(workspace, url) or attachFile(workspace, path): the PNG or file is attached to this call's result as MCP content (up to 4 MiB each, 8 MiB per call; bigger files are refused) and the call returns only its size, so don't print or base64 files through adm exec. There is no fetch, process, require or timer. Example: return JSON.parse((await adm(["list", "--json"])).stdout).map(w => w.name)`;

function rateLimiter() {
  const counts = new Map<string, { window: number; count: number }>();
  return (route: keyof typeof RATE_LIMITS, ip: string) => {
    const window = Math.floor(Date.now() / 60_000);
    const key = `${route} ${ip}`;
    const entry = counts.get(key);
    if (!entry || entry.window !== window) {
      if (counts.size > 10_000)
        for (const [stale, value] of counts)
          if (value.window !== window) counts.delete(stale);
      counts.set(key, { window, count: 1 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE_LIMITS[route];
  };
}

/** A 5xx says nothing about the request: the lifecycle can't answer right now (ADM-229). */
function requireLifecycle(answer: { status: number }) {
  if (answer.status >= 500)
    throw new HttpError(503, "the ADM lifecycle is unavailable");
}

export function createExternalMcpServer(options: ExternalMcpOptions) {
  const { lifecycle, publicUrl } = options;
  const log =
    options.log ??
    ((event) => process.stderr.write(`${JSON.stringify(event)}\n`));
  const origin = new URL(publicUrl).origin;
  const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource`;
  const limited = rateLimiter();

  // Readiness (ADM-182): the lifecycle turns away every request from another
  // release, so a replica on one gets no traffic until it is replaced. Asked
  // on every probe; logged when the answer changes.
  let lastReadiness = "";
  const readiness = async () => {
    const release = options.release ?? null;
    let result: { status: number; body: Record<string, unknown> };
    try {
      const health = await lifecycle("GET", "/health", undefined, {
        timeoutMs: 3_000,
      });
      const lifecycleRelease = health.body?.release ?? null;
      if (health.status !== 200)
        result = {
          status: 503,
          body: {
            status: "lifecycle_unavailable",
            release,
            message: `the ADM lifecycle is unhealthy (${health.status}): ${health.body?.error ?? JSON.stringify(health.body)}`,
          },
        };
      else if (lifecycleRelease !== release)
        result = {
          status: 503,
          body: {
            status: "release_mismatch",
            release,
            lifecycleRelease,
            message: `this external MCP runs adm ${release ?? "(unreleased build)"}, but the lifecycle runs ${lifecycleRelease ?? "(unreleased build)"}; the lifecycle turns away its token checks, so it takes no traffic until adm update replaces it`,
          },
        };
      else
        result = {
          status: 200,
          body: { status: "ready", release, lifecycleRelease },
        };
    } catch (error) {
      result = {
        status: 503,
        body: {
          status: "lifecycle_unreachable",
          release,
          message: (error as Error).message,
        },
      };
    }
    const summary = `${result.status} ${result.body.status} ${result.body.lifecycleRelease ?? ""}`;
    if (summary !== lastReadiness) {
      lastReadiness = summary;
      log({
        event: result.status === 200 ? "ready" : "not_ready",
        ...result.body,
      });
    }
    return result;
  };

  const admGlobal = (clientId: string): CodemodeTool => ({
    name: "adm",
    spread: true,
    signature: admSignature,
    description:
      "Runs adm with this argument array and returns its exit code and output.",
    execute: async (callArgs, { signal }) => {
      const [args, admOptions] = callArgs as [unknown, unknown];
      const started = Date.now();
      try {
        const result = await runAdm(
          options.admBinary,
          options.admEnvironment,
          args,
          admOptions,
          signal,
        );
        log({
          event: "adm",
          clientId,
          args,
          exitCode: result.exitCode,
          timedOut: result.timedOut ?? false,
          durationMs: Date.now() - started,
        });
        return result;
      } catch (error) {
        log({
          event: "adm",
          clientId,
          args,
          refused: error instanceof AdmRefused,
          error: (error as Error).message,
        });
        throw error;
      }
    },
  });
  const globals = (clientId: string, attachments: Attachment[]) => [
    admGlobal(clientId),
    ...(attachmentGlobals(
      options.admBinary,
      options.admEnvironment,
      attachments,
    ) as CodemodeTool[]),
  ];
  const executeDescription = `${EXECUTE_DESCRIPTION_HEADER}\n\n${renderDeclarations(
    { globals: globals("", []) },
  )}`;

  const execute = async (
    clientId: string,
    code: unknown,
    signal: AbortSignal,
  ) => {
    if (typeof code !== "string" || code.trim() === "")
      return {
        isError: true,
        content: [
          { type: "text", text: "execute needs code: a string of JavaScript" },
        ],
      };
    log({ event: "execute", clientId, code });
    const attachments: Attachment[] = [];
    const sandbox = new CodemodeSandbox({
      globals: globals(clientId, attachments),
      memoryLimitBytes: SANDBOX_MEMORY_BYTES,
      timeoutMs: SCRIPT_TIMEOUT_MS,
    });
    try {
      const result = await sandbox.execute(code, { signal });
      const output = result.output.map((item) =>
        item.type === "text"
          ? { type: "text", text: item.text }
          : { type: "image", data: item.data, mimeType: item.mimeType },
      );
      if (!result.ok) {
        log({
          event: "execute_failed",
          clientId,
          kind: result.error.kind,
          message: result.error.message,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `${result.error.kind === "script" ? (result.error.name ?? "Error") : result.error.kind}: ${result.error.message}`,
            },
            ...output,
            ...attachments,
          ],
        };
      }
      return {
        content: [
          ...output,
          ...attachments,
          {
            type: "text",
            text:
              result.value === undefined
                ? "undefined"
                : JSON.stringify(result.value, null, 2),
          },
        ],
        structuredContent: { value: result.value ?? null },
      };
    } finally {
      await sandbox.close();
    }
  };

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

  const json = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    response.end(JSON.stringify(value));
  };

  const oauthError = (
    response: ServerResponse,
    ip: string,
    status: number,
    error: string,
    description: string,
  ) => {
    log({ event: "auth_failed", ip, reason: `${error}: ${description}` });
    json(response, status, { error, error_description: description });
  };

  const handleRegister = async (
    request: IncomingMessage,
    response: ServerResponse,
    ip: string,
  ) => {
    let metadata: any;
    try {
      metadata = JSON.parse(await readBody(request));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      return oauthError(
        response,
        ip,
        400,
        "invalid_client_metadata",
        "the body is not JSON",
      );
    }
    const registered = await lifecycle("POST", "/v1/external-mcp/clients", {
      clientName:
        typeof metadata?.client_name === "string"
          ? metadata.client_name
          : undefined,
      redirectUris: metadata?.redirect_uris,
    });
    requireLifecycle(registered);
    if (registered.status !== 200)
      return oauthError(
        response,
        ip,
        400,
        registered.body?.error?.code ?? "invalid_client_metadata",
        registered.body?.error?.message ?? "registration refused",
      );
    json(response, 201, {
      client_id: registered.body.clientId,
      client_name: registered.body.clientName,
      redirect_uris: registered.body.redirectUris,
      client_id_issued_at: registered.body.createdAt,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  };

  const page = (
    response: ServerResponse,
    status: number,
    title: string,
    body: string,
    script = "",
  ) => {
    const nonce = randomBytes(16).toString("base64");
    response.writeHead(status, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    });
    response.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#222}
.code{font:700 2.4rem/1.2 ui-monospace,monospace;letter-spacing:.12em;margin:1rem 0}
pre{background:#f3f3f3;padding:.75rem;border-radius:6px;white-space:pre-wrap}</style></head>
<body>${body}${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`);
  };

  const handleAuthorize = async (
    url: URL,
    response: ServerResponse,
    ip: string,
  ) => {
    const query = url.searchParams;
    const refuse = (reason: string) => {
      log({ event: "auth_failed", ip, reason: `authorize: ${reason}` });
      page(
        response,
        400,
        "ADM connector refused",
        `<h1>This connection request was refused</h1><p>${escapeHtml(reason)}</p>`,
      );
    };
    if (query.get("response_type") !== "code")
      return refuse("response_type must be code");
    if (query.get("code_challenge_method") !== "S256")
      return refuse("PKCE with code_challenge_method S256 is required");
    const resource = query.get("resource");
    if (resource !== null && resource !== publicUrl)
      return refuse(`resource must be ${publicUrl}`);
    for (const field of ["client_id", "redirect_uri", "code_challenge"])
      if (!query.get(field)) return refuse(`${field} is required`);
    const created = await lifecycle("POST", "/v1/external-mcp/approvals", {
      clientId: query.get("client_id"),
      redirectUri: query.get("redirect_uri"),
      codeChallenge: query.get("code_challenge"),
      state: query.get("state") ?? undefined,
    });
    requireLifecycle(created);
    if (created.status !== 200)
      return refuse(created.body?.error?.message ?? "the request was refused");
    const approval = created.body;
    log({
      event: "approval_pending",
      ip,
      clientId: query.get("client_id"),
      approvalId: approval.approvalId,
    });
    page(
      response,
      200,
      "Approve ADM connector",
      `<main data-approval="${escapeHtml(approval.approvalId)}" data-user-code="${escapeHtml(approval.userCode)}">
<h1>Connect ${escapeHtml(approval.clientName)} to ADM</h1>
<p>On a machine where you run <code>adm</code>, approve this connector:</p>
<p class="code">${escapeHtml(approval.userCode)}</p>
<pre>adm external-mcp approve ${escapeHtml(approval.userCode)}</pre>
<p>After approval this page returns to <b>${escapeHtml(approval.redirectHost)}</b>. The code expires in 10 minutes. If you did not start this connection, do not approve it.</p>
<p id="status">Waiting for approval…</p></main>`,
      `const main=document.querySelector("main"),status=document.getElementById("status");
(async()=>{for(;;){let body;try{const r=await fetch("/authorize/wait?approval="+encodeURIComponent(main.dataset.approval));body=await r.json();}catch{await new Promise(r=>setTimeout(r,2000));continue;}
if(body.status==="pending")continue;if(body.redirect){status.textContent="Approved. Returning to Claude…";location.replace(body.redirect);return;}
status.textContent=body.message||(body.error==="unavailable"&&"ADM is unavailable right now. Connect again from Claude.")||"This sign-in can no longer be approved. Connect again from Claude.";return;}})();`,
    );
  };

  const handleAuthorizeWait = async (url: URL, response: ServerResponse) => {
    const approval = url.searchParams.get("approval") ?? "";
    if (!/^[0-9a-f]{32}$/.test(approval))
      return json(response, 404, {
        status: "unknown",
        message: "unknown approval",
      });
    const waited = await lifecycle(
      "GET",
      `/v1/external-mcp/approvals/${approval}/wait?seconds=${APPROVAL_POLL_SECONDS}`,
      undefined,
      { timeoutMs: (APPROVAL_POLL_SECONDS + 15) * 1000 },
    );
    if (waited.status === 404)
      return json(response, 404, {
        status: "unknown",
        message: "unknown approval",
      });
    if (waited.status !== 200)
      throw new HttpError(503, "the ADM lifecycle is unavailable");
    const status = waited.body.status;
    if (status === "pending") return json(response, 200, { status });
    if (status === "expired")
      return json(response, 410, {
        status,
        message:
          "The code expired before it was approved. Connect again from Claude.",
      });
    if (status === "redeemed")
      return json(response, 409, {
        status,
        message: "This approval was already used. Connect again from Claude.",
      });
    const code = secret("admc");
    const issued = await lifecycle(
      "POST",
      `/v1/external-mcp/approvals/${approval}/code`,
      { codeHash: sha256(code) },
    );
    requireLifecycle(issued);
    if (issued.status !== 200)
      return json(response, issued.status === 410 ? 410 : 409, {
        status: issued.status === 410 ? "expired" : "redeemed",
        message: issued.body?.error?.message,
      });
    const redirect = new URL(issued.body.redirectUri);
    redirect.searchParams.set("code", code);
    if (issued.body.state)
      redirect.searchParams.set("state", issued.body.state);
    json(response, 200, { status: "approved", redirect: redirect.toString() });
  };

  const handleToken = async (
    request: IncomingMessage,
    response: ServerResponse,
    ip: string,
    context: { clientId?: string },
  ) => {
    const form = new URLSearchParams(await readBody(request));
    const grantType = form.get("grant_type");
    const clientId = form.get("client_id");
    if (clientId) context.clientId = clientId;
    const access = secret("adma");
    const refresh = secret("admr");
    let exchanged;
    if (grantType === "authorization_code") {
      const code = form.get("code");
      const redirectUri = form.get("redirect_uri");
      const verifier = form.get("code_verifier");
      if (!code || !redirectUri || !verifier || !clientId)
        return oauthError(
          response,
          ip,
          400,
          "invalid_request",
          "code, redirect_uri, client_id and code_verifier are required",
        );
      exchanged = await lifecycle("POST", "/v1/external-mcp/token", {
        grantType,
        codeHash: sha256(code),
        clientId,
        redirectUri,
        codeVerifier: verifier,
        accessHash: sha256(access),
        refreshHash: sha256(refresh),
      });
    } else if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken || !clientId)
        return oauthError(
          response,
          ip,
          400,
          "invalid_request",
          "refresh_token and client_id are required",
        );
      exchanged = await lifecycle("POST", "/v1/external-mcp/token", {
        grantType,
        refreshHash: sha256(refreshToken),
        clientId,
        accessHash: sha256(access),
        newRefreshHash: sha256(refresh),
      });
    } else
      return oauthError(
        response,
        ip,
        400,
        "unsupported_grant_type",
        "grant_type must be authorization_code or refresh_token",
      );
    if (exchanged.status === 400)
      return oauthError(
        response,
        ip,
        400,
        exchanged.body?.error?.code ?? "invalid_grant",
        exchanged.body?.error?.message ?? "refused",
      );
    if (exchanged.status !== 200)
      throw new HttpError(503, "the ADM lifecycle is unavailable");
    log({
      event: "token_issued",
      ip,
      clientId,
      grantType,
      grantId: exchanged.body.grantId,
    });
    json(response, 200, {
      access_token: access,
      token_type: "Bearer",
      expires_in: exchanged.body.expiresIn,
      refresh_token: refresh,
    });
  };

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
        return json(response, 200, {
          resource: publicUrl,
          authorization_servers: [origin],
          bearer_methods_supported: ["header"],
          resource_name: "ADM",
        });
      if (route === "GET /.well-known/oauth-authorization-server")
        return json(response, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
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
