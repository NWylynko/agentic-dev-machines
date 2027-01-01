// Gateway that adds the installation's Google login to an agy workspace's calls
// (ADM-393). Everything an untrusted agent sends to Google passes through here:
// strict raw-path allowlist, strict HTTP/1.1 framing validation, single-use
// upstream connections, JWT-shaped token check and per-IP admission limit,
// lifecycle admission with short cache and control-port recheck revocation,
// header allowlist, streaming with back-pressure and bounded 401-retry buffering,
// refusedSha256 on 401 retry, and error-body/header token redaction.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  Agent as HttpAgent,
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import {
  brotliDecompressSync,
  gunzipSync,
  inflateSync,
  zstdDecompressSync,
} from "node:zlib";
import { streamRequestBody } from "./http-body.ts";

export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_OPEN_CALLS_PER_WORKSPACE = 16;
export const GOOGLE_CONNECT_TIMEOUT_MS = 10_000;
export const GOOGLE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
export const UPLOAD_STALL_TIMEOUT_MS = 60_000;
export const MAX_BUFFERED_BODY_BYTES_PER_WORKSPACE = 32 * 1024 * 1024;
export const MAX_BUFFERED_BODY_BYTES_TOTAL = 256 * 1024 * 1024;
export const MAX_WAITING_ADMISSIONS_PER_IP = 4;
export const MAX_POD_TOKEN_BYTES = 8 * 1024;
export const OPEN_CALL_RECHECK_GRACE_MS = 2 * 60 * 1000;
export const OPEN_CALL_RECHECK_INTERVAL_MS = 2 * 60 * 1000;

const ADMISSION_CACHE_TTL_MS = 2 * 60 * 1000;
const ADMISSION_TOKEN_LEAD_MS = 60 * 1000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 25 * 60 * 1000;
const LIFECYCLE_TIMEOUT_MS = 10_000;
const MAX_LIFECYCLE_RESPONSE_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_FORWARDED_HEADER_BYTES = 8 * 1024;

const CLOUDCODE_HOST = "daily-cloudcode-pa.googleapis.com";
const USERINFO_HOST = "www.googleapis.com";

const POD_JWT_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const SAFE_HEADER_VALUE_PATTERN = /^[\t\x20-\x7e]*$/;

type AllowedCall = {
  readonly host: string;
  readonly path: string;
  readonly allowSse: boolean;
};

const ALLOWED_CALLS: ReadonlyMap<string, AllowedCall> = new Map<
  string,
  AllowedCall
>([
  ...(
    [
      "loadCodeAssist",
      "fetchAdminControls",
      "fetchUserInfo",
      "retrieveUserQuotaSummary",
      "fetchAvailableModels",
      "listExperiments",
      "streamGenerateContent",
      "generateContent",
    ] as const
  ).map((rpc): [string, AllowedCall] => {
    const path = `/v1internal:${rpc}`;
    return [
      `POST ${CLOUDCODE_HOST}${path}`,
      {
        host: CLOUDCODE_HOST,
        path,
        allowSse: rpc === "streamGenerateContent",
      },
    ];
  }),
  [
    `GET ${USERINFO_HOST}/oauth2/v2/userinfo`,
    { host: USERINFO_HOST, path: "/oauth2/v2/userinfo", allowSse: false },
  ],
]);

// Caller headers forwarded to Google (content-length is validated separately).
const FORWARDED_CALLER_HEADERS = [
  "content-type",
  "content-encoding",
  "accept",
  "accept-encoding",
  "user-agent",
  "x-goog-api-client",
  "x-goog-request-params",
  // agy names its kind of account here. Without it Google answers that the
  // client is not eligible, and every agy agent fails to sign in.
  "x-aicode-account-track",
] as const;

// Response headers dropped from Google's answer (plus Connection-nominated ones).
const DROPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "set-cookie",
  "set-cookie2",
]);

export type GoogleUpstreamOverride = {
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  ca?: string | Buffer;
  servername?: string;
  rejectUnauthorized?: boolean;
};

export type AgyGatewayOptions = {
  lifecycleUrl: string;
  identityTokenFile: string;
  /** Receives one JSON line per call; defaults to stdout. */
  log?: (line: string) => void;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Test-only upstream target; never wired to CLI flags or env vars. */
  googleUpstream?: GoogleUpstreamOverride;
  lifecycleTimeoutMs?: number;
  maxRequestBodyBytes?: number;
  maxOpenCallsPerWorkspace?: number;
  maxBufferedBodyBytesPerWorkspace?: number;
  maxBufferedBodyBytesTotal?: number;
  maxWaitingAdmissionsPerIp?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  uploadStallTimeoutMs?: number;
  recheckGraceMs?: number;
  openCallRecheckIntervalMs?: number;
  drainTimeoutMs?: number;
};

export type AgyGateway = {
  server: Server;
  controlServer: Server;
  probeServer: Server;
  /** Stops taking new calls, lets open ones finish up to drainTimeoutMs, then closes. */
  shutdown: () => Promise<void>;
  /** Ends all open calls and closes all servers immediately. */
  forceClose: () => Promise<void>;
};

type ParsedTarget = {
  rawPath: string;
  hasQuery: boolean;
  rawQuery: string;
  host: string;
  path: string;
  hasGooglePrefix: boolean;
};

function parseRawTarget(rawUrl: string): ParsedTarget {
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const hasQuery = queryIndex !== -1;
  const rawQuery = hasQuery ? rawUrl.slice(queryIndex + 1) : "";
  if (!rawPath.startsWith("/google/")) {
    return {
      rawPath,
      hasQuery,
      rawQuery,
      host: "",
      path: rawPath,
      hasGooglePrefix: false,
    };
  }
  const rest = rawPath.slice("/google/".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) {
    return {
      rawPath,
      hasQuery,
      rawQuery,
      host: slash === 0 ? "" : rest,
      path: slash === 0 ? rest : "",
      hasGooglePrefix: true,
    };
  }
  return {
    rawPath,
    hasQuery,
    rawQuery,
    host: rest.slice(0, slash),
    path: rest.slice(slash),
    hasGooglePrefix: true,
  };
}

type MatchResult =
  | {
      allowed: true;
      host: string;
      path: string;
      upstreamPath: string;
    }
  | {
      allowed: false;
      host: string;
      path: string;
    };

function matchAllowedCall(method: string, rawUrl: string): MatchResult {
  const target = parseRawTarget(rawUrl);
  if (!target.hasGooglePrefix || !target.host || !target.path) {
    return { allowed: false, host: target.host, path: target.path };
  }
  const entry = ALLOWED_CALLS.get(`${method} ${target.host}${target.path}`);
  if (!entry) {
    return { allowed: false, host: target.host, path: target.path };
  }
  if (!target.hasQuery) {
    return {
      allowed: true,
      host: entry.host,
      path: entry.path,
      upstreamPath: entry.path,
    };
  }
  if (target.rawQuery === "alt=json") {
    return {
      allowed: true,
      host: entry.host,
      path: entry.path,
      upstreamPath: `${entry.path}?alt=json`,
    };
  }
  if (target.rawQuery === "alt=sse" && entry.allowSse) {
    return {
      allowed: true,
      host: entry.host,
      path: entry.path,
      upstreamPath: `${entry.path}?alt=sse`,
    };
  }
  return { allowed: false, host: target.host, path: target.path };
}

type FramingValidation =
  | { ok: true; declaredLength: number | null; isChunked: boolean }
  | { ok: false; status: 400 | 413; code: string; message: string };

