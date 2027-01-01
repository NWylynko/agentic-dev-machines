// Local HTTPS CONNECT proxy for an agy workspace (ADM-393, piece 5c).
//
// An agy workspace never holds a real Google token. This proxy runs on
// 127.0.0.1:0 inside the workspace's runner, owned by AgySession:
// - Speaks CONNECT only (everything else is refused with 405).
// - Intercepts daily-cloudcode-pa.googleapis.com:443 and www.googleapis.com:443
//   with an ephemeral CA (name-constrained to those two names, 30-day validity)
//   and leaf cert generated via `openssl`. Private keys live in a 0700 runner
//   state directory only for the instant of generation and are deleted once
//   loaded into memory.
// - Forwards intercepted requests to `{gatewayUrl}/google/HOST/RAW-PATH-AND-QUERY`
//   with `Authorization: Bearer <Pod gateway token>` read fresh per call,
//   stripping caller Authorization, Cookie, Host, and hop-by-hop headers.
//   Never judges paths (the gateway does). Streams bytes both ways with
//   back-pressure and propagates drops in either direction without retrying.
// - Refuses `play.googleapis.com` (telemetry) without connecting.
// - Tunnels every other host:port untouched byte for byte so git, cargo, npm,
//   etc. see the real upstream TLS certificate; refused connections return 502.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  Agent as HttpAgent,
  createServer as createHttpServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { createSecureContext, TLSSocket, type SecureContext } from "node:tls";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const AGY_GOOGLE_INTERCEPTED_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "www.googleapis.com",
] as const;

const INTERCEPTED_HOSTS: ReadonlySet<string> = new Set(
  AGY_GOOGLE_INTERCEPTED_HOSTS,
);

const REFUSED_HOSTS: ReadonlySet<string> = new Set(["play.googleapis.com"]);

export const AGY_NOT_ADMITTED_MESSAGE =
  "ADM is not signed in to Google: run adm login agy";

export const AGY_GATEWAY_UNREACHABLE_MESSAGE =
  "ADM's Google gateway can't be reached";

export const AGY_AUTH_METHOD = "consumer";

const DEFAULT_CERT_VALIDITY_DAYS = 30;
const DEFAULT_RENEW_AFTER_MS = 25 * 24 * 60 * 60 * 1000;
const MAX_TIMEOUT_STEP_MS = 24 * 60 * 60 * 1000;
const MAX_ERROR_SNIFF_BYTES = 16 * 1024;
const MAX_GATEWAY_MESSAGE_CHARS = 300;
const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;

function sanitizeGatewayMessage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const oneLine = raw.replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  if (oneLine.length <= MAX_GATEWAY_MESSAGE_CHARS) return oneLine;
  return `${oneLine.slice(0, MAX_GATEWAY_MESSAGE_CHARS - 1)}…`;
}

const REQUIRED_NO_PROXY = [
  "localhost",
  "127.0.0.1",
  "::1",
  ".svc",
  ".cluster.local",
] as const;

const SYSTEM_CA_CANDIDATES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
  "/etc/ssl/ca-bundle.pem",
] as const;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "authorization",
  "cookie",
  "host",
]);

export type AgyGoogleGatewayConfig = {
  url: string;
  tokenFile: string;
};

export function agyGoogleGatewayFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): AgyGoogleGatewayConfig | undefined {
  const url = env.ADM_AGY_GATEWAY_URL?.trim();
  const tokenFile = env.ADM_AGY_GATEWAY_TOKEN_FILE?.trim();
  if (!url || !tokenFile) return undefined;
  return { url, tokenFile };
}

export type AgyGoogleProxyOptions = {
  gatewayUrl: string;
  gatewayTokenFile: string;
  /** Runner-owned 0700 state directory for ephemeral keygen and combined CA bundle. */
  stateDirectory: string;
  /** Optional override for the system CA bundle path. */
  systemCaFile?: string;
  /** CA and leaf certificate validity in days (default: 30). */
  certValidityDays?: number;
  /** Delay before triggering certificate renewal (default: 25 days). */
  renewAfterMs?: number;
  /** Invoked once when the current certificate is due for renewal. */
  onRenewalDue?: () => void;
};

export type AgyGoogleFailure = {
  kind: "not_admitted" | "unreachable";
  message: string;
  seq: number;
};

