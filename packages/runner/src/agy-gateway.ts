// Gateway that adds the installation's Google login to an agy workspace's calls
// (ADM-393). Everything an untrusted agent sends to Google passes through here:
// strict raw-path allowlist first, lifecycle admission with short cache and
// recheck revocation, header allowlist, streaming with back-pressure, single
// 401 retry, and error-body token redaction.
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

const ADMISSION_CACHE_TTL_MS = 2 * 60 * 1000;
const ADMISSION_TOKEN_LEAD_MS = 60 * 1000;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 25 * 60 * 1000;
const LIFECYCLE_TIMEOUT_MS = 10_000;
const MAX_LIFECYCLE_RESPONSE_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;

const CLOUDCODE_HOST = "daily-cloudcode-pa.googleapis.com";
const USERINFO_HOST = "www.googleapis.com";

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
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  drainTimeoutMs?: number;
};

export type AgyGateway = {
  server: Server;
  probeServer: Server;
  /** Stops taking new calls, lets open ones finish up to drainTimeoutMs, then closes. */
  shutdown: () => Promise<void>;
  /** Ends all open calls and closes both servers immediately. */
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
  terminate: (deniedMessage?: string) => void;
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
  const connectTimeoutMs =
    options.connectTimeoutMs ?? GOOGLE_CONNECT_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? GOOGLE_IDLE_TIMEOUT_MS;
  const drainTimeoutMs = options.drainTimeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS;

  const googleHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 64 });
  const googleHttpsAgent = new HttpsAgent({ keepAlive: true, maxSockets: 64 });
  const lifecycleHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 16 });
  const lifecycleHttpsAgent = new HttpsAgent({
    keepAlive: true,
    maxSockets: 16,
  });

  let cacheGeneration = 0;
  let admitSeq = 0;
  const admissionCache = new Map<string, CachedAdmission>();
  const inFlightAdmissions = new Map<
    string,
    { gen: number; seq: number; promise: Promise<AdmitOutcome> }
  >();

  const openCalls = new Set<OpenCall>();
  const openCountByWorkspace = new Map<string, number>();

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

  async function askLifecycleAdmit(
    podToken: string,
    seq: number,
  ): Promise<AdmitOutcome> {
    let gatewayToken: string;
    try {
      gatewayToken = (await readFile(identityTokenFile, "utf8")).trim();
    } catch {
      return { kind: "unavailable" };
    }
    if (!gatewayToken) return { kind: "unavailable" };

    const body = Buffer.from(JSON.stringify({ token: podToken }), "utf8");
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
            if (status === 401 || status === 403) {
              const nestedError = parsed?.error as
                | Record<string, unknown>
                | undefined;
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
  ): Promise<AdmitOutcome> {
    for (let round = 0; round < 3; round++) {
      const currentGen = cacheGeneration;
      const currentNow = now();
      const cached = admissionCache.get(tokenKey);
      if (cached) {
        if (cached.gen === currentGen && currentNow < cached.validUntil) {
          return {
            kind: "admitted",
            workspace: cached.workspace,
            accessToken: cached.accessToken,
            expires: cached.expires,
            seq: cached.seq,
          };
        }
        admissionCache.delete(tokenKey);
      }

      const existing = inFlightAdmissions.get(tokenKey);
      if (existing && existing.gen === currentGen) {
        const outcome = await existing.promise;
        if (outcome.kind === "admitted" && cacheGeneration !== currentGen) {
          continue;
        }
        return outcome;
      }

      const seq = ++admitSeq;
      const promise = askLifecycleAdmit(podToken, seq);
      const entry = { gen: currentGen, seq, promise };
      inFlightAdmissions.set(tokenKey, entry);

      const outcome = await promise;
      if (inFlightAdmissions.get(tokenKey) === entry) {
        inFlightAdmissions.delete(tokenKey);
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

  // Coalesced /v1/recheck: at most one pass runs and at most one more waits.
  let recheckRunning = false;
  let recheckPending: { promise: Promise<void>; resolve: () => void } | null =
    null;

  async function runRecheckPass(): Promise<void> {
    cacheGeneration += 1;
    admissionCache.clear();
    inFlightAdmissions.clear();

    const byToken = new Map<string, string>();
    for (const call of openCalls) {
      if (!byToken.has(call.tokenKey)) {
        byToken.set(call.tokenKey, call.podToken);
      }
    }
    if (byToken.size === 0) return;

    await Promise.all(
      [...byToken.entries()].map(async ([tokenKey, podToken]) => {
        const outcome = await admit(podToken, tokenKey);
        if (outcome.kind === "denied") {
          for (const call of [...openCalls]) {
            if (call.tokenKey === tokenKey) {
              call.terminate(outcome.message);
            }
          }
        }
      }),
    );
  }

  function triggerRecheck(): Promise<void> {
    if (recheckRunning) {
      if (!recheckPending) {
        let resolve!: () => void;
        const promise = new Promise<void>((res) => {
          resolve = res;
        });
        recheckPending = { promise, resolve };
      }
      return recheckPending.promise;
    }
    recheckRunning = true;
    const run = async () => {
      try {
        await runRecheckPass();
      } finally {
        if (recheckPending) {
          const next = recheckPending;
          recheckPending = null;
          void run().then(next.resolve, next.resolve);
        } else {
          recheckRunning = false;
        }
      }
    };
    return run();
  }

  function buildGoogleHeaders(
    incoming: IncomingHttpHeaders,
    googleHost: string,
    accessToken: string,
    retryBodyLength?: number,
  ): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {
      host: googleHost,
      authorization: `Bearer ${accessToken}`,
    };
    for (const name of FORWARDED_CALLER_HEADERS) {
      const value = incoming[name];
      if (value !== undefined) {
        (headers as Record<string, string | string[]>)[name] = value;
      }
    }
    if (retryBodyLength !== undefined) {
      if (retryBodyLength > 0 || incoming["content-length"] !== undefined) {
        headers["content-length"] = String(retryBodyLength);
      }
    } else if (
      incoming["transfer-encoding"] === undefined &&
      typeof incoming["content-length"] === "string" &&
      /^\d+$/.test(incoming["content-length"])
    ) {
      headers["content-length"] = incoming["content-length"];
    }
    return headers;
  }

  function openGoogleRequest(
    method: string,
    googleHost: string,
    upstreamPath: string,
    headers: OutgoingHttpHeaders,
  ): { req: ClientRequest; isHttps: boolean } {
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
        agent: isHttps ? googleHttpsAgent : googleHttpAgent,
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
      agent: googleHttpsAgent,
      rejectUnauthorized: true,
      servername: googleHost,
    });
    return { req, isHttps: true };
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

    // Check Content-Length before admission or body streaming if clearly oversized.
    const declaredLength = request.headers["content-length"];
    if (
      request.headers["transfer-encoding"] === undefined &&
      declaredLength !== undefined
    ) {
      if (typeof declaredLength !== "string" || !/^\d+$/.test(declaredLength)) {
        finalStatus = 400;
        bytesOut = writeJsonError(
          response,
          400,
          "AGY_INVALID_REQUEST",
          "invalid content-length header",
          { connection: "close" },
        );
        finishLog();
        return;
      }
      if (Number(declaredLength) > maxRequestBodyBytes) {
        finalStatus = 413;
        bytesOut = writeJsonError(
          response,
          413,
          "AGY_BODY_TOO_LARGE",
          "request body exceeds limit",
          { connection: "close" },
        );
        finishLog();
        return;
      }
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
    const initialAdmit = await admit(podToken, tokenKey);
    if (callerGone) {
      finalStatus = 499;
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

    const releaseCall = () => {
      if (released) return;
      released = true;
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
      // Keep request body chunks only until Google's status arrives (for 401 retry).
      let bufferedChunks: Buffer[] | null = [];
      let keepBuffer = true;
      let streamToAttempt1 = true;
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
          matched.host,
          initialAdmit.accessToken,
        ),
      );
      activeGoogleReq = attempt1.req;

      const bodyStreamPromise = streamRequestBody(request, {
        limit: maxRequestBodyBytes,
        signal: bodyStop.signal,
        onChunk: (chunk, resume) => {
          bytesIn += chunk.length;
          if (keepBuffer && bufferedChunks) bufferedChunks.push(chunk);
          if (!streamToAttempt1 || attempt1.req.destroyed) return true;
          const ok = attempt1.req.write(chunk);
          if (!ok) {
            pendingBodyResume = resume;
            attempt1.req.once("drain", () => {
              if (pendingBodyResume === resume) pendingBodyResume = null;
              resume();
            });
            return false;
          }
          return true;
        },
      });

      void bodyStreamPromise.then((result) => {
        if (result.status === "end") {
          if (streamToAttempt1 && !attempt1.req.destroyed) {
            attempt1.req.end();
          }
        } else if (result.status === "too_large") {
          detachAttempt1Stream();
          bufferedChunks = null;
          keepBuffer = false;
          attempt1.req.destroy();
          if (!response.headersSent && !response.destroyed) {
            finalStatus = 413;
            bytesOut = writeJsonError(
              response,
              413,
              "AGY_BODY_TOO_LARGE",
              "request body exceeds limit",
              { connection: "close" },
            );
          } else if (!response.destroyed) {
            response.destroy();
          }
        } else if (result.status === "aborted") {
          detachAttempt1Stream();
          bufferedChunks = null;
          keepBuffer = false;
          attempt1.req.destroy();
        }
      });

      const runAttempt = (
        googleReq: ClientRequest,
        isHttps: boolean,
        accessToken: string,
        allow401Retry: boolean,
      ): Promise<"done" | "retry_401"> =>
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
              finish("done");
            }, idleTimeoutMs);
            idleTimer.unref();
          };

          const finish = (outcome: "done" | "retry_401") => {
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
            finish("done");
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
            if (!gotResponse && !settled) finish("done");
          });

          googleReq.once("error", () => {
            if (settled) return;
            bodyStop?.abort();
            if (terminated || callerGone) {
              finish("done");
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
            finish("done");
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
              status === 401 &&
              !response.headersSent &&
              !terminated &&
              !callerGone
            ) {
              detachAttempt1Stream();
              googleRes.resume();
              finish("retry_401");
              return;
            }

            // Free the buffered request body as soon as Google's final status arrives.
            keepBuffer = false;
            bufferedChunks = null;

            if (status >= 300 && status <= 399) {
              bodyStop?.abort();
              googleRes.destroy();
              finalStatus = 502;
              bytesOut = writeJsonError(
                response,
                502,
                "AGY_UPSTREAM_REDIRECT",
                "Google returned an unexpected redirect",
              );
              finish("done");
              return;
            }

            const outHeaders = filterGoogleResponseHeaders(
              googleRes.headers,
              accessToken,
            );

            if (status >= 400) {
              bodyStop?.abort();
              const chunks: Buffer[] = [];
              let errorSize = 0;
              let overflowed = false;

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

              const sendError = () => {
                if (settled) return;
                if (terminated || callerGone) {
                  finish("done");
                  return;
                }
                if (overflowed) {
                  finalStatus = status;
                  bytesOut = writeJsonError(
                    response,
                    status,
                    "AGY_UPSTREAM_ERROR",
                    `Google returned HTTP ${status}`,
                  );
                  finish("done");
                  return;
                }
                const rawErrorBody = Buffer.concat(chunks);
                const contentEncoding =
                  typeof googleRes.headers["content-encoding"] === "string"
                    ? googleRes.headers["content-encoding"]
                    : undefined;
                const decoded = decompressErrorBody(
                  rawErrorBody,
                  contentEncoding,
                );
                if (!decoded.ok) {
                  finalStatus = status;
                  bytesOut = writeJsonError(
                    response,
                    status,
                    "AGY_UPSTREAM_ERROR",
                    `Google returned HTTP ${status}`,
                  );
                  finish("done");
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
                finalStatus = status;
                bytesOut = finalBody.length;
                if (!response.headersSent && !response.destroyed) {
                  response.writeHead(status, outHeaders);
                  response.end(finalBody);
                }
                finish("done");
              };

              googleRes.once("end", sendError);
              googleRes.once("error", () => {
                if (overflowed) {
                  sendError();
                  return;
                }
                if (!response.headersSent && !response.destroyed) {
                  finalStatus = 502;
                  bytesOut = writeJsonError(
                    response,
                    502,
                    "AGY_UPSTREAM_ERROR",
                    "failed to read Google error response",
                  );
                }
                finish("done");
              });
              googleRes.once("close", () => {
                if (overflowed) {
                  sendError();
                } else if (!googleRes.complete && !settled) {
                  if (!response.headersSent && !response.destroyed) {
                    finalStatus = 502;
                    bytesOut = writeJsonError(
                      response,
                      502,
                      "AGY_UPSTREAM_ERROR",
                      "Google closed the connection",
                    );
                  }
                  finish("done");
                }
              });
              return;
            }

            // 2xx: stream bytes through as they arrive with back-pressure.
            finalStatus = status;
            if (!response.headersSent && !response.destroyed) {
              response.writeHead(status, outHeaders);
              response.flushHeaders();
            }

            googleRes.on("data", (chunk: Buffer) => {
              resetIdleTimer();
              if (response.destroyed) {
                googleRes.destroy();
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
              if (response.destroyed) {
                finish("done");
                return;
              }
              response.once("finish", () => finish("done"));
              response.once("close", () => finish("done"));
              response.end();
            });

            googleRes.once("error", () => {
              if (!response.destroyed) response.destroy();
              finish("done");
            });

            googleRes.once("close", () => {
              if (!googleRes.complete && !settled) {
                if (!response.destroyed) response.destroy();
                finish("done");
              }
            });
          });
        });

      const firstOutcome = await runAttempt(
        attempt1.req,
        attempt1.isHttps,
        initialAdmit.accessToken,
        true,
      );

      if (firstOutcome === "retry_401" && !terminated && !callerGone) {
        // Wait for the caller's request body to finish buffering before retrying.
        const bodyResult = await bodyStreamPromise;
        if (terminated || callerGone || bodyResult.status !== "end") {
          bufferedChunks = null;
          return;
        }
        const retryBody = Buffer.concat(bufferedChunks ?? []);
        bufferedChunks = null;
        keepBuffer = false;

        forgetAdmissionForRetry(tokenKey, initialAdmit.seq);
        const reAdmit = await admit(podToken, tokenKey);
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
        if (reAdmit.kind === "unavailable") {
          finalStatus = 503;
          bytesOut = writeJsonError(
            response,
            503,
            "AGY_LIFECYCLE_UNAVAILABLE",
            "the ADM lifecycle is unreachable",
          );
          return;
        }

        const attempt2 = openGoogleRequest(
          method,
          matched.host,
          matched.upstreamPath,
          buildGoogleHeaders(
            request.headers,
            matched.host,
            reAdmit.accessToken,
            retryBody.length,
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
        attempt2.req.end(retryBody);
        await secondDone;
      }
    } finally {
      releaseCall();
    }
  }

  const server = createServer((request, response) => {
    const startedAt = now();
    const method = request.method ?? "";
    const rawUrl = request.url ?? "";

    if (method === "POST" && rawUrl === "/v1/recheck") {
      void triggerRecheck().then(() => {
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
    socket.end(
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

  const probeServer = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "live" }));
      return;
    }
    if (request.method === "GET" && request.url === "/ready") {
      const status = stopping ? 503 : 200;
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: stopping ? "not_ready" : "ready" }));
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "not_found" }));
  });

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
    googleHttpAgent.destroy();
    googleHttpsAgent.destroy();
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
      closeServer(probeServer, true),
    ]);
    destroyAgents();
    if (pendingDrain) pendingDrain();
    if (shutdownPromise) await shutdownPromise;
  };

  return { server, probeServer, shutdown, forceClose };
}