function validateIncomingFraming(
  request: IncomingMessage,
  method: string,
  maxRequestBodyBytes: number,
): FramingValidation {
  if (request.httpVersionMajor !== 1) {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "unsupported HTTP version",
    };
  }
  if (request.headers.upgrade !== undefined) {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "Upgrade header is not allowed",
    };
  }
  if (request.headers.expect !== undefined) {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "Expect header is not allowed",
    };
  }

  let contentLengthCount = 0;
  let contentLengthRaw: string | undefined;
  let transferEncodingCount = 0;
  let transferEncodingRaw: string | undefined;
  const raw = request.rawHeaders;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i]!.toLowerCase();
    const value = raw[i + 1]!;
    if (name === "content-length") {
      contentLengthCount += 1;
      contentLengthRaw = value;
    } else if (name === "transfer-encoding") {
      transferEncodingCount += 1;
      transferEncodingRaw = value;
    }
  }

  if (contentLengthCount > 1 || transferEncodingCount > 1) {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "duplicate framing header",
    };
  }
  if (contentLengthCount > 0 && transferEncodingCount > 0) {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "request must not include both Content-Length and Transfer-Encoding",
    };
  }

  let declaredLength: number | null = null;
  let isChunked = false;

  if (transferEncodingCount > 0) {
    if (method === "GET") {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "GET request must not carry a body",
      };
    }
    if (request.httpVersion === "1.0") {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "Transfer-Encoding is not allowed on HTTP/1.0",
      };
    }
    if (transferEncodingRaw!.trim().toLowerCase() !== "chunked") {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "unsupported Transfer-Encoding",
      };
    }
    isChunked = true;
  } else if (contentLengthCount > 0) {
    const trimmed = contentLengthRaw!.trim();
    if (!/^\d+$/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "invalid Content-Length header",
      };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "invalid Content-Length header",
      };
    }
    if (method === "GET" && parsed !== 0) {
      return {
        ok: false,
        status: 400,
        code: "AGY_INVALID_REQUEST",
        message: "GET request must not carry a body",
      };
    }
    if (parsed > maxRequestBodyBytes) {
      return {
        ok: false,
        status: 413,
        code: "AGY_BODY_TOO_LARGE",
        message: "request body exceeds limit",
      };
    }
    declaredLength = parsed;
  } else if (method === "POST" && request.httpVersion === "1.0") {
    return {
      ok: false,
      status: 400,
      code: "AGY_INVALID_REQUEST",
      message: "HTTP/1.0 POST requires Content-Length",
    };
  }

  for (const name of FORWARDED_CALLER_HEADERS) {
    const value = request.headers[name];
    if (value === undefined) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (
        item.length > MAX_FORWARDED_HEADER_BYTES ||
        !SAFE_HEADER_VALUE_PATTERN.test(item)
      ) {
        return {
          ok: false,
          status: 400,
          code: "AGY_INVALID_REQUEST",
          message: "invalid header value",
        };
      }
    }
  }

  return { ok: true, declaredLength, isChunked };
}

function isShapedLikeServiceAccountJwt(token: string): boolean {
  return (
    token.length > 0 &&
    token.length <= MAX_POD_TOKEN_BYTES &&
    POD_JWT_PATTERN.test(token)
  );
}

function normalizeSourceIp(remoteAddress: string | undefined): string {
  if (!remoteAddress) return "unknown";
  return remoteAddress.startsWith("::ffff:")
    ? remoteAddress.slice("::ffff:".length)
    : remoteAddress;
}

function redactTokenInString(text: string, token: string): string {
  if (!token) return text;
  let result = text.replaceAll(token, "[redacted]");
  const encoded = encodeURIComponent(token);
  if (encoded !== token) result = result.replaceAll(encoded, "[redacted]");
  const jsonEscaped = token.replaceAll("/", "\\/");
  if (jsonEscaped !== token)
    result = result.replaceAll(jsonEscaped, "[redacted]");
  return result;
}

function filterGoogleResponseHeaders(
  rawHeaders: IncomingHttpHeaders,
  accessToken: string,
): OutgoingHttpHeaders {
  const extraDrop = new Set<string>();
  const connection = rawHeaders.connection;
  const connectionValues = Array.isArray(connection)
    ? connection
    : connection
      ? [connection]
      : [];
  for (const headerValue of connectionValues) {
    for (const part of headerValue.split(",")) {
      const name = part.trim().toLowerCase();
      if (name) extraDrop.add(name);
    }
  }
  const filtered: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(lower) || extraDrop.has(lower)) continue;
    filtered[lower] = Array.isArray(value)
      ? value.map((v) => redactTokenInString(v, accessToken))
      : redactTokenInString(value, accessToken);
  }
  return filtered;
}

function decompressErrorBody(
  body: Buffer,
  contentEncoding: string | undefined,
): { ok: true; data: Buffer; decompressed: boolean } | { ok: false } {
  if (!contentEncoding) return { ok: true, data: body, decompressed: false };
  const encoding = contentEncoding.trim().toLowerCase();
  if (!encoding || encoding === "identity") {
    return { ok: true, data: body, decompressed: false };
  }
  const opts = { maxOutputLength: MAX_ERROR_BODY_BYTES };
  try {
    if (encoding === "gzip" || encoding === "x-gzip") {
      return { ok: true, data: gunzipSync(body, opts), decompressed: true };
    }
    if (encoding === "deflate") {
      return { ok: true, data: inflateSync(body, opts), decompressed: true };
    }
    if (encoding === "br") {
      return {
        ok: true,
        data: brotliDecompressSync(body, opts),
        decompressed: true,
      };
    }
    if (encoding === "zstd") {
      return {
        ok: true,
        data: zstdDecompressSync(body, opts),
        decompressed: true,
      };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function extractBearerToken(
  authorization: string | undefined,
): string | undefined {
  if (typeof authorization !== "string" || !authorization.startsWith("Bearer "))
    return undefined;
  const token = authorization.slice("Bearer ".length).trim();
  return token.length > 0 ? token : undefined;
}

function writeJsonError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: OutgoingHttpHeaders = {},
): number {
  const payload = Buffer.from(
    JSON.stringify({ error: { code, message } }),
    "utf8",
  );
  if (!response.headersSent && !response.destroyed) {
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(payload.length),
      ...extraHeaders,
    });
    response.end(payload);
  }
  return payload.length;
}

function writeJsonErrorAndClose(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): number {
  request.pause();
  const payload = Buffer.from(
    JSON.stringify({ error: { code, message } }),
    "utf8",
  );
  if (!response.headersSent && !response.destroyed) {
    response.writeHead(status, {
      "content-type": "application/json",
      "content-length": String(payload.length),
      connection: "close",
    });
    response.end(payload, () => {
      if (!request.socket.destroyed) request.socket.end();
    });
  }
  return payload.length;
}

function describeRefusedTarget(host: string, path: string): string {
  const raw = host ? `${host}${path}` : path || "/";
  return raw.length > 512 ? `${raw.slice(0, 512)}…` : raw;
}

type AdmitOutcome =
  | {
      kind: "admitted";
      workspace: string;
      accessToken: string;
      expires: number;
      seq: number;
    }
  | { kind: "denied"; message: string }
  | { kind: "too_many_admissions" }
  | { kind: "unavailable" };

type CachedAdmission = {
  workspace: string;
  accessToken: string;
  expires: number;
  validUntil: number;
  gen: number;
  seq: number;
};

type OpenCall = {
  workspace: string;
  tokenKey: string;
  podToken: string;
  recheckFailedSince: number | null;
  recheckGraceTimer: NodeJS.Timeout | null;
  periodicRecheckTimer: NodeJS.Timeout | null;
  terminate: (deniedMessage?: string) => void;
};

type ScrubbedErrorResponse = {
  status: number;
  headers: OutgoingHttpHeaders;
  body: Buffer;
};