/** OpenSSL config for the ephemeral CA with critical name constraints. */
export function buildCaOpenSslConfig(): string {
  const permitted = AGY_GOOGLE_INTERCEPTED_HOSTS.map(
    (host) => `permitted;DNS:${host}`,
  ).join(", ");
  return `[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no

[dn]
CN = ADM Local Agy Google Proxy CA

[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
nameConstraints = critical, ${permitted}
`;
}

function buildLeafOpenSslConfig(): string {
  const san = AGY_GOOGLE_INTERCEPTED_HOSTS.map((host) => `DNS:${host}`).join(
    ", ",
  );
  return `[req]
distinguished_name = dn
prompt = no

[dn]
CN = ${AGY_GOOGLE_INTERCEPTED_HOSTS[0]}

[v3_leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
subjectAltName = ${san}
`;
}

async function readSystemCaBundle(
  overridePath: string | undefined,
  excludePath: string,
): Promise<string> {
  const candidates = [
    overridePath,
    process.env.SSL_CERT_FILE,
    ...SYSTEM_CA_CANDIDATES,
  ].filter(
    (candidate): candidate is string =>
      typeof candidate === "string" &&
      candidate.length > 0 &&
      candidate !== excludePath,
  );
  for (const candidate of candidates) {
    try {
      const content = await readFile(candidate, "utf8");
      if (content.includes("-----BEGIN CERTIFICATE-----")) return content;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "Could not locate system CA certificates to build agy's SSL_CERT_FILE",
  );
}

async function atomicWriteFile(
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, "wx", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(mode);
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  await rename(tempPath, path);
}

/**
 * Writes the made-up agy login file and empty session marker in `$HOME`,
 * replacing any existing file so a workspace HOME never holds a real login.
 */
export async function writePlaceholderAgyLogin(
  homeDirectory: string,
  now = Date.now(),
): Promise<{ tokenFile: string; sessionFile: string }> {
  const dir = join(homeDirectory, ".gemini", "antigravity-cli");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const tokenFile = join(dir, "antigravity-oauth-token-unified");
  const sessionFile = join(dir, "antigravity-oauth-token-unified-session");
  const payload = JSON.stringify({
    token: {
      access_token: "adm-placeholder",
      token_type: "Bearer",
      refresh_token: "adm-placeholder",
      expiry: new Date(now + TEN_YEARS_MS).toISOString(),
    },
    auth_method: AGY_AUTH_METHOD,
    unified: true,
    id_token_email: "agy@adm.invalid",
  });
  await atomicWriteFile(tokenFile, payload, 0o600);
  await atomicWriteFile(sessionFile, "", 0o600);
  return { tokenFile, sessionFile };
}

function parseConnectAuthority(
  raw: string,
): { host: string; port: number } | undefined {
  if (!raw || /[\s\r\n\0]/.test(raw)) return undefined;
  let host: string;
  let portText: string;
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]:");
    if (close <= 1) return undefined;
    host = raw.slice(1, close);
    portText = raw.slice(close + 2);
  } else {
    const colon = raw.lastIndexOf(":");
    if (colon <= 0 || raw.indexOf(":") !== colon) return undefined;
    host = raw.slice(0, colon);
    portText = raw.slice(colon + 1);
  }
  if (!host || !/^\d+$/.test(portText)) return undefined;
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port };
}

function nominatedConnectionHeaders(headers: IncomingHttpHeaders): Set<string> {
  const extra = new Set<string>();
  const connection = headers.connection;
  const values = Array.isArray(connection)
    ? connection
    : connection
      ? [connection]
      : [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const name = part.trim().toLowerCase();
      if (name) extra.add(name);
    }
  }
  return extra;
}

function filterRequestHeaders(
  incoming: IncomingHttpHeaders,
  podToken: string,
): OutgoingHttpHeaders {
  const extraDrop = nominatedConnectionHeaders(incoming);
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower) || extraDrop.has(lower)) continue;
    headers[lower] = value;
  }
  headers.authorization = `Bearer ${podToken}`;
  return headers;
}

function filterResponseHeaders(
  incoming: IncomingHttpHeaders,
): OutgoingHttpHeaders {
  const extraDrop = nominatedConnectionHeaders(incoming);
  const headers: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || extraDrop.has(lower)) continue;
    headers[lower] = value;
  }
  return headers;
}

function mergeNoProxy(existing: string | undefined): string {
  const items: string[] = [];
  const seen = new Set<string>();
  for (const entry of [
    ...REQUIRED_NO_PROXY,
    ...(existing ? existing.split(",") : []),
  ]) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(trimmed);
  }
  return items.join(",");
}

