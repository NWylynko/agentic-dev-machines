// Revokes a connector's login at its own authorization server (RFC 7009), so
// `adm mcp logout` also ends the access of agents that already hold a token.
import {
  discoverAuthorizationServerMetadata,
  type McpOAuthState,
  type OAuthClientInformationMixed,
} from "@earendil-works/pi-mcp/oauth";

/** Says why a login may still work; never quotes the server or a token. */
class NotRevoked extends Error {}

/** Like the token endpoint: https, or the loopback of a test. */
function revocationEndpoint(value: unknown): URL | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return url.protocol === "https:" || (url.protocol === "http:" && loopback)
    ? url
    : undefined;
}

async function revoke(
  oauth: McpOAuthState,
  client: OAuthClientInformationMixed | undefined,
  signal: AbortSignal,
) {
  const server = oauth.discovery?.authorizationServerUrl;
  let metadata = oauth.discovery?.authorizationServerMetadata;
  // Saved at the first sign-in: the server may offer revocation since.
  if (server && !metadata?.revocation_endpoint)
    metadata = await discoverAuthorizationServerMetadata(server, { signal });
  const endpoint = revocationEndpoint(metadata?.revocation_endpoint);
  if (!endpoint || !client)
    throw new NotRevoked("its server offers no way to revoke a login");
  const methods = (metadata!.revocation_endpoint_auth_methods_supported ??
    metadata!.token_endpoint_auth_methods_supported) as unknown;
  const inForm =
    Array.isArray(methods) &&
    methods.includes("client_secret_post") &&
    !methods.includes("client_secret_basic");
  const { access_token, refresh_token } = oauth.tokens!;
  const failures: string[] = [];
  // The refresh token first: many servers end the whole login with it.
  for (const [hint, token] of [
    ["refresh_token", refresh_token],
    ["access_token", access_token],
  ] as const) {
    if (!token) continue;
    const form = new URLSearchParams({ token, token_type_hint: hint });
    const headers: Record<string, string> = {};
    if (client.client_secret && !inForm)
      headers.authorization = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString("base64")}`;
    else {
      form.set("client_id", client.client_id);
      if (client.client_secret) form.set("client_secret", client.client_secret);
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: form,
      // A redirect would hand the token to an address the metadata doesn't name.
      redirect: "manual",
      signal,
    });
    await response.body?.cancel();
    if (!response.ok) failures.push(String(response.status));
  }
  if (failures.length)
    throw new NotRevoked(
      `its server refused to revoke the login (${[...new Set(failures)].join(", ")})`,
    );
}

/**
 * Revoke both tokens of a login that ADM has already dropped. Never throws:
 * returns a sentence on the access that may remain, or nothing when none does.
 */
export async function revokeConnectorLogin(
  oauth: McpOAuthState,
  client: OAuthClientInformationMixed | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  try {
    await revoke(oauth, client, signal);
    return undefined;
  } catch (error) {
    const reason =
      error instanceof NotRevoked
        ? error.message
        : signal.aborted
          ? "its server didn't answer in time"
          : "its server couldn't be asked to revoke the login";
    const expires = oauth.tokensExpireAt;
    if (expires !== undefined && expires <= Date.now()) return undefined;
    return expires === undefined
      ? `An agent that is already connected may keep access: ${reason}, and gave its token no end. Remove ADM's access in that server's own settings to end it.`
      : `An agent that is already connected may keep access until its token expires, within ${Math.ceil((expires - Date.now()) / 60_000)} min: ${reason}.`;
  }
}
