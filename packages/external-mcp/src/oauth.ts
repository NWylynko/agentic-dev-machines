// The OAuth 2.1 authorization server: metadata, client registration, the
// approval behind /authorize, and tokens. Its state is in the lifecycle
// store, which only ever sees SHA-256 hashes of codes and tokens.
import type { IncomingMessage, ServerResponse } from "node:http";
import { approvalPage, refusalPage } from "./approval-page.ts";
import {
  HttpError,
  json,
  type Lifecycle,
  type Log,
  readBody,
  requireLifecycle,
} from "./http.ts";
import { secret, sha256 } from "./secrets.ts";

const APPROVAL_POLL_SECONDS = 25;
// A token request spends the code or refresh token it brings. Giving up before
// the lifecycle does would lose the new tokens and leave Claude with a spent
// one, so this is longer than the lifecycle can wait for its database (ADM-233).
// src/external_mcp.rs has a test that reads this line.
const TOKEN_TIMEOUT_MS = 30_000;

export function createOAuth(options: {
  publicUrl: string;
  lifecycle: Lifecycle;
  log: Log;
}) {
  const { lifecycle, log, publicUrl } = options;
  const origin = new URL(publicUrl).origin;

  const resourceMetadata = {
    resource: publicUrl,
    authorization_servers: [origin],
    bearer_methods_supported: ["header"],
    resource_name: "ADM",
  };
  const serverMetadata = {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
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

  const handleAuthorize = async (
    url: URL,
    response: ServerResponse,
    ip: string,
  ) => {
    const query = url.searchParams;
    const refuse = (reason: string) => {
      log({ event: "auth_failed", ip, reason: `authorize: ${reason}` });
      refusalPage(response, reason);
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
    approvalPage(response, approval);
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
    const exchange = (body: Record<string, string>) =>
      lifecycle("POST", "/v1/external-mcp/token", body, {
        timeoutMs: TOKEN_TIMEOUT_MS,
      });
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
      exchanged = await exchange({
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
      exchanged = await exchange({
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

  return {
    resourceMetadata,
    serverMetadata,
    handleRegister,
    handleAuthorize,
    handleAuthorizeWait,
    handleToken,
  };
}