export class AgyGoogleProxy {
  private readonly gatewayBase: URL;
  private readonly gatewayBasePath: string;
  private readonly gatewayTokenFile: string;
  private readonly stateDirectory: string;
  private readonly systemCaFile?: string;
  private readonly certValidityDays: number;
  private readonly renewAfterMs: number;
  private readonly onRenewalDue?: () => void;

  private server?: Server;
  private internalHttpServer?: Server;
  private httpAgent?: HttpAgent;
  private httpsAgent?: HttpsAgent;
  private secureContext?: SecureContext;
  private renewalTimer?: ReturnType<typeof setTimeout>;
  private readonly openSockets = new Set<Duplex>();
  private readonly openRequests = new Set<ClientRequest>();
  private readonly hostByTlsSocket = new WeakMap<Socket, string>();
  private failureSeq = 0;
  private lastFailureRecord?: AgyGoogleFailure;
  private running = false;

  port?: number;
  proxyUrl?: string;
  caBundlePath?: string;
  caCertPem?: string;
  leafCertPem?: string;

  constructor(options: AgyGoogleProxyOptions) {
    this.gatewayBase = new URL(options.gatewayUrl);
    if (
      this.gatewayBase.protocol !== "http:" &&
      this.gatewayBase.protocol !== "https:"
    ) {
      throw new Error(
        `ADM_AGY_GATEWAY_URL must use http: or https:, got ${this.gatewayBase.protocol}`,
      );
    }
    this.gatewayBasePath = this.gatewayBase.pathname.replace(/\/+$/, "");
    this.gatewayTokenFile = options.gatewayTokenFile;
    this.stateDirectory = options.stateDirectory;
    this.systemCaFile = options.systemCaFile;
    this.certValidityDays =
      options.certValidityDays ?? DEFAULT_CERT_VALIDITY_DAYS;
    this.renewAfterMs = options.renewAfterMs ?? DEFAULT_RENEW_AFTER_MS;
    this.onRenewalDue = options.onRenewalDue;
  }