export function createAgyGateway(options: AgyGatewayOptions): AgyGateway {
  const lifecycleBase = new URL(options.lifecycleUrl);
  const lifecycleBasePath = lifecycleBase.pathname.replace(/\/+$/, "");
  const admitPath = `${lifecycleBasePath}/v1/agy-gateway/admit`;
  const identityTokenFile = options.identityTokenFile;
  const log =
    options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => Date.now());
  const googleUpstream = options.googleUpstream;
  const lifecycleTimeoutMs = options.lifecycleTimeoutMs ?? LIFECYCLE_TIMEOUT_MS;
  const maxRequestBodyBytes =
    options.maxRequestBodyBytes ?? MAX_REQUEST_BODY_BYTES;
  const maxOpenCallsPerWorkspace =
    options.maxOpenCallsPerWorkspace ?? MAX_OPEN_CALLS_PER_WORKSPACE;
  const maxBufferedBodyBytesPerWorkspace =
    options.maxBufferedBodyBytesPerWorkspace ??
    MAX_BUFFERED_BODY_BYTES_PER_WORKSPACE;
  const maxBufferedBodyBytesTotal =
    options.maxBufferedBodyBytesTotal ?? MAX_BUFFERED_BODY_BYTES_TOTAL;
  const maxWaitingAdmissionsPerIp =
    options.maxWaitingAdmissionsPerIp ?? MAX_WAITING_ADMISSIONS_PER_IP;
  const connectTimeoutMs =
    options.connectTimeoutMs ?? GOOGLE_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? GOOGLE_IDLE_TIMEOUT_MS;
  const uploadStallTimeoutMs =
    options.uploadStallTimeoutMs ?? UPLOAD_STALL_TIMEOUT_MS;
  const recheckGraceMs = options.recheckGraceMs ?? OPEN_CALL_RECHECK_GRACE_MS;
  const openCallRecheckIntervalMs =
    options.openCallRecheckIntervalMs ?? OPEN_CALL_RECHECK_INTERVAL_MS;
  const drainTimeoutMs = options.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS;

  // No shared low socket cap for lifecycle so one IP's 4 waiting admissions
  // cannot starve other IPs. Google calls never reuse connections (agent: false).
  const lifecycleHttpAgent = new HttpAgent({
    keepAlive: true,
    maxSockets: Infinity,
  });
  const lifecycleHttpsAgent = new HttpsAgent({
    keepAlive: true,
    maxSockets: Infinity,
  });

  let cacheGeneration = 0;
  let admitSeq = 0;
  const admissionCache = new Map<string, CachedAdmission>();
  const inFlightAdmissions = new Map<
    string,
    { gen: number; seq: number; promise: Promise<AdmitOutcome> }
  >();
  const waitingAdmissionsByIp = new Map<string, number>();

  const openCalls = new Set<OpenCall>();
  const openCountByWorkspace = new Map<string, number>();

  let bufferedBytesTotal = 0;
  const bufferedBytesByWorkspace = new Map<string, number>();

  let stopping = false;
  let shutdownPromise: Promise<void> | null = null;
  let drainTimer: NodeJS.Timeout | null = null;
  let onDrainComplete: (() => void) | null = null;

  function emitLog(entry: {
    workspace: string | null;
    method: string;
    host: string;
    path: string;
    status: number;
    startedAt: number;
    bytesIn: number;
    bytesOut: number;
  }) {
    log(
      JSON.stringify({
        workspace: entry.workspace,
        method: entry.method,
        host: entry.host,
        path: entry.path,
        status: entry.status,
        ms: Math.max(0, Math.round(now() - entry.startedAt)),
        bytesIn: entry.bytesIn,
        bytesOut: entry.bytesOut,
      }),
    );
  }

  function lookupCachedAdmission(tokenKey: string): AdmitOutcome | null {
    const cached = admissionCache.get(tokenKey);
    if (!cached) return null;
    if (cached.gen === cacheGeneration && now() < cached.validUntil) {
      return {
        kind: "admitted",
        workspace: cached.workspace,
        accessToken: cached.accessToken,
        expires: cached.expires,
        seq: cached.seq,
      };
    }
    admissionCache.delete(tokenKey);
    return null;
  }

  async function askLifecycleAdmit(
    podToken: string,
    seq: number,
    refusedSha256?: string,
  ): Promise<AdmitOutcome> {
    let gatewayToken: string;
    try {
      gatewayToken = (await readFile(identityTokenFile, "utf8")).trim();
    } catch {
      return { kind: "unavailable" };
    }
    if (!gatewayToken) return { kind: "unavailable" };

    const body = Buffer.from(
      JSON.stringify(
        refusedSha256 !== undefined
          ? { token: podToken, refusedSha256 }
          : { token: podToken },
      ),
      "utf8",
    );
    const isHttps = lifecycleBase.protocol === "https:";
    const makeRequest = isHttps ? httpsRequest : httpRequest;

    return new Promise<AdmitOutcome>((resolve) => {
      let settled = false;
      const done = (outcome: AdmitOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };

      const req = makeRequest(
        {
          protocol: lifecycleBase.protocol,
          hostname: lifecycleBase.hostname,
          port: lifecycleBase.port || (isHttps ? 443 : 80),
          method: "POST",
          path: admitPath,
          agent: isHttps ? lifecycleHttpsAgent : lifecycleHttpAgent,
          ...(isHttps ? { rejectUnauthorized: true } : {}),
          headers: {
            authorization: `Bearer ${gatewayToken}`,
            "content-type": "application/json",
            "content-length": String(body.length),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_LIFECYCLE_RESPONSE_BYTES) {
              res.destroy();
              done({ kind: "unavailable" });
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", () => done({ kind: "unavailable" }));
          res.on("end", () => {
            const status = res.statusCode ?? 503;
            const rawText = Buffer.concat(chunks).toString("utf8");
            let parsed: Record<string, unknown> | undefined;
            try {
              const value = rawText ? JSON.parse(rawText) : {};
              if (value && typeof value === "object" && !Array.isArray(value)) {
                parsed = value as Record<string, unknown>;
              }
            } catch {
              parsed = undefined;
            }
            if (status === 200 && parsed) {
              const { workspace, accessToken, expires } = parsed;
              if (
                typeof workspace === "string" &&
                workspace.length > 0 &&
                typeof accessToken === "string" &&
                accessToken.length > 0 &&
                typeof expires === "number" &&
                Number.isFinite(expires)
              ) {
                done({
                  kind: "admitted",
                  workspace,
                  accessToken,
                  expires,
                  seq,
                });
                return;
              }
              done({ kind: "unavailable" });
              return;
            }
            if (status === 403) {
              const nestedError = parsed?.error as
                | Record<string, unknown>
                | undefined;
              // 403 AGY_GATEWAY_FORBIDDEN (and 401 below) are about the
              // gateway's own identity, not the workspace: treat them as
              // unavailable so new calls get 503 and open calls keep grace.
              if (nestedError?.code === "AGY_GATEWAY_FORBIDDEN") {
                done({ kind: "unavailable" });
                return;
              }
              const message =
                typeof nestedError?.message === "string" &&
                nestedError.message.length > 0
                  ? nestedError.message
                  : typeof parsed?.message === "string" &&
                      parsed.message.length > 0
                    ? parsed.message
                    : "not admitted";
              done({ kind: "denied", message });
              return;
            }
            done({ kind: "unavailable" });
          });
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        done({ kind: "unavailable" });
      }, lifecycleTimeoutMs);
      timer.unref();

      req.on("error", () => done({ kind: "unavailable" }));
      req.end(body);
    });
  }

  async function admit(
    podToken: string,
    tokenKey: string,
    opts: {
      refusedSha256?: string;
      sourceIp?: string;
      bypassCache?: boolean;
    } = {},
  ): Promise<AdmitOutcome> {
    const flightKey = opts.refusedSha256
      ? `${tokenKey}:${opts.refusedSha256}`
      : tokenKey;

    // A yes counts only if no recheck came after its question was sent. Ask
    // again up to 3 times (4 attempts total), then answer 503.
    for (let round = 0; round < 4; round++) {
      const currentGen = cacheGeneration;
      if (!opts.refusedSha256 && !opts.bypassCache) {
        const cached = lookupCachedAdmission(tokenKey);
        if (cached) return cached;
      }

      const existing = inFlightAdmissions.get(flightKey);
      if (existing && existing.gen === currentGen) {
        const outcome = await existing.promise;
        if (outcome.kind === "admitted" && cacheGeneration !== currentGen) {
          continue;
        }
        return outcome;
      }

      // Limit distinct lifecycle questions in flight per source IP, not callers
      // sharing the same question.
      const limitedIp = opts.sourceIp;
      if (limitedIp !== undefined) {
        const waitingForIp = waitingAdmissionsByIp.get(limitedIp) ?? 0;
        if (waitingForIp >= maxWaitingAdmissionsPerIp) {
          return { kind: "too_many_admissions" };
        }
        waitingAdmissionsByIp.set(limitedIp, waitingForIp + 1);
      }

      const seq = ++admitSeq;
      const promise = askLifecycleAdmit(
        podToken,
        seq,
        opts.refusedSha256,
      ).finally(() => {
        if (limitedIp !== undefined) {
          const nextWaiting = (waitingAdmissionsByIp.get(limitedIp) ?? 1) - 1;
          if (nextWaiting <= 0) waitingAdmissionsByIp.delete(limitedIp);
          else waitingAdmissionsByIp.set(limitedIp, nextWaiting);
        }
      });
      const entry = { gen: currentGen, seq, promise };
      inFlightAdmissions.set(flightKey, entry);

      const outcome = await promise;
      if (inFlightAdmissions.get(flightKey) === entry) {
        inFlightAdmissions.delete(flightKey);
      }

      if (outcome.kind === "admitted") {
        if (cacheGeneration !== currentGen) {
          continue;
        }
        const checkedAt = now();
        const validUntil = Math.min(
          checkedAt + ADMISSION_CACHE_TTL_MS,
          outcome.expires - ADMISSION_TOKEN_LEAD_MS,
        );
        if (validUntil > checkedAt) {
          if (admissionCache.size >= 1000) {
            for (const [key, item] of admissionCache) {
              if (item.gen !== cacheGeneration || checkedAt >= item.validUntil) {
                admissionCache.delete(key);
              }
            }
          }
          admissionCache.set(tokenKey, {
            workspace: outcome.workspace,
            accessToken: outcome.accessToken,
            expires: outcome.expires,
            validUntil,
            gen: currentGen,
            seq: outcome.seq,
          });
        }
      } else if (outcome.kind === "denied") {
        admissionCache.delete(tokenKey);
      }
      return outcome;
    }
    return { kind: "unavailable" };
  }

  function forgetAdmissionForRetry(tokenKey: string, usedSeq: number) {
    const cached = admissionCache.get(tokenKey);
    if (cached && cached.seq <= usedSeq) {
      admissionCache.delete(tokenKey);
    }
    const existing = inFlightAdmissions.get(tokenKey);
    if (existing && existing.seq <= usedSeq) {
      inFlightAdmissions.delete(tokenKey);
    }
  }

  function clearCallRecheckGrace(call: OpenCall) {
    call.recheckFailedSince = null;
    if (call.recheckGraceTimer) {
      clearTimeout(call.recheckGraceTimer);
      call.recheckGraceTimer = null;
    }
  }

  function clearCallPeriodicRecheck(call: OpenCall) {
    if (call.periodicRecheckTimer) {
      clearTimeout(call.periodicRecheckTimer);
      call.periodicRecheckTimer = null;
    }
  }

  function noteCallRecheckFailure(call: OpenCall, failedAt: number) {
    if (call.recheckFailedSince === null) {
      call.recheckFailedSince = failedAt;
      call.recheckGraceTimer = setTimeout(() => {
        if (call.recheckFailedSince !== null) {
          call.terminate();
        }
      }, recheckGraceMs);
      call.recheckGraceTimer.unref();
    } else if (failedAt - call.recheckFailedSince >= recheckGraceMs) {
      call.terminate();
    }
  }

  function schedulePeriodicRecheck(call: OpenCall) {
    clearCallPeriodicRecheck(call);
    if (!openCalls.has(call)) return;
    call.periodicRecheckTimer = setTimeout(() => {
      call.periodicRecheckTimer = null;
      if (!openCalls.has(call)) return;
      void admit(call.podToken, call.tokenKey, { bypassCache: true }).then(
        (outcome) => {
          if (!openCalls.has(call)) return;
          if (outcome.kind === "denied") {
            for (const open of [...openCalls]) {
              if (open.tokenKey === call.tokenKey) {
                open.terminate(outcome.message);
              }
            }
            return;
          }
          if (outcome.kind === "admitted") {
            clearCallRecheckGrace(call);
          } else {
            noteCallRecheckFailure(call, now());
          }
          if (openCalls.has(call)) {
            schedulePeriodicRecheck(call);
          }
        },
      );
    }, openCallRecheckIntervalMs);
    call.periodicRecheckTimer.unref();
  }

  // Coalesced /v1/recheck: at most one pass runs and at most one more waits.
  let recheckRunning = false;
  let recheckPending: {
    promise: Promise<boolean>;
    resolve: (ok: boolean) => void;
  } | null = null;

  async function runRecheckPass(): Promise<boolean> {
    cacheGeneration += 1;
    admissionCache.clear();
    inFlightAdmissions.clear();

    const byToken = new Map<string, string>();
    for (const call of openCalls) {
      if (!byToken.has(call.tokenKey)) {
        byToken.set(call.tokenKey, call.podToken);
      }
    }
    if (byToken.size === 0) return true;

    let allChecked = true;
    await Promise.all(
      [...byToken.entries()].map(async ([tokenKey, podToken]) => {
        const outcome = await admit(podToken, tokenKey);
        if (outcome.kind === "denied") {
          for (const call of [...openCalls]) {
            if (call.tokenKey === tokenKey) {
              call.terminate(outcome.message);
            }
          }
        } else if (outcome.kind === "admitted") {
          for (const call of openCalls) {
            if (call.tokenKey === tokenKey) {
              clearCallRecheckGrace(call);
            }
          }
        } else {
          allChecked = false;
          const failedAt = now();
          for (const call of [...openCalls]) {
            if (call.tokenKey !== tokenKey) continue;
            noteCallRecheckFailure(call, failedAt);
          }
        }
      }),
    );
    return allChecked;
  }

  function triggerRecheck(): Promise<boolean> {
    if (recheckRunning) {
      if (!recheckPending) {
        let resolve!: (ok: boolean) => void;
        const promise = new Promise<boolean>((res) => {
          resolve = res;
        });
        recheckPending = { promise, resolve };
      }
      return recheckPending.promise;
    }
    recheckRunning = true;
    const run = async (): Promise<boolean> => {
      let ok = false;
      try {
        ok = await runRecheckPass();
      } finally {
        if (recheckPending) {
          const next = recheckPending;
          recheckPending = null;
          void run().then(
            (nextOk) => next.resolve(nextOk),
            () => next.resolve(false),
          );
        } else {
          recheckRunning = false;
        }
      }
      return ok;
    };
    return run();
  }

  function buildGoogleHeaders(
    incoming: IncomingHttpHeaders,
    method: string,
    googleHost: string,
    accessToken: string,
    framing: { declaredLength: number | null; retryBodyLength?: number },
  ): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {
      host: googleHost,
      authorization: `Bearer ${accessToken}`,
      connection: "close",
    };
    for (const name of FORWARDED_CALLER_HEADERS) {
      const value = incoming[name];
      if (value !== undefined) {
        (headers as Record<string, string | string[]>)[name] = value;
      }
    }
    if (method === "GET") {
      // Never frame or send a body on GET.
      return headers;
    }
    if (framing.retryBodyLength !== undefined) {
      headers["content-length"] = String(framing.retryBodyLength);
    } else if (framing.declaredLength !== null) {
      headers["content-length"] = String(framing.declaredLength);
    } else {
      headers["transfer-encoding"] = "chunked";
    }
    return headers;
  }

  function openGoogleRequest(
    method: string,
    googleHost: string,
    upstreamPath: string,
    headers: OutgoingHttpHeaders,
  ): { req: ClientRequest; isHttps: boolean } {
    // Dedicated single-use connection per call (agent: false, Connection: close):
    // never reused across calls and never bounded by a shared pool cap.
    if (googleUpstream) {
      const isHttps = googleUpstream.protocol === "https:";
      const makeRequest = isHttps ? httpsRequest : httpRequest;
      const req = makeRequest({
        protocol: googleUpstream.protocol,
        hostname: googleUpstream.hostname,
        port: googleUpstream.port,
        method,
        path: upstreamPath,
        headers,
        agent: false,
        ...(isHttps
          ? {
              rejectUnauthorized: googleUpstream.rejectUnauthorized ?? true,
              ...(googleUpstream.ca ? { ca: googleUpstream.ca } : {}),
              ...(googleUpstream.servername
                ? { servername: googleUpstream.servername }
                : {}),
            }
          : {}),
      });
      return { req, isHttps };
    }
    const req = httpsRequest({
      protocol: "https:",
      hostname: googleHost,
      port: 443,
      method,
      path: upstreamPath,
      headers,
      agent: false,
      rejectUnauthorized: true,
      servername: googleHost,
    });
    return { req, isHttps: true };
  }

  function readAndScrubErrorResponse(
    googleRes: IncomingMessage,
    status: number,
    accessToken: string,
    resetIdleTimer: () => void,
  ): Promise<ScrubbedErrorResponse | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: ScrubbedErrorResponse | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const outHeaders = filterGoogleResponseHeaders(
        googleRes.headers,
        accessToken,
      );
      const chunks: Buffer[] = [];
      let errorSize = 0;
      let overflowed = false;

      const buildFallback = (): ScrubbedErrorResponse => {
        const body = Buffer.from(
          JSON.stringify({
            error: {
              code: "AGY_UPSTREAM_ERROR",
              message: `Google returned HTTP ${status}`,
            },
          }),
          "utf8",
        );
        return {
          status,
          headers: {
            "content-type": "application/json",
            "content-length": String(body.length),
          },
          body,
        };
      };

      const finalize = () => {
        if (overflowed) {
          finish(buildFallback());
          return;
        }
        const rawErrorBody = Buffer.concat(chunks);
        const contentEncoding =
          typeof googleRes.headers["content-encoding"] === "string"
            ? googleRes.headers["content-encoding"]
            : undefined;
        const decoded = decompressErrorBody(rawErrorBody, contentEncoding);
        if (!decoded.ok) {
          finish(buildFallback());
          return;
        }
        const text = decoded.data.toString("utf8");
        const scrubbedText = redactTokenInString(text, accessToken);
        const finalBody =
          scrubbedText === text && !decoded.decompressed
            ? rawErrorBody
            : Buffer.from(scrubbedText, "utf8");
        if (decoded.decompressed) {
          delete outHeaders["content-encoding"];
        }
        outHeaders["content-length"] = String(finalBody.length);
        finish({ status, headers: outHeaders, body: finalBody });
      };

      googleRes.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        errorSize += chunk.length;
        if (errorSize > MAX_ERROR_BODY_BYTES) {
          overflowed = true;
          googleRes.destroy();
          return;
        }
        chunks.push(chunk);
      });
      googleRes.once("end", finalize);
      googleRes.once("error", () => {
        if (overflowed) finalize();
        else finish(null);
      });
      googleRes.once("close", () => {
        if (overflowed) finalize();
        else if (!googleRes.complete) finish(null);
      });
    });
  }

  async function handleGoogleCall(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    matched: Extract<MatchResult, { allowed: true }>,
    startedAt: number,
  ) {
    let workspace: string | null = null;
    let finalStatus = 500;
    let bytesIn = 0;
    let bytesOut = 0;
    let logged = false;

    const finishLog = () => {
      if (logged) return;
      logged = true;
      emitLog({
        workspace,
        method,
        host: matched.host,
        path: matched.path,
        status: finalStatus,
        startedAt,
        bytesIn,
        bytesOut,
      });
    };

    const framing = validateIncomingFraming(
      request,
      method,
      maxRequestBodyBytes,
    );
    if (!framing.ok) {
      finalStatus = framing.status;
      bytesOut = writeJsonErrorAndClose(
        request,
        response,
        framing.status,
        framing.code,
        framing.message,
      );
      finishLog();
      return;
    }

    if (stopping) {
      finalStatus = 503;
      bytesOut = writeJsonError(
        response,
        503,
        "AGY_GATEWAY_STOPPING",
        "agy gateway is stopping",
        { connection: "close" },
      );
      finishLog();
      return;
    }

    const podToken = extractBearerToken(request.headers.authorization);
    if (!podToken) {
      finalStatus = 403;
      bytesOut = writeJsonError(
        response,
        403,
        "AGY_NOT_ADMITTED",
        "missing bearer token",
      );
      finishLog();
      return;
    }
    if (!isShapedLikeServiceAccountJwt(podToken)) {
      finalStatus = 403;
      bytesOut = writeJsonError(
        response,
        403,
        "AGY_NOT_ADMITTED",
        "invalid bearer token",
      );
      finishLog();
      return;
    }

    let callerGone = false;
    const onCallerClose = () => {
      if (!response.writableFinished) {
        callerGone = true;
        abortCurrent();
      }
    };
    response.once("close", onCallerClose);

    let activeGoogleReq: ClientRequest | null = null;
    let activeGoogleRes: IncomingMessage | null = null;
    let bodyStop: AbortController | null = null;
    let terminated = false;
    let released = false;

    const abortCurrent = () => {
      terminated = true;
      bodyStop?.abort();
      activeGoogleReq?.destroy();
      activeGoogleRes?.destroy();
    };

    const tokenKey = createHash("sha256").update(podToken).digest("hex");
    const sourceIp = normalizeSourceIp(request.socket.remoteAddress);
    const initialAdmit = await admit(podToken, tokenKey, { sourceIp });

    if (callerGone) {
      finalStatus = 499;
      response.off("close", onCallerClose);
      finishLog();
      return;
    }
    if (initialAdmit.kind === "too_many_admissions") {
      finalStatus = 429;
      bytesOut = writeJsonError(
        response,
        429,
        "AGY_TOO_MANY_ADMISSIONS",
        "too many admissions waiting for caller address",
      );
      response.off("close", onCallerClose);
      finishLog();
      return;
    }
    if (initialAdmit.kind === "denied") {
      finalStatus = 403;
      bytesOut = writeJsonError(
        response,
        403,
        "AGY_NOT_ADMITTED",
        initialAdmit.message,
      );
      response.off("close", onCallerClose);
      finishLog();
      return;
    }
    if (initialAdmit.kind === "unavailable") {
      finalStatus = 503;
      bytesOut = writeJsonError(
        response,
        503,
        "AGY_LIFECYCLE_UNAVAILABLE",
        "the ADM lifecycle is unreachable",
      );
      response.off("close", onCallerClose);
      finishLog();
      return;
    }

    workspace = initialAdmit.workspace;
    const currentOpen = openCountByWorkspace.get(workspace) ?? 0;
    if (currentOpen >= maxOpenCallsPerWorkspace) {
      finalStatus = 429;
      bytesOut = writeJsonError(
        response,
        429,
        "AGY_TOO_MANY_CALLS",
        "too many open calls for workspace",
      );
      response.off("close", onCallerClose);
      finishLog();
      return;
    }

    const wsId = workspace;
    openCountByWorkspace.set(wsId, currentOpen + 1);
    const openEntry: OpenCall = {
      workspace: wsId,
      tokenKey,
      podToken,
      recheckFailedSince: null,
      recheckGraceTimer: null,
      periodicRecheckTimer: null,
      terminate: (deniedMessage?: string) => {
        abortCurrent();
        if (!response.headersSent && !response.destroyed) {
          if (deniedMessage !== undefined) {
            finalStatus = 403;
            bytesOut = writeJsonError(
              response,
              403,
              "AGY_NOT_ADMITTED",
              deniedMessage,
              { connection: "close" },
            );
          } else {
            finalStatus = 503;
            bytesOut = writeJsonError(
              response,
              503,
              "AGY_GATEWAY_STOPPING",
              "agy gateway ended open call",
              { connection: "close" },
            );
          }
        } else if (!response.destroyed) {
          response.destroy();
        }
      },
    };
    openCalls.add(openEntry);
    schedulePeriodicRecheck(openEntry);

    // Bounded 401-retry buffer state for this call.
    let bufferedChunks: Buffer[] | null = method === "GET" ? null : [];
    let keepBuffer = method !== "GET";
    let canRetry401 = true;
    let callBufferedBytes = 0;

    const releaseBufferedBytes = () => {
      keepBuffer = false;
      bufferedChunks = null;
      if (callBufferedBytes > 0) {
        bufferedBytesTotal -= callBufferedBytes;
        const prev = bufferedBytesByWorkspace.get(wsId) ?? 0;
        const next = prev - callBufferedBytes;
        if (next <= 0) bufferedBytesByWorkspace.delete(wsId);
        else bufferedBytesByWorkspace.set(wsId, next);
        callBufferedBytes = 0;
      }
    };

    let uploadStallTimer: NodeJS.Timeout | null = null;
    const clearUploadStallTimer = () => {
      if (uploadStallTimer) {
        clearTimeout(uploadStallTimer);
        uploadStallTimer = null;
      }
    };

    const releaseCall = () => {
      if (released) return;
      released = true;
      clearUploadStallTimer();
      clearCallRecheckGrace(openEntry);
      clearCallPeriodicRecheck(openEntry);
      releaseBufferedBytes();
      bodyStop?.abort();
      activeGoogleReq?.destroy();
      activeGoogleRes?.destroy();
      response.off("close", onCallerClose);
      openCalls.delete(openEntry);
      const count = (openCountByWorkspace.get(wsId) ?? 1) - 1;
      if (count <= 0) openCountByWorkspace.delete(wsId);
      else openCountByWorkspace.set(wsId, count);
      finishLog();
      if (stopping && openCalls.size === 0 && onDrainComplete) {
        onDrainComplete();
      }
    };

    try {
      let streamToAttempt1 = method !== "GET";
      let pendingBodyResume: (() => void) | null = null;
      bodyStop = new AbortController();

      const detachAttempt1Stream = () => {
        streamToAttempt1 = false;
        const resume = pendingBodyResume;
        pendingBodyResume = null;
        resume?.();
      };

      const attempt1 = openGoogleRequest(
        method,
        matched.host,
        matched.upstreamPath,
        buildGoogleHeaders(
          request.headers,
          method,
          matched.host,
          initialAdmit.accessToken,
          { declaredLength: framing.declaredLength },
        ),
      );
      activeGoogleReq = attempt1.req;

      let bodyStreamPromise: Promise<{
        status: "end" | "too_large" | "aborted" | "stopped";
        bytes: number;
      }>;

      if (method === "GET") {
        // GET never writes a body upstream.
        attempt1.req.end();
        bodyStreamPromise = Promise.resolve({ status: "end", bytes: 0 });
      } else {
        const armUploadStallTimer = () => {
          clearUploadStallTimer();
          uploadStallTimer = setTimeout(() => {
            detachAttempt1Stream();
            releaseBufferedBytes();
            bodyStop?.abort();
            attempt1.req.destroy();
            activeGoogleRes?.destroy();
            if (!response.headersSent && !response.destroyed) {
              finalStatus = 408;
              bytesOut = writeJsonErrorAndClose(
                request,
                response,
                408,
                "AGY_UPLOAD_TIMEOUT",
                "request body upload stalled",
              );
            } else if (!response.destroyed) {
              response.destroy();
            }
          }, uploadStallTimeoutMs);
          uploadStallTimer.unref();
        };

        armUploadStallTimer();

        bodyStreamPromise = streamRequestBody(request, {
          limit:
            framing.declaredLength !== null
              ? Math.min(framing.declaredLength, maxRequestBodyBytes)
              : maxRequestBodyBytes,
          signal: bodyStop.signal,
          onChunk: (chunk, resume) => {
            armUploadStallTimer();
            bytesIn += chunk.length;
            if (keepBuffer && bufferedChunks) {
              const wsUsed = bufferedBytesByWorkspace.get(wsId) ?? 0;
              if (
                wsUsed + chunk.length > maxBufferedBodyBytesPerWorkspace ||
                bufferedBytesTotal + chunk.length > maxBufferedBodyBytesTotal
              ) {
                releaseBufferedBytes();
                canRetry401 = false;
              } else {
                bufferedChunks.push(chunk);
                callBufferedBytes += chunk.length;
                bufferedBytesTotal += chunk.length;
                bufferedBytesByWorkspace.set(wsId, wsUsed + chunk.length);
              }
            }
            if (!streamToAttempt1 || attempt1.req.destroyed) return true;
            const ok = attempt1.req.write(chunk);
            if (!ok) {
              // Pause stall timer while waiting on Google back-pressure.
              clearUploadStallTimer();
              pendingBodyResume = resume;
              attempt1.req.once("drain", () => {
                if (pendingBodyResume === resume) pendingBodyResume = null;
                if (!terminated && !callerGone) armUploadStallTimer();
                resume();
              });
              return false;
            }
            return true;
          },
        });

        void bodyStreamPromise.then((result) => {
          clearUploadStallTimer();
          if (result.status === "end") {
            if (
              framing.declaredLength !== null &&
              result.bytes !== framing.declaredLength
            ) {
              detachAttempt1Stream();
              releaseBufferedBytes();
              attempt1.req.destroy();
              if (!response.headersSent && !response.destroyed) {
                finalStatus = 400;
                bytesOut = writeJsonErrorAndClose(
                  request,
                  response,
                  400,
                  "AGY_INVALID_REQUEST",
                  "request body length mismatch",
                );
              } else if (!response.destroyed) {
                response.destroy();
              }
              return;
            }
            if (streamToAttempt1 && !attempt1.req.destroyed) {
              attempt1.req.end();
            }
          } else if (result.status === "too_large") {
            detachAttempt1Stream();
            releaseBufferedBytes();
            attempt1.req.destroy();
            if (!response.headersSent && !response.destroyed) {
              finalStatus = 413;
              bytesOut = writeJsonErrorAndClose(
                request,
                response,
                413,
                "AGY_BODY_TOO_LARGE",
                "request body exceeds limit",
              );
            } else if (!response.destroyed) {
              response.destroy();
            }
          } else if (result.status === "aborted") {
            detachAttempt1Stream();
            releaseBufferedBytes();
            attempt1.req.destroy();
          }
        });
      }

      type AttemptResult =
        | { kind: "done" }
        | { kind: "retry_401"; original401: ScrubbedErrorResponse | null };

      const runAttempt = (
        googleReq: ClientRequest,
        isHttps: boolean,
        accessToken: string,
        allow401Retry: boolean,
      ): Promise<AttemptResult> =>
        new Promise((resolve) => {
          let settled = false;
          let gotResponse = false;
          let connectTimer: NodeJS.Timeout | null = null;
          let idleTimer: NodeJS.Timeout | null = null;
          let cleanupSocketListener: (() => void) | null = null;
          let failureKind: "connect_timeout" | "idle_timeout" | "error" | null =
            null;

          const clearTimers = () => {
            if (connectTimer) {
              clearTimeout(connectTimer);
              connectTimer = null;
            }
            if (idleTimer) {
              clearTimeout(idleTimer);
              idleTimer = null;
            }
            cleanupSocketListener?.();
            cleanupSocketListener = null;
          };

          const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              failureKind = "idle_timeout";
              googleReq.destroy();
              activeGoogleRes?.destroy();
              if (!response.headersSent && !response.destroyed) {
                finalStatus = 504;
                bytesOut = writeJsonError(
                  response,
                  504,
                  "AGY_UPSTREAM_TIMEOUT",
                  "timed out waiting for Google",
                );
              } else if (!response.destroyed) {
                response.destroy();
              }
              finish({ kind: "done" });
            }, idleTimeoutMs);
            idleTimer.unref();
          };

          const finish = (outcome: AttemptResult) => {
            if (settled) return;
            settled = true;
            clearTimers();
            resolve(outcome);
          };

          connectTimer = setTimeout(() => {
            failureKind = "connect_timeout";
            googleReq.destroy();
            if (!response.headersSent && !response.destroyed) {
              finalStatus = 504;
              bytesOut = writeJsonError(
                response,
                504,
                "AGY_UPSTREAM_TIMEOUT",
                "timed out connecting to Google",
              );
            }
            finish({ kind: "done" });
          }, connectTimeoutMs);
          connectTimer.unref();

          googleReq.once("socket", (socket) => {
            const onConnected = () => {
              cleanupSocketListener = null;
              if (connectTimer) {
                clearTimeout(connectTimer);
                connectTimer = null;
              }
              if (!settled) resetIdleTimer();
            };
            if (!socket.connecting) {
              onConnected();
            } else {
              const event = isHttps ? "secureConnect" : "connect";
              socket.once(event, onConnected);
              cleanupSocketListener = () => socket.off(event, onConnected);
            }
          });

          googleReq.once("close", () => {
            if (!gotResponse && !settled) finish({ kind: "done" });
          });

          googleReq.once("error", () => {
            if (settled) return;
            bodyStop?.abort();
            if (terminated || callerGone) {
              finish({ kind: "done" });
              return;
            }
            if (!response.headersSent && !response.destroyed) {
              if (
                failureKind === "connect_timeout" ||
                failureKind === "idle_timeout"
              ) {
                finalStatus = 504;
                bytesOut = writeJsonError(
                  response,
                  504,
                  "AGY_UPSTREAM_TIMEOUT",
                  "timed out waiting for Google",
                );
              } else {
                finalStatus = 502;
                bytesOut = writeJsonError(
                  response,
                  502,
                  "AGY_UPSTREAM_ERROR",
                  "failed to reach Google",
                );
              }
            } else if (!response.destroyed) {
              response.destroy();
            }
            finish({ kind: "done" });
          });

          googleReq.once("response", (googleRes) => {
            gotResponse = true;
            activeGoogleRes = googleRes;
            if (connectTimer) {
              clearTimeout(connectTimer);
              connectTimer = null;
            }
            resetIdleTimer();

            const status = googleRes.statusCode ?? 502;
            if (
              allow401Retry &&
              canRetry401 &&
              status === 401 &&
              !response.headersSent &&
              !terminated &&
              !callerGone
            ) {
              detachAttempt1Stream();
              void readAndScrubErrorResponse(
                googleRes,
                401,
                accessToken,
                resetIdleTimer,
              ).then((original401) => {
                // Close Google's connection immediately after the first 401.
                googleRes.destroy();
                googleReq.destroy();
                finish({ kind: "retry_401", original401 });
              });
              return;
            }

            // Free the buffered request body as soon as Google's final status arrives.
            releaseBufferedBytes();

            if (status >= 300 && status <= 399) {
              bodyStop?.abort();
              googleRes.destroy();
              googleReq.destroy();
              finalStatus = 502;
              bytesOut = writeJsonError(
                response,
                502,
                "AGY_UPSTREAM_REDIRECT",
                "Google returned an unexpected redirect",
              );
              finish({ kind: "done" });
              return;
            }

            if (status >= 400) {
              bodyStop?.abort();
              void readAndScrubErrorResponse(
                googleRes,
                status,
                accessToken,
                resetIdleTimer,
              ).then((scrubbed) => {
                // Close upstream connection when Google refuses early or finishes error.
                googleRes.destroy();
                googleReq.destroy();
                if (settled) return;
                if (terminated || callerGone) {
                  finish({ kind: "done" });
                  return;
                }
                if (!scrubbed) {
                  finalStatus = 502;
                  bytesOut = writeJsonError(
                    response,
                    502,
                    "AGY_UPSTREAM_ERROR",
                    "failed to read Google error response",
                  );
                  finish({ kind: "done" });
                  return;
                }
                finalStatus = scrubbed.status;
                bytesOut = scrubbed.body.length;
                if (!response.headersSent && !response.destroyed) {
                  response.writeHead(scrubbed.status, scrubbed.headers);
                  response.end(scrubbed.body);
                }
                finish({ kind: "done" });
              });
              return;
            }

            // 2xx: stream bytes through as they arrive with back-pressure.
            const outHeaders = filterGoogleResponseHeaders(
              googleRes.headers,
              accessToken,
            );
            finalStatus = status;
            if (!response.headersSent && !response.destroyed) {
              response.writeHead(status, outHeaders);
              response.flushHeaders();
            }

            googleRes.on("data", (chunk: Buffer) => {
              resetIdleTimer();
              if (response.destroyed) {
                googleRes.destroy();
                googleReq.destroy();
                return;
              }
              bytesOut += chunk.length;
              if (!response.write(chunk)) {
                googleRes.pause();
                response.once("drain", () => {
                  if (!googleRes.destroyed) googleRes.resume();
                });
              }
            });

            googleRes.once("end", () => {
              if (!googleReq.writableEnded) {
                bodyStop?.abort();
                googleReq.destroy();
              }
              if (response.destroyed) {
                finish({ kind: "done" });
                return;
              }
              response.once("finish", () => finish({ kind: "done" }));
              response.once("close", () => finish({ kind: "done" }));
              response.end();
            });

            googleRes.once("error", () => {
              googleReq.destroy();
              if (!response.destroyed) response.destroy();
              finish({ kind: "done" });
            });

            googleRes.once("close", () => {
              if (!googleRes.complete && !settled) {
                googleReq.destroy();
                if (!response.destroyed) response.destroy();
                finish({ kind: "done" });
              }
            });
          });
        });

      const sendOriginal401 = (original401: ScrubbedErrorResponse | null) => {
        if (response.headersSent || response.destroyed) return;
        if (original401) {
          finalStatus = original401.status;
          bytesOut = original401.body.length;
          response.writeHead(original401.status, original401.headers);
          response.end(original401.body);
        } else {
          finalStatus = 401;
          bytesOut = writeJsonError(
            response,
            401,
            "AGY_UPSTREAM_UNAUTHORIZED",
            "Google returned HTTP 401",
          );
        }
      };

      const firstOutcome = await runAttempt(
        attempt1.req,
        attempt1.isHttps,
        initialAdmit.accessToken,
        true,
      );

      if (firstOutcome.kind === "retry_401" && !terminated && !callerGone) {
        const bodyResult = await bodyStreamPromise;
        if (terminated || callerGone) return;
        if (!canRetry401) {
          // Body overflowed the retry buffer budget while finishing: pass 401 on.
          sendOriginal401(firstOutcome.original401);
          return;
        }
        if (bodyResult.status !== "end") {
          releaseBufferedBytes();
          return;
        }
        const retryBody =
          method === "GET" ? Buffer.alloc(0) : Buffer.concat(bufferedChunks ?? []);
        releaseBufferedBytes();

        const refusedSha256 = createHash("sha256")
          .update(initialAdmit.accessToken)
          .digest("hex");
        forgetAdmissionForRetry(tokenKey, initialAdmit.seq);
        const reAdmit = await admit(podToken, tokenKey, { refusedSha256 });
        if (terminated || callerGone) return;
        if (reAdmit.kind === "denied") {
          finalStatus = 403;
          bytesOut = writeJsonError(
            response,
            403,
            "AGY_NOT_ADMITTED",
            reAdmit.message,
          );
          return;
        }
        if (reAdmit.kind !== "admitted") {
          finalStatus = 503;
          bytesOut = writeJsonError(
            response,
            503,
            "AGY_LIFECYCLE_UNAVAILABLE",
            "the ADM lifecycle is unreachable",
          );
          return;
        }
        if (reAdmit.accessToken === initialAdmit.accessToken) {
          // Lifecycle returned the same refused token: do not repeat the call.
          sendOriginal401(firstOutcome.original401);
          return;
        }

        const attempt2 = openGoogleRequest(
          method,
          matched.host,
          matched.upstreamPath,
          buildGoogleHeaders(
            request.headers,
            method,
            matched.host,
            reAdmit.accessToken,
            { declaredLength: null, retryBodyLength: retryBody.length },
          ),
        );
        activeGoogleReq = attempt2.req;
        activeGoogleRes = null;
        const secondDone = runAttempt(
          attempt2.req,
          attempt2.isHttps,
          reAdmit.accessToken,
          false,
        );
        if (method === "GET") attempt2.req.end();
        else attempt2.req.end(retryBody);
        await secondDone;
      }
    } finally {
      releaseCall();
    }
  }

  const server = createServer({ insecureHTTPParser: false }, (request, response) => {
    const startedAt = now();
    const method = request.method ?? "";
    const rawUrl = request.url ?? "";
    const queryIndex = rawUrl.indexOf("?");
    const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);

    // /v1/recheck is served only on --control-port; main port answers 404.
    if (rawPath === "/v1/recheck") {
      const bytesOut = writeJsonError(response, 404, "NOT_FOUND", "not found");
      emitLog({
        workspace: null,
        method,
        host: "",
        path: "/v1/recheck",
        status: 404,
        startedAt,
        bytesIn: 0,
        bytesOut,
      });
      return;
    }

    // 1. Allowlist checked before anything else.
    const matched = matchAllowedCall(method, rawUrl);
    if (!matched.allowed) {
      const target = describeRefusedTarget(matched.host, matched.path);
      const bytesOut = writeJsonError(
        response,
        403,
        "AGY_CALL_REFUSED",
        `agy gateway refused ${method} ${target}`,
      );
      emitLog({
        workspace: null,
        method,
        host: matched.host,
        path: matched.path,
        status: 403,
        startedAt,
        bytesIn: 0,
        bytesOut,
      });
      return;
    }

    void handleGoogleCall(request, response, method, matched, startedAt);
  });

  // Refuse Expect (100-continue or other expectations) without writing 100 Continue.
  const refuseExpect = (request: IncomingMessage, response: ServerResponse) => {
    const startedAt = now();
    const target = parseRawTarget(request.url ?? "");
    const bytesOut = writeJsonErrorAndClose(
      request,
      response,
      400,
      "AGY_INVALID_REQUEST",
      "Expect header is not allowed",
    );
    emitLog({
      workspace: null,
      method: request.method ?? "",
      host: target.host,
      path: target.path,
      status: 400,
      startedAt,
      bytesIn: 0,
      bytesOut,
    });
  };
  server.on("checkContinue", refuseExpect);
  server.on("checkExpectation", refuseExpect);

  // Node hands these sockets over with no error listener and stops timing them.
  const answerAndClose = (socket: Duplex, answer: string) => {
    socket.on("error", () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), 1_000);
    socket.once("close", () => clearTimeout(timer));
    socket.resume();
    socket.end(answer);
  };

  // Refuse Upgrade explicitly instead of switching protocols or silently dropping.
  server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    const startedAt = now();
    const target = parseRawTarget(request.url ?? "");
    const body = Buffer.from(
      JSON.stringify({
        error: {
          code: "AGY_INVALID_REQUEST",
          message: "Upgrade header is not allowed",
        },
      }),
      "utf8",
    );
    answerAndClose(
      socket,
      `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.toString("utf8")}`,
    );
    emitLog({
      workspace: null,
      method: request.method ?? "",
      host: target.host,
      path: target.path,
      status: 400,
      startedAt,
      bytesIn: 0,
      bytesOut: body.length,
    });
  });

  // Refuse CONNECT explicitly instead of silently closing or tunneling.
  server.on("connect", (request: IncomingMessage, socket: Duplex) => {
    const startedAt = now();
    const rawUrl = request.url ?? "";
    const queryIndex = rawUrl.indexOf("?");
    const host = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
    const body = Buffer.from(
      JSON.stringify({
        error: {
          code: "AGY_CALL_REFUSED",
          message: `agy gateway refused CONNECT ${describeRefusedTarget(host, "")}`,
        },
      }),
      "utf8",
    );
    answerAndClose(
      socket,
      `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.toString("utf8")}`,
    );
    emitLog({
      workspace: null,
      method: "CONNECT",
      host,
      path: "",
      status: 403,
      startedAt,
      bytesIn: 0,
      bytesOut: body.length,
    });
  });

  // Dedicated control port for lifecycle-only /v1/recheck.
  const controlServer = createServer(
    { insecureHTTPParser: false },
    (request, response) => {
      const startedAt = now();
      const method = request.method ?? "";
      const rawUrl = request.url ?? "";
      if (method === "POST" && rawUrl === "/v1/recheck") {
        void triggerRecheck().then((ok) => {
          if (ok) {
            const payload = Buffer.from("{}", "utf8");
            if (!response.headersSent && !response.destroyed) {
              response.writeHead(200, {
                "content-type": "application/json",
                "content-length": String(payload.length),
              });
              response.end(payload);
            }
            emitLog({
              workspace: null,
              method,
              host: "",
              path: "/v1/recheck",
              status: 200,
              startedAt,
              bytesIn: 0,
              bytesOut: payload.length,
            });
          } else {
            const bytesOut = writeJsonError(
              response,
              503,
              "AGY_LIFECYCLE_UNAVAILABLE",
              "the ADM lifecycle is unreachable",
            );
            emitLog({
              workspace: null,
              method,
              host: "",
              path: "/v1/recheck",
              status: 503,
              startedAt,
              bytesIn: 0,
              bytesOut,
            });
          }
        });
        return;
      }
      const bytesOut = writeJsonError(response, 404, "NOT_FOUND", "not found");
      emitLog({
        workspace: null,
        method,
        host: "",
        path: rawUrl.split("?")[0] ?? "",
        status: 404,
        startedAt,
        bytesIn: 0,
        bytesOut,
      });
    },
  );

  const probeServer = createServer(
    { insecureHTTPParser: false },
    (request, response) => {
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ status: "live" }));
        return;
      }
      if (request.method === "GET" && request.url === "/ready") {
        const status = stopping ? 503 : 200;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ status: stopping ? "not_ready" : "ready" }),
        );
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "not_found" }));
    },
  );

  const closeServer = (srv: Server, force: boolean) =>
    new Promise<void>((resolve) => {
      if (!srv.listening) {
        resolve();
        return;
      }
      if (force) srv.closeAllConnections();
      else srv.closeIdleConnections();
      srv.close(() => resolve());
    });

  const destroyAgents = () => {
    lifecycleHttpAgent.destroy();
    lifecycleHttpsAgent.destroy();
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    stopping = true;
    shutdownPromise = new Promise<void>((resolve) => {
      const finalize = (force: boolean) => {
        if (drainTimer) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        onDrainComplete = null;
        if (force) {
          for (const call of [...openCalls]) call.terminate();
        }
        void Promise.all([
          closeServer(server, force),
          closeServer(controlServer, true),
          closeServer(probeServer, true),
        ]).then(() => {
          destroyAgents();
          resolve();
        });
      };

      onDrainComplete = () => finalize(false);
      if (openCalls.size === 0) {
        finalize(false);
        return;
      }
      drainTimer = setTimeout(() => finalize(true), drainTimeoutMs);
      drainTimer.unref();
    });
    return shutdownPromise;
  };

  const forceClose = async (): Promise<void> => {
    stopping = true;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    for (const call of [...openCalls]) call.terminate();
    const pendingDrain = onDrainComplete;
    onDrainComplete = null;
    await Promise.all([
      closeServer(server, true),
      closeServer(controlServer, true),
      closeServer(probeServer, true),
    ]);
    destroyAgents();
    if (pendingDrain) pendingDrain();
    if (shutdownPromise) await shutdownPromise;
  };

  return { server, controlServer, probeServer, shutdown, forceClose };
}
