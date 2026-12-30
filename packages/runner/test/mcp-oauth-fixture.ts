// A remote MCP server with its own OAuth 2.1 authorization server, shaped like
// Linear's: protected-resource discovery, dynamic client registration, PKCE
// authorization codes, rotating refresh tokens and Streamable HTTP JSON-RPC.
// The authorization endpoint approves immediately, standing in for the user's
// browser consent, and redirects to the registered loopback callback.
// `dynamicRegistration: false` makes it shaped like GitHub's instead: no
// registration endpoint, one pre-registered confidential client (`client`)
// whose callback is http://127.0.0.1/callback on any port.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type FixtureEvent = {
  type: string;
  tool?: string;
  grant?: string | null;
  method?: string;
  hint?: string | null;
  redirectUris?: string[];
  scope?: string | null;
};

const PREREGISTERED_CLIENT = {
  client_id: "preregistered-client",
  client_secret: "preregistered-client-secret",
};

export async function startMcpOAuthServer({
  accessTokenSeconds = 3600,
  dynamicRegistration = true,
  scopes = ["read"],
  revocation,
  onWait,
  extraTools = [],
}: {
  /** null: the server doesn't say when its tokens expire. */
  accessTokenSeconds?: number | null;
  /** Offer RFC 7009 revocation, one that answers 500, or one that never answers. */
  revocation?: "works" | "fails" | "hangs";
  dynamicRegistration?: boolean;
  /** Every scope the server says it has. */
  scopes?: string[];
  /** Offer a `wait` tool whose call holds until the test releases it. */
  onWait?: (release: (text: string) => void) => void;
  /** Names of more tools to offer, each answering "NAME answered". */
  extraTools?: string[];
} = {}) {
  const clients = new Map<
    string,
    { redirect_uris?: string[]; client_secret?: string }
  >();
  if (!dynamicRegistration)
    clients.set(PREREGISTERED_CLIENT.client_id, {
      client_secret: PREREGISTERED_CLIENT.client_secret,
    });
  const redirectAllowed = (
    client: { redirect_uris?: string[] },
    redirect: string,
  ) => {
    if (client.redirect_uris) return client.redirect_uris.includes(redirect);
    const url = URL.canParse(redirect) ? new URL(redirect) : null;
    return (
      url?.origin.startsWith("http://127.0.0.1:") === true &&
      url.pathname === "/callback"
    );
  };
  const codes = new Map<
    string,
    { clientId: string | null; redirect: string; challenge: string | null }
  >();
  const accessTokens = new Map<string, string>();
  const refreshTokens = new Map<string, string>();
  const issuedTokens: string[] = [];
  const events: FixtureEvent[] = [];
  let sequence = 0;
  let base = "";
  let holdSessions: Promise<void> | undefined;
  let holdRefresh: Promise<void> | undefined;
  let holdSignIn: Promise<void> | undefined;
  let dropNextCall = false;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", base);
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const json = (
      status: number,
      value: unknown,
      headers: Record<string, string> = {},
    ) =>
      response
        .writeHead(status, { "content-type": "application/json", ...headers })
        .end(JSON.stringify(value));
    if (
      request.method === "GET" &&
      url.pathname.startsWith("/.well-known/oauth-protected-resource")
    )
      return json(200, {
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: scopes,
      });
    if (
      request.method === "GET" &&
      url.pathname === "/.well-known/oauth-authorization-server"
    )
      return json(200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        ...(dynamicRegistration
          ? {
              registration_endpoint: `${base}/register`,
              token_endpoint_auth_methods_supported: ["none"],
            }
          : {}),
        ...(revocation ? { revocation_endpoint: `${base}/revoke` } : {}),
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
    if (
      dynamicRegistration &&
      request.method === "POST" &&
      url.pathname === "/register"
    ) {
      const metadata = JSON.parse(raw);
      const clientId = `client-${++sequence}`;
      clients.set(clientId, metadata);
      events.push({ type: "register", redirectUris: metadata.redirect_uris });
      return json(201, { ...metadata, client_id: clientId });
    }
    if (request.method === "GET" && url.pathname === "/authorize") {
      const clientId = url.searchParams.get("client_id");
      const client = clients.get(clientId ?? "");
      const redirect = url.searchParams.get("redirect_uri") ?? "";
      if (!client || !redirectAllowed(client, redirect))
        return json(400, { error: "invalid_request" });
      const code = `code-${++sequence}`;
      codes.set(code, {
        clientId,
        redirect,
        challenge: url.searchParams.get("code_challenge"),
      });
      const location = new URL(redirect);
      location.searchParams.set("code", code);
      location.searchParams.set("state", url.searchParams.get("state") ?? "");
      events.push({ type: "authorize", scope: url.searchParams.get("scope") });
      return response.writeHead(302, { location: String(location) }).end();
    }
    if (
      request.method === "POST" &&
      ["/token", "/revoke"].includes(url.pathname) &&
      (url.pathname === "/token" || revocation)
    ) {
      const form = new URLSearchParams(raw);
      // Client authentication: HTTP Basic or the form, as GitHub accepts both.
      const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "");
      const [clientId, clientSecret] = basic
        ? Buffer.from(basic[1]!, "base64").toString().split(":")
        : [form.get("client_id"), form.get("client_secret")];
      const client = clients.get(clientId ?? "");
      if (
        !client ||
        (client.client_secret !== undefined &&
          client.client_secret !== clientSecret)
      ) {
        events.push({ type: "client-rejected" });
        return json(401, { error: "invalid_client" });
      }
      if (url.pathname === "/revoke") {
        const token = form.get("token") ?? "";
        events.push({ type: "revoke", hint: form.get("token_type_hint") });
        if (revocation === "hangs") return;
        // As a careless server might: the token is in its error.
        if (revocation === "fails")
          return json(500, { error: "server_error", error_description: token });
        accessTokens.delete(token);
        refreshTokens.delete(token);
        return response.writeHead(200).end();
      }
      let grant: string | undefined;
      if (form.get("grant_type") === "authorization_code") {
        const issued = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (
          !issued ||
          issued.challenge !== challenge ||
          issued.redirect !== form.get("redirect_uri") ||
          issued.clientId !== clientId
        )
          return json(400, { error: "invalid_grant" });
        grant = issued.clientId!;
      } else if (form.get("grant_type") === "refresh_token") {
        events.push({ type: "refresh" });
        grant = refreshTokens.get(form.get("refresh_token") ?? "");
        refreshTokens.delete(form.get("refresh_token") ?? "");
        if (!grant) return json(400, { error: "invalid_grant" });
      } else return json(400, { error: "unsupported_grant_type" });
      const access = `access-${randomBytes(8).toString("hex")}`;
      const refresh = `refresh-${randomBytes(8).toString("hex")}`;
      issuedTokens.push(access, refresh);
      accessTokens.set(access, grant);
      refreshTokens.set(refresh, grant);
      if (form.get("grant_type") === "refresh_token") await holdRefresh;
      else {
        events.push({ type: "code" });
        await holdSignIn;
      }
      events.push({ type: "token", grant: form.get("grant_type") });
      return json(200, {
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        ...(accessTokenSeconds === null
          ? {}
          : { expires_in: accessTokenSeconds }),
      });
    }
    if (url.pathname === "/mcp") {
      const token = request.headers.authorization?.replace(/^Bearer /, "");
      if (!accessTokens.has(token ?? "")) {
        events.push({ type: "unauthorized" });
        return json(
          401,
          { error: "invalid_token" },
          {
            "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
          },
        );
      }
      if (request.method === "DELETE") {
        events.push({ type: "session-closed" });
        return response.writeHead(204).end();
      }
      if (request.method !== "POST") return response.writeHead(405).end();
      const message = JSON.parse(raw);
      if (!("id" in message)) {
        events.push({ type: "notification", method: message.method });
        return response.writeHead(202).end();
      }
      const reply = (result: unknown, headers?: Record<string, string>) =>
        json(200, { jsonrpc: "2.0", id: message.id, result }, headers);
      if (message.method === "initialize") {
        events.push({ type: "initialize" });
        await holdSessions;
        return reply(
          {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          },
          { "mcp-session-id": `session-${++sequence}` },
        );
      }
      if (message.method === "tools/list")
        return reply({
          tools: [
            {
              name: "lookup",
              description: "Look up a fixture issue",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
              },
            },
            {
              name: "hang",
              description: "Wait until the caller gives up",
              inputSchema: { type: "object" },
            },
            ...(onWait
              ? [
                  {
                    name: "wait",
                    description: "Wait for fixture release",
                    inputSchema: { type: "object" },
                  },
                ]
              : []),
            ...extraTools.map((name) => ({
              name,
              description: `Fixture tool ${name}`,
              inputSchema: { type: "object" },
            })),
          ],
        });
      const tool = message.method === "tools/call" ? message.params.name : "";
      if (tool && dropNextCall) {
        dropNextCall = false;
        return request.socket.destroy();
      }
      if (tool) events.push({ type: "call", tool });
      if (tool === "lookup")
        return reply({
          content: [
            {
              type: "text",
              text: `issue ${message.params.arguments.query}: fixture backlog item`,
            },
          ],
        });
      if (extraTools.includes(tool))
        return reply({ content: [{ type: "text", text: `${tool} answered` }] });
      if (tool === "hang") {
        response.once("close", () => events.push({ type: "hang-closed" }));
        return;
      }
      if (tool === "wait" && onWait)
        return onWait((text: string) => {
          if (!response.writableEnded)
            reply({ content: [{ type: "text", text }] });
        });
      return json(200, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "unknown method" },
      });
    }
    json(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: `${base}/mcp`,
    /** The pre-registered client when dynamic registration is off. */
    client: dynamicRegistration ? null : PREREGISTERED_CLIENT,
    events,
    issuedTokens,
    accessTokens,
    refreshTokens,
    /** New sessions get no answer until it resolves: a slow server. */
    set holdSessions(value: Promise<void> | undefined) {
      holdSessions = value;
    },
    /** Token refreshes get no answer until it resolves; the new tokens work. */
    set holdRefresh(value: Promise<void> | undefined) {
      holdRefresh = value;
    },
    /** A sign-in's code gets no tokens until it resolves. */
    set holdSignIn(value: Promise<void> | undefined) {
      holdSignIn = value;
    },
    /** Drop the socket on the next tool call once, causing a fetch TypeError. */
    set dropNextCall(value: boolean) {
      dropNextCall = value;
    },
    /** Expire every issued access token, as an authorization server would. */
    expireAccessTokens() {
      accessTokens.clear();
    },
    /** Revoke the whole grant so refresh fails and the user must sign in again. */
    revokeGrant() {
      accessTokens.clear();
      refreshTokens.clear();
    },
    /** Follow an authorization URL as the user's browser does after consent. */
    async approve(authorizationUrl: string) {
      const response = await fetch(authorizationUrl, { redirect: "manual" });
      if (response.status !== 302)
        throw new Error(
          `authorization failed: ${response.status} ${await response.text()}`,
        );
      return new URL(response.headers.get("location")!);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export type McpOAuthServer = Awaited<ReturnType<typeof startMcpOAuthServer>>;

/**
 * Sign a connector in through the authority's admin API, doing what `adm mcp
 * login` does with the browser's redirect to its loopback callback.
 */
export async function signInConnector(
  authorityUrl: string,
  fixture: McpOAuthServer,
  name: string,
) {
  const call = async (path: string, body: unknown) => {
    const response = await fetch(authorityUrl + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    if (!response.ok) throw new Error(`${path}: ${JSON.stringify(value)}`);
    return value;
  };
  const started = await call(`/v1/connectors/${name}/sign-in`, {
    redirectUrl: "http://127.0.0.1:45873/callback",
  });
  const callback = await fixture.approve(started.authorizationUrl);
  return call(`/v1/connectors/${name}/sign-in/complete`, {
    state: callback.searchParams.get("state"),
    code: callback.searchParams.get("code"),
  });
}