  /** Starts the proxy with freshly generated CA and leaf certificates. */
  async start(): Promise<void> {
    if (this.running) return;
    await mkdir(this.stateDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.stateDirectory, 0o700);

    const certs = await this.generateCertificates();
    const caBundlePath = join(this.stateDirectory, "ca-bundle.pem");
    const systemCa = await readSystemCaBundle(this.systemCaFile, caBundlePath);
    const combined = `${systemCa.trimEnd()}\n${certs.caCertPem.trimEnd()}\n`;
    await atomicWriteFile(caBundlePath, combined, 0o600);

    this.secureContext = createSecureContext({
      key: certs.leafKeyPem,
      cert: certs.leafCertPem,
    });
    this.caCertPem = certs.caCertPem;
    this.leafCertPem = certs.leafCertPem;
    this.caBundlePath = caBundlePath;

    this.httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
    this.httpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });

    const internalServer = createHttpServer((req, res) => {
      void this.handleInterceptedRequest(req, res);
    });
    this.internalHttpServer = internalServer;

    const proxyServer = createHttpServer((_req, res) => {
      res.writeHead(405, {
        "content-type": "text/plain",
        connection: "close",
      });
      res.end("CONNECT only");
    });
    proxyServer.on("upgrade", (_req, socket) => {
      socket.end(
        "HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n",
      );
      socket.destroy();
    });
    proxyServer.on("connect", (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket, head);
    });

    await new Promise<void>((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(0, "127.0.0.1", () => {
        proxyServer.off("error", reject);
        resolve();
      });
    });

    this.server = proxyServer;
    this.port = (proxyServer.address() as AddressInfo).port;
    this.proxyUrl = `http://127.0.0.1:${this.port}`;
    this.running = true;
    this.scheduleRenewal();
  }

  /** Stops the proxy and drops all open tunnels, gateway calls, and timers. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = undefined;
    }
    for (const req of [...this.openRequests]) {
      req.destroy();
    }
    this.openRequests.clear();
    for (const socket of [...this.openSockets]) {
      socket.destroy();
    }
    this.openSockets.clear();
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
    this.httpAgent = undefined;
    this.httpsAgent = undefined;
    this.secureContext = undefined;

    const server = this.server;
    this.server = undefined;
    this.internalHttpServer = undefined;
    this.port = undefined;
    this.proxyUrl = undefined;

    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Environment variables to pass only to agy's child process. */
  agyEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    if (!this.proxyUrl || !this.caBundlePath)
      throw new Error("AgyGoogleProxy is not started");
    const noProxy = mergeNoProxy(baseEnv?.NO_PROXY ?? baseEnv?.no_proxy);
    return {
      HTTPS_PROXY: this.proxyUrl,
      https_proxy: this.proxyUrl,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
      SSL_CERT_FILE: this.caBundlePath,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    };
  }

  /** Most recent gateway refusal or unreachable failure, cleared on any 2xx. */
  lastFailure(): AgyGoogleFailure | undefined {
    return this.lastFailureRecord;
  }

  clearLastFailure(): void {
    this.lastFailureRecord = undefined;
  }

  /** Triggers the renewal callback as if the certificate's renewal window was reached. */
  triggerRenewal(): void {
    if (!this.running) return;
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = undefined;
    }
    this.onRenewalDue?.();
  }

  private recordFailure(
    kind: "not_admitted" | "unreachable",
    gatewayMessage?: string,
  ): void {
    this.lastFailureRecord = {
      kind,
      message:
        kind === "not_admitted"
          ? (sanitizeGatewayMessage(gatewayMessage) ?? AGY_NOT_ADMITTED_MESSAGE)
          : AGY_GATEWAY_UNREACHABLE_MESSAGE,
      seq: ++this.failureSeq,
    };
  }

  private scheduleRenewal(): void {
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = undefined;
    }
    if (!this.onRenewalDue || this.renewAfterMs <= 0) return;
    const renewAt = Date.now() + this.renewAfterMs;
    const arm = () => {
      if (!this.running) return;
      const remaining = renewAt - Date.now();
      if (remaining <= 0) {
        this.triggerRenewal();
        return;
      }
      this.renewalTimer = setTimeout(
        arm,
        Math.min(remaining, MAX_TIMEOUT_STEP_MS),
      );
      this.renewalTimer.unref();
    };
    arm();
  }

  private async generateCertificates(): Promise<{
    caCertPem: string;
    leafCertPem: string;
    leafKeyPem: string;
  }> {
    const workDir = await mkdtemp(join(this.stateDirectory, "tls-"));
    try {
      await chmod(workDir, 0o700);
      const caConfig = join(workDir, "ca.cnf");
      const leafConfig = join(workDir, "leaf.cnf");
      const caKey = join(workDir, "ca.key");
      const caCert = join(workDir, "ca.crt");
      const leafKey = join(workDir, "leaf.key");
      const leafCsr = join(workDir, "leaf.csr");
      const leafCert = join(workDir, "leaf.crt");
      const days = String(this.certValidityDays);

      await writeFile(caConfig, buildCaOpenSslConfig(), { mode: 0o600 });
      await writeFile(leafConfig, buildLeafOpenSslConfig(), { mode: 0o600 });

      await execFileAsync("openssl", [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-sha256",
        "-days",
        days,
        "-keyout",
        caKey,
        "-out",
        caCert,
        "-config",
        caConfig,
      ]);
      await execFileAsync("openssl", [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-sha256",
        "-keyout",
        leafKey,
        "-out",
        leafCsr,
        "-config",
        leafConfig,
      ]);
      await execFileAsync("openssl", [
        "x509",
        "-req",
        "-in",
        leafCsr,
        "-CA",
        caCert,
        "-CAkey",
        caKey,
        "-CAcreateserial",
        "-out",
        leafCert,
        "-days",
        days,
        "-sha256",
        "-extfile",
        leafConfig,
        "-extensions",
        "v3_leaf",
      ]);

      const [caCertPem, leafCertPem, leafKeyPem] = await Promise.all([
        readFile(caCert, "utf8"),
        readFile(leafCert, "utf8"),
        readFile(leafKey, "utf8"),
      ]);
      return { caCertPem, leafCertPem, leafKeyPem };
    } finally {
      // Never leave CA or leaf private keys on disk.
      await rm(workDir, { recursive: true, force: true });
    }
  }

  private trackSocket(socket: Duplex): void {
    this.openSockets.add(socket);
    socket.once("close", () => {
      this.openSockets.delete(socket);
    });
  }

  private handleConnect(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
  ): void {
    this.trackSocket(clientSocket);
    clientSocket.on("error", () => {
      clientSocket.destroy();
    });

    const target = parseConnectAuthority(req.url ?? "");
    if (!target) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const lowerHost = target.host.toLowerCase();
    if (REFUSED_HOSTS.has(lowerHost)) {
      clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    if (target.port === 443 && INTERCEPTED_HOSTS.has(lowerHost)) {
      this.interceptConnect(lowerHost, clientSocket, head);
      return;
    }

    this.tunnelConnect(target.host, target.port, clientSocket, head);
  }

  private interceptConnect(
    host: string,
    clientSocket: Duplex,
    head: Buffer,
  ): void {
    if (!this.running || !this.secureContext || !this.internalHttpServer) {
      clientSocket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
      );
      clientSocket.destroy();
      return;
    }

    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) clientSocket.unshift(head);

    const tlsSocket = new TLSSocket(clientSocket, {
      isServer: true,
      secureContext: this.secureContext,
      ALPNProtocols: ["http/1.1"],
    });
    this.trackSocket(tlsSocket);
    tlsSocket.on("error", () => {
      tlsSocket.destroy();
    });
    this.hostByTlsSocket.set(tlsSocket, host);
    this.internalHttpServer.emit("connection", tlsSocket);
  }

  private tunnelConnect(
    host: string,
    port: number,
    clientSocket: Duplex,
    head: Buffer,
  ): void {
    let connected = false;
    const upstream = netConnect({ host, port });
    this.trackSocket(upstream);

    const onClientCloseBeforeConnect = () => {
      if (!connected) upstream.destroy();
    };
    clientSocket.once("close", onClientCloseBeforeConnect);

    upstream.once("error", () => {
      if (!connected) {
        if (!clientSocket.destroyed) {
          clientSocket.end(
            "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n",
          );
        }
        clientSocket.destroy();
      } else {
        clientSocket.destroy();
      }
      upstream.destroy();
    });

    upstream.once("connect", () => {
      connected = true;
      clientSocket.off("close", onClientCloseBeforeConnect);
      if (clientSocket.destroyed || !this.running) {
        upstream.destroy();
        return;
      }
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);

      clientSocket.on("error", () => upstream.destroy());
      clientSocket.once("close", () => {
        if (!upstream.destroyed) upstream.destroy();
      });
      upstream.once("close", () => {
        if (!clientSocket.writableFinished && !clientSocket.destroyed) {
          clientSocket.end();
        }
      });
    });
  }

  private async handleInterceptedRequest(
    clientReq: IncomingMessage,
    clientRes: ServerResponse,
  ): Promise<void> {
    const host = this.hostByTlsSocket.get(clientReq.socket);
    if (!host || !this.running) {
      if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes
          .writeHead(503, {
            "content-type": "application/json",
            connection: "close",
          })
          .end(
            JSON.stringify({
              error: {
                code: "AGY_GATEWAY_UNREACHABLE",
                message: AGY_GATEWAY_UNREACHABLE_MESSAGE,
              },
            }),
          );
      }
      return;
    }

    let clientGone = false;
    let gatewayReq: ClientRequest | undefined;
    let gatewayRes: IncomingMessage | undefined;

    const onClientClose = () => {
      if (!clientRes.writableFinished) {
        clientGone = true;
        gatewayReq?.destroy();
        gatewayRes?.destroy();
      }
    };
    clientRes.once("close", onClientClose);

    const writeProxyError = (status: number, code: string, message: string) => {
      if (clientGone || clientRes.headersSent || clientRes.destroyed) return;
      const body = Buffer.from(
        JSON.stringify({ error: { code, message } }),
        "utf8",
      );
      clientRes.writeHead(status, {
        "content-type": "application/json",
        "content-length": String(body.length),
      });
      clientRes.end(body);
    };

    // Read the Pod's rotating gateway token fresh for each call.
    let podToken: string;
    try {
      podToken = (await readFile(this.gatewayTokenFile, "utf8")).trim();
    } catch {
      this.recordFailure("unreachable");
      writeProxyError(
        503,
        "AGY_GATEWAY_UNREACHABLE",
        AGY_GATEWAY_UNREACHABLE_MESSAGE,
      );
      clientRes.off("close", onClientClose);
      return;
    }
    if (!podToken) {
      this.recordFailure("unreachable");
      writeProxyError(
        503,
        "AGY_GATEWAY_UNREACHABLE",
        AGY_GATEWAY_UNREACHABLE_MESSAGE,
      );
      clientRes.off("close", onClientClose);
      return;
    }

    if (clientGone || !this.running) {
      clientRes.off("close", onClientClose);
      return;
    }

    const rawUrl = clientReq.url ?? "/";
    const rawSuffix = rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`;
    const targetPath = `${this.gatewayBasePath}/google/${host}${rawSuffix}`;
    const isHttps = this.gatewayBase.protocol === "https:";
    const makeRequest = isHttps ? httpsRequest : httpRequest;
    const headers = filterRequestHeaders(clientReq.headers, podToken);

    const upstreamReq = makeRequest({
      protocol: this.gatewayBase.protocol,
      hostname: this.gatewayBase.hostname,
      port: this.gatewayBase.port || (isHttps ? 443 : 80),
      method: clientReq.method ?? "GET",
      path: targetPath,
      headers,
      agent: isHttps ? this.httpsAgent : this.httpAgent,
    });
    gatewayReq = upstreamReq;
    this.openRequests.add(upstreamReq);
    const cleanupRequest = () => {
      this.openRequests.delete(upstreamReq);
      clientRes.off("close", onClientClose);
    };

    upstreamReq.once("error", () => {
      this.openRequests.delete(upstreamReq);
      if (clientGone || !this.running) {
        clientRes.off("close", onClientClose);
        return;
      }
      if (!clientRes.headersSent) {
        this.recordFailure("unreachable");
        writeProxyError(
          502,
          "AGY_GATEWAY_UNREACHABLE",
          AGY_GATEWAY_UNREACHABLE_MESSAGE,
        );
      } else if (!clientRes.destroyed) {
        clientRes.destroy();
      }
      clientRes.off("close", onClientClose);
    });

    upstreamReq.once("response", (upstreamRes) => {
      gatewayRes = upstreamRes;
      if (clientGone || !this.running) {
        upstreamRes.destroy();
        cleanupRequest();
        return;
      }

      const status = upstreamRes.statusCode ?? 502;
      if (status >= 200 && status < 300) {
        this.clearLastFailure();
      }

      const outHeaders = filterResponseHeaders(upstreamRes.headers);
      if (!clientRes.headersSent && !clientRes.destroyed) {
        clientRes.writeHead(status, outHeaders);
        clientRes.flushHeaders();
      }

      const sniff403 = status === 403;
      const sniffChunks: Buffer[] = [];
      let sniffBytes = 0;

      upstreamRes.on("data", (chunk: Buffer) => {
        if (sniff403 && sniffBytes < MAX_ERROR_SNIFF_BYTES) {
          const take = chunk.subarray(0, MAX_ERROR_SNIFF_BYTES - sniffBytes);
          sniffChunks.push(take);
          sniffBytes += take.length;
        }
        if (clientRes.destroyed) {
          upstreamRes.destroy();
          return;
        }
        if (!clientRes.write(chunk)) {
          upstreamRes.pause();
          clientRes.once("drain", () => {
            if (!upstreamRes.destroyed) upstreamRes.resume();
          });
        }
      });

      upstreamRes.once("end", () => {
        if (sniff403 && sniffBytes > 0) {
          try {
            const parsed = JSON.parse(
              Buffer.concat(sniffChunks).toString("utf8"),
            ) as { error?: { code?: unknown; message?: unknown } };
            if (parsed?.error?.code === "AGY_NOT_ADMITTED") {
              this.recordFailure(
                "not_admitted",
                typeof parsed.error.message === "string"
                  ? parsed.error.message
                  : undefined,
              );
            }
          } catch {
            // non-JSON 403 body
          }
        }
        cleanupRequest();
        if (!clientRes.destroyed) clientRes.end();
      });

      upstreamRes.once("error", () => {
        cleanupRequest();
        if (!clientRes.destroyed) clientRes.destroy();
      });

      upstreamRes.once("close", () => {
        cleanupRequest();
        if (!upstreamRes.complete && !clientRes.destroyed) {
          clientRes.destroy();
        }
      });
    });

    // Stream request body to gateway with back-pressure.
    clientReq.on("data", (chunk: Buffer) => {
      if (upstreamReq.destroyed) {
        clientReq.destroy();
        return;
      }
      if (!upstreamReq.write(chunk)) {
        clientReq.pause();
        upstreamReq.once("drain", () => {
          if (!clientReq.destroyed && !upstreamReq.destroyed) {
            clientReq.resume();
          }
        });
      }
    });
    clientReq.once("end", () => {
      if (!upstreamReq.destroyed) upstreamReq.end();
    });
    clientReq.once("error", () => {
      upstreamReq.destroy();
    });
    if (clientReq.readableEnded && !upstreamReq.destroyed) {
      upstreamReq.end();
    }
  }
}
