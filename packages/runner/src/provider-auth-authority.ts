import { createServer, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { AuthCheck, AuthEvent, AuthPrompt } from "@earendil-works/pi-ai";
import { createAgentsFileAuthority } from "./agents-file-authority.ts";
import {
  AGY_ACCESS_TOKEN_MIN_VALIDITY_MS,
  AGY_FORCED_RENEWAL_COOLDOWN_MS,
  AGY_PROVIDER_ID,
  AGY_PROVIDER_NAME,
  AgyPermanentRefreshError,
  createAgyOAuth,
  isHexSha256,
  matchesAccessTokenSha256,
  removeStaleAgyHomes,
} from "./agy-oauth.ts";
import { createConnectorAuthority } from "./connector-authority.ts";
import { createGithubAuthority } from "./github-authority.ts";
import {
  answer,
  type AppContext,
  createApp,
  lastSegment,
  serveApp,
} from "./http-app.ts";
import { jsonBodyReader } from "./http-body.ts";
import { createInfisicalAuthority } from "./infisical-authority.ts";

export type SharedProviderCatalog = Record<
  string,
  {
    auth?: AuthCheck;
    models: string[];
    allModels: string[];
    /** Safe to show to the user. Other providers are unaffected. */
    error?: string;
  }
>;

type AuthorityOptions = {
  authPath: string;
  configure?: (runtime: any) => void;
  ownerGuard?: () => Promise<boolean>;
  /** Receives one JSON line per event; defaults to stdout (TASK-109). */
  log?: (line: string) => void;
  /** Clock and timers for scheduled refreshes; injectable for tests. */
  refreshScheduler?: ProviderRefreshScheduler;
  /** Per-provider catalog budget. Tests use a short one; production is 10s. */
  catalogProviderTimeoutMs?: number;
  /** `adm login claude`'s OAuth flow; defaults to Pi's anthropic flow (Claude Code's client). Tests inject one. */
  claudeOAuth?: any;
  /** Anthropic's account profile endpoint, read for Claude Pods' `.claude.json`. */
  claudeProfileUrl?: string;
  /**
   * Makes every Claude workspace fetch the login again; answers which could
   * not. A refresh revokes the old access token at once (ADM-217).
   */
  pushClaudeLogin?: ReturnType<typeof claudeLoginPush>;
  /** The longest `adm mcp logout` waits for a server. Tests use a short one. */
  connectorLogoutWaitMs?: number;
  /** The `agy` binary for `adm login agy` and renewals; defaults to `"agy"`. Tests inject a fake. */
  agyBin?: string;
  /** Time limit for `agy usage` renewals; defaults to 60s. Tests use a short one. */
  agyRefreshTimeoutMs?: number;
};

/** Pushes through the lifecycle, which knows the workspaces (src/claude_login.rs). */
export function claudeLoginPush(lifecycleUrl: string) {
  return async () => {
    const response = await fetch(`${lifecycleUrl}/v1/claude-login/push`, {
      method: "POST",
    });
    if (!response.ok)
      throw new Error(
        `the lifecycle answered ${response.status}: ${await response.text()}`,
      );
    return (await response.json()) as {
      pushed: string[];
      failed: { name: string; error: string }[];
    };
  };
}

// `adm login claude` (TASK-90): Claude Code's own login, stored under its own
// provider ID so it never shares Pi's `anthropic` credential. Same OAuth client
// and scopes as Claude Code; Remote Control refuses setup-tokens, so this is
// the full login, refreshed only here (research/claude-code/README.md).
const CLAUDE_PROVIDER_ID = "claude";
const CLAUDE_CODE_SCOPES = [
  "user:inference",
  "user:profile",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
];
const CLAUDE_SUBSCRIPTION_TYPES: Record<string, string> = {
  claude_max: "max",
  claude_pro: "pro",
  claude_team: "team",
  claude_enterprise: "enterprise",
};
// A Pod rewrites its file 10 min before expiry; Claude itself tries to
// refresh (and, with no refresh token, fails) 5 min before. Every token handed
// to a Pod lasts longer than that.
const CLAUDE_POD_MIN_VALIDITY_MS = 15 * 60 * 1000;

function registerClaudeCodeProvider(runtime: any, claudeOAuth?: any) {
  const oauth = claudeOAuth ?? runtime.getProvider("anthropic")?.auth.oauth;
  if (!oauth)
    throw new Error("Pi has no anthropic OAuth flow for adm login claude");
  const unsupported = () => {
    throw new Error("the claude provider only holds Claude Code's login");
  };
  runtime.registerNativeProvider({
    id: CLAUDE_PROVIDER_ID,
    name: "Claude Code",
    auth: {
      oauth: {
        name: "Claude Code",
        isSubscription: true,
        // The browser callback would land on provider-auth's own loopback,
        // so always take the copy-code flow.
        login: (interaction: any, options: any) =>
          oauth.login(
            {
              ...interaction,
              prompt: (prompt: any) =>
                prompt.type === "select" &&
                prompt.options?.some((option: any) => option.id === "copy_code")
                  ? Promise.resolve("copy_code")
                  : interaction.prompt(prompt),
            },
            options,
          ),
        refresh: (credential: any, signal: AbortSignal) =>
          oauth.refresh(credential, signal),
        toAuth: (credential: any) => oauth.toAuth(credential),
      },
    },
    getModels: () => [],
    stream: unsupported,
    streamSimple: unsupported,
  });
}

function registerAgyProvider(runtime: any, agyOAuth: any) {
  const unsupported = () => {
    throw new Error("the agy provider only holds Google Antigravity's login");
  };
  runtime.registerNativeProvider({
    id: AGY_PROVIDER_ID,
    name: AGY_PROVIDER_NAME,
    auth: {
      oauth: agyOAuth,
    },
    getModels: () => [],
    stream: unsupported,
    streamSimple: unsupported,
  });
}

export type ProviderRefreshScheduler = {
  now(): number;
  setTimer(run: () => Promise<void>, delayMs: number): unknown;
  clearTimer(timer: unknown): void;
};

const systemProviderRefreshScheduler: ProviderRefreshScheduler = {
  now: () => Date.now(),
  setTimer: (run, delayMs) => setTimeout(run, delayMs).unref(),
  clearTimer: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

// Refresh stored OAuth credentials this long before their stored `expires`
// (Pi already saves `expires` 5 min early). Agreed with Nick 2026-10-30.
const PROVIDER_REFRESH_LEAD_MS = 10 * 60 * 1000;
// Pi requires `expires` on OAuth credentials, so this should never apply.
const PROVIDER_REFRESH_WITHOUT_EXPIRY_MS = 60 * 60 * 1000;
// setTimeout fires at once for delays above 2^31-1 ms (~24.8 days).
const MAX_PROVIDER_REFRESH_TIMER_MS = 2 ** 31 - 1;

type ProviderAuthLogLevel = "info" | "warn" | "error";
export type ProviderAuthLog = (
  level: ProviderAuthLogLevel,
  event: string,
  fields?: Record<string, unknown>,
) => void;

// One JSON line per event on stdout, read with `adm system-log` (TASK-109).
// Callers pass provider IDs, timings and error messages only, never credentials.
export function createProviderAuthLog(
  write: (line: string) => void = (line) => console.log(line),
): ProviderAuthLog {
  return (level, event, fields = {}) =>
    write(
      JSON.stringify({
        time: new Date().toISOString(),
        service: "provider-auth",
        level,
        event,
        ...fields,
      }),
    );
}

/** Messages of an error and its `cause` chain, outermost first. */
export function providerAuthCauseChain(error: unknown): string[] {
  const chain: string[] = [];
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 10) {
    chain.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

function providerAuthRootCause(error: unknown): string {
  return providerAuthCauseChain(error).at(-1) ?? "unknown error";
}

/** An error whose message is safe to return to the caller as is. */
class ProviderAuthRequestError extends Error {}

class ProviderAuthFenceError extends Error {
  constructor() {
    super("Lifecycle provider-auth owner fence is not current");
  }
}

type ProviderRefreshFailureKind = "fence" | "permanent" | "transient";

class ProviderRefreshError extends ProviderAuthRequestError {
  readonly kind: ProviderRefreshFailureKind;
  constructor(
    message: string,
    kind: ProviderRefreshFailureKind,
    options: { cause: unknown },
  ) {
    super(message, options);
    this.kind = kind;
  }
}

// The token endpoint rejected the refresh token itself: retrying cannot
// help, only a new login can. Everything else (network, timeout, 5xx) is
// treated as transient.
const PERMANENT_REFRESH_FAILURE = /invalid_grant|\b(?:HTTP|status) 40[01]\b/;

function classifyProviderRefreshFailure(
  error: unknown,
): ProviderRefreshFailureKind {
  for (
    let current: unknown = error;
    current;
    current = (current as Error).cause
  ) {
    if (current instanceof ProviderAuthFenceError) return "fence";
    if (current instanceof AgyPermanentRefreshError) return "permanent";
  }
  return PERMANENT_REFRESH_FAILURE.test(
    providerAuthCauseChain(error).join("\n"),
  )
    ? "permanent"
    : "transient";
}

const PROVIDER_REFRESH_RETRY_DELAYS_MS = [1, 2, 4, 8].map(
  (minutes) => minutes * 60_000,
);
const PROVIDER_REFRESH_RETRY_MAX_DELAY_MS = 15 * 60_000;

function rotatedRefreshTokenProviders(
  before: string | undefined,
  after: string,
): string[] {
  const parse = (text: string | undefined) => {
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return {};
    }
  };
  const previous = parse(before);
  const next = parse(after);
  return Object.keys(next).filter(
    (providerId) =>
      previous[providerId]?.type === "oauth" &&
      next[providerId]?.type === "oauth" &&
      previous[providerId].refresh !== next[providerId].refresh,
  );
}

const PI_OAUTH_REFRESH_WINDOW_MS = 5 * 60 * 1000;
// One provider's token endpoint must not hold the catalog. Agreed as 10s (TASK-97).
const CATALOG_PROVIDER_TIMEOUT_MS = 10_000;

type LoginOperation = {
  controller: AbortController;
  events: unknown[];
  waiters: ((value: unknown | undefined) => void)[];
  prompts: Map<string, (value: string) => void>;
};

function send(response: ServerResponse, status: number, value?: unknown) {
  response.writeHead(
    status,
    value === undefined ? {} : { "content-type": "application/json" },
  );
  response.end(value === undefined ? undefined : JSON.stringify(value));
}

class BodyTooLargeError extends Error {}

const body = jsonBodyReader(
  {
    tooLarge: () => new BodyTooLargeError("request body too large"),
    notJson: () => new Error("request body must be JSON"),
    emptyIsObject: false,
  },
  64 * 1024,
);

const optionalBody = jsonBodyReader(
  {
    tooLarge: () => new BodyTooLargeError("request body too large"),
    notJson: () => new Error("request body must be JSON"),
    notAnObject: () => new Error("request body must be a JSON object"),
    emptyIsObject: true,
  },
  64 * 1024,
);

function sameStoredCredential(a: unknown, b: unknown): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    JSON.stringify(a) === JSON.stringify(b)
  );
}

function cleanPrompt(prompt: AuthPrompt): Omit<AuthPrompt, "signal"> {
  const { signal: _signal, ...safe } = prompt;
  return safe;
}

function ownerEpochOrUndefined(epoch: unknown): number | undefined {
  return Number.isSafeInteger(epoch) && (epoch as number) > 0
    ? (epoch as number)
    : undefined;
}

/**
 * A guard that passes only while the lifecycle's owner epoch is `epoch` (or,
 * without one, the first epoch it reads). No owner (the lifecycle down or
 * without its Lease) fails the check and nothing more. A newer epoch fails it
 * for good and is handed to `onNewOwner`, which re-arms provider-auth
 * (ADM-195): this guard's authority never passes again, so a write admitted
 * under the old owner is still refused.
 */
export function createOwnerEpochGuard(
  readOwnerEpoch: () => Promise<number | undefined>,
  {
    epoch,
    onNewOwner,
  }: { epoch?: number; onNewOwner?: (epoch: number) => void } = {},
): () => Promise<boolean> {
  let ownerEpoch = epoch;
  let superseded = false;
  return async () => {
    if (superseded) return false;
    let currentEpoch: number | undefined;
    try {
      currentEpoch = ownerEpochOrUndefined(await readOwnerEpoch());
    } catch {
      currentEpoch = undefined;
    }
    if (currentEpoch === undefined) return false;
    if (ownerEpoch === undefined) {
      ownerEpoch = currentEpoch;
      return true;
    }
    if (currentEpoch === ownerEpoch) return true;
    if (currentEpoch > ownerEpoch) {
      superseded = true;
      onNewOwner?.(currentEpoch);
    }
    return false;
  };
}

type ProviderAuthGeneration = {
  server: Server;
  close(reason?: Error): Promise<void>;
};

/**
 * provider-auth's one HTTP server, serving through an authority armed for the
 * lifecycle's current owner epoch (ADM-195). When a request (or a fenced write
 * of the old authority) sees a newer epoch, the old authority is closed, which
 * waits for its writes in flight, and a new one is built from disk with its
 * guard pinned to the new epoch; the request that noticed waits for that and
 * is then served. Exiting instead put the container into kubelet's restart
 * backoff after every lifecycle restart, and Pods booting then got 503s.
 * With no owner it answers 503 and stays up.
 */
export async function createRearmingProviderAuth({
  readOwnerEpoch,
  createAuthority,
  log: writeLog,
}: {
  readOwnerEpoch: () => Promise<number | undefined>;
  createAuthority: (
    ownerGuard: () => Promise<boolean>,
  ) => Promise<ProviderAuthGeneration>;
  log?: (line: string) => void;
}) {
  const log = createProviderAuthLog(writeLog);
  const readEpoch = async () => {
    try {
      return ownerEpochOrUndefined(await readOwnerEpoch());
    } catch {
      return undefined;
    }
  };
  let current: { epoch: number; authority: ProviderAuthGeneration } | undefined;
  let arming: Promise<void> | undefined;
  let closed = false;

  // One re-arm at a time; callers wanting another epoch wait and look again.
  function arm(epoch: number) {
    arming ??= (async () => {
      const previous = current;
      current = undefined;
      if (previous) {
        log("info", "owner_changed", { from: previous.epoch, to: epoch });
        await previous.authority.close(new ProviderAuthFenceError());
      }
      if (closed) return;
      const startedAt = Date.now();
      const authority = await createAuthority(
        createOwnerEpochGuard(readEpoch, {
          epoch,
          onNewOwner: rearmInBackground,
        }),
      );
      current = { epoch, authority };
      log("info", "armed", {
        ownerEpoch: epoch,
        durationMs: Date.now() - startedAt,
      });
    })().finally(() => {
      arming = undefined;
    });
    return arming;
  }

  async function authorityFor(epoch: number) {
    for (;;) {
      if (closed) return undefined;
      if (current?.epoch === epoch) return current.authority;
      // An older owner than the one armed: never serve it.
      if (current && current.epoch > epoch) return undefined;
      await arm(epoch);
    }
  }

  // A scheduled refresh can be the first to see the new owner; re-arm then
  // too, so the new authority schedules its own refreshes.
  function rearmInBackground(epoch: number) {
    void authorityFor(epoch).catch((error) =>
      log("error", "rearm_failed", {
        ownerEpoch: epoch,
        cause: providerAuthCauseChain(error),
      }),
    );
  }

  const initialEpoch = await readEpoch();
  if (initialEpoch !== undefined) await arm(initialEpoch);

  const server = createServer(async (request, response) => {
    const path = URL.parse(request.url ?? "/", "http://127.0.0.1")?.pathname;
    const epoch = await readEpoch();
    let authority: ProviderAuthGeneration | undefined;
    try {
      authority = epoch === undefined ? undefined : await authorityFor(epoch);
    } catch (error) {
      const cause = providerAuthCauseChain(error);
      log("error", "rearm_failed", { ownerEpoch: epoch, cause });
      return send(response, 503, {
        status: "unavailable",
        error: {
          code: "PROVIDER_AUTH_UNAVAILABLE",
          message: `provider-auth could not load for lifecycle owner ${epoch} (${cause.join(": ")})`,
        },
      });
    }
    if (!authority) {
      log("warn", "fence_rejected", {
        method: request.method,
        path,
        reason:
          epoch === undefined ? "no lifecycle owner" : "older lifecycle owner",
      });
      return send(response, 503, { status: "unavailable" });
    }
    authority.server.emit("request", request, response);
  });
  return {
    server,
    close: async () => {
      closed = true;
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      await arming?.catch(() => {});
      await current?.authority.close();
      current = undefined;
    },
  };
}

async function createGuardedCredentialStore(
  authPath: string,
  ownerGuard: () => Promise<boolean>,
  log: ProviderAuthLog,
) {
  // Pi does not export these storage primitives. Wrapping its pinned backend
  // keeps its cross-process lock while fencing the final persisted mutation.
  const packageEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const storageModule = await import(
    new URL("./core/auth-storage.js", packageEntry).href
  );
  const backend = new storageModule.FileAuthStorageBackend(authPath);
  let closed = false;
  const pendingCredentialOperations = new Set<Promise<unknown>>();
  const assertCredentialStoreOpen = () => {
    if (closed) throw new Error("Provider credential store is closed");
  };
  const guardedBackend = {
    withLock<T>(
      update: (content: string | undefined) => { result: T; next?: string },
    ): T {
      assertCredentialStoreOpen();
      return backend.withLock((content: string | undefined) => {
        const result = update(content);
        if (result.next !== undefined)
          throw new Error(
            "Synchronous provider credential writes are not allowed",
          );
        return result;
      });
    },
    async withLockAsync<T>(
      update: (
        content: string | undefined,
      ) => Promise<{ result: T; next?: string }>,
      options?: { signal?: AbortSignal },
    ): Promise<T> {
      assertCredentialStoreOpen();
      const operation = backend.withLockAsync(
        async (content: string | undefined) => {
          const result = await update(content);
          if (result.next !== undefined && !(await ownerGuard())) {
            log("warn", "fence_rejected", { operation: "credential write" });
            for (const providerId of rotatedRefreshTokenProviders(
              content,
              result.next,
            ))
              log("error", "refresh_token_lost", {
                provider: providerId,
                message: `${providerId}: refreshed, but the owner fence was lost before saving, so the rotated refresh token was lost and the stored one is probably spent: run adm login ${providerId}`,
              });
            throw new ProviderAuthFenceError();
          }
          return result;
        },
        options,
      );
      pendingCredentialOperations.add(operation);
      try {
        return await operation;
      } finally {
        pendingCredentialOperations.delete(operation);
      }
    },
  };
  // With authPath, reads use Pi's file-revision cache like its default store;
  // `fromStorage` would reload under the lock on every read.
  const credentials = new storageModule.AuthStorage(guardedBackend, authPath);
  // Pi refreshes OAuth inside `modify`, under the credential lock. Check the
  // owner fence there before Pi's update runs: a refresh spends the stored
  // refresh token, so a non-owner must never start one (TASK-109). Plain
  // reads also take the lock (Pi reloads through withLockAsync) and are not
  // fenced, so the check sits on `modify`, not on the backend.
  const modifyCredential = credentials.modify.bind(credentials);
  credentials.modify = (
    providerId: string,
    update: (current: unknown) => Promise<unknown>,
    options?: { signal?: AbortSignal },
  ) =>
    modifyCredential(
      providerId,
      async (current: unknown) => {
        if (!(await ownerGuard())) {
          log("warn", "fence_rejected", {
            operation: "credential update",
            provider: providerId,
          });
          throw new ProviderAuthFenceError();
        }
        return update(current);
      },
      options,
    );
  return {
    credentials,
    close: async () => {
      // Pi's background catalog reads can outlive the HTTP server. Fence new
      // storage work, then wait for admitted operations to release their locks.
      closed = true;
      await Promise.allSettled(pendingCredentialOperations);
    },
  };
}

export async function createProviderAuthAuthority({
  authPath,
  configure,
  ownerGuard,
  log: writeLog,
  refreshScheduler = systemProviderRefreshScheduler,
  catalogProviderTimeoutMs = CATALOG_PROVIDER_TIMEOUT_MS,
  claudeOAuth,
  claudeProfileUrl = "https://api.anthropic.com/api/oauth/profile",
  pushClaudeLogin,
  connectorLogoutWaitMs,
  agyBin,
  agyRefreshTimeoutMs,
}: AuthorityOptions) {
  const log = createProviderAuthLog(writeLog);
  // Never awaited by a refresh or login: a failed push is only logged, and a
  // workspace it missed still fetches the login on its own schedule.
  function pushLoginToClaudeWorkspaces(providerId: string) {
    if (providerId !== CLAUDE_PROVIDER_ID || !pushClaudeLogin) return;
    const startedAt = Date.now();
    pushClaudeLogin().then(
      ({ pushed, failed }) =>
        log(failed.length ? "error" : "info", "claude_login_pushed", {
          workspaces: pushed,
          failed,
          durationMs: Date.now() - startedAt,
        }),
      (error) =>
        log("error", "claude_login_push_failed", {
          cause: providerAuthCauseChain(error),
          durationMs: Date.now() - startedAt,
        }),
    );
  }
  const authDirectory = dirname(authPath);
  await mkdir(authDirectory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(authDirectory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory())
    throw new Error("Provider auth directory must be a real directory");
  await chmod(authDirectory, 0o700);
  try {
    const authInfo = await lstat(authPath);
    if (authInfo.isSymbolicLink() || !authInfo.isFile())
      throw new Error("Provider auth store must be a regular file");
    await chmod(authPath, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const credentialStore = await createGuardedCredentialStore(
    authPath,
    ownerGuard ?? (async () => true),
    log,
  );
  const runtime = await ModelRuntime.create({
    authPath,
    credentials: credentialStore.credentials,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const agyCleanups = new Set<Promise<void>>();
  const agyClosing = new AbortController();
  const trackAgyCleanup = (cleanup: Promise<void>) => {
    agyCleanups.add(cleanup);
    void cleanup.finally(() => agyCleanups.delete(cleanup));
  };
  registerClaudeCodeProvider(runtime, claudeOAuth);
  const agyOAuth = createAgyOAuth({
    homeParent: authDirectory,
    agyBin,
    refreshTimeoutMs: agyRefreshTimeoutMs,
    permanentFailurePattern: PERMANENT_REFRESH_FAILURE,
    trackCleanup: trackAgyCleanup,
    closing: agyClosing.signal,
  });
  registerAgyProvider(runtime, agyOAuth);
  configure?.(runtime);
  const connectors = await createConnectorAuthority({
    statePath: join(authDirectory, "connectors.json"),
    ownerGuard,
    logoutWaitMs: connectorLogoutWaitMs,
  });
  const agentsFile = await createAgentsFileAuthority({
    statePath: join(authDirectory, "agents-file.json"),
    ownerGuard,
    log,
  });
  const github = await createGithubAuthority({
    statePath: join(authDirectory, "github.json"),
    ownerGuard,
    log,
  });
  const infisical = await createInfisicalAuthority({
    statePath: join(authDirectory, "infisical.json"),
    ownerGuard,
    log,
  });
  const operations = new Map<string, LoginOperation>();
  const providerRefreshesInFlight = new Map<string, Promise<unknown>>();
  // Providers whose refresh token the token endpoint rejected; shown as
  // `login_expired` in /providers until the next login or refresh.
  const providerLoginsExpired = new Map<
    string,
    { cause: string; since: string }
  >();
  const providerRefreshAttempts = new Map<string, number>();
  let lastForcedAgyRenewalAt: number | undefined;

  const readStoredCredential = (providerId: string): Promise<any> =>
    credentialStore.credentials.read(providerId);

  // Every refresh, from a request or the schedule, goes through Pi's normal
  // path (`getAuth`, under the credential lock) except `agy`, which runs
  // `agy usage` outside the shared credential lock so a slow renewal never
  // blocks Claude or Pi, then saves under the lock only if the stored login
  // is still the one it started from. One refresh per provider runs at a time;
  // concurrent callers share it.
  function refreshProviderCredential(
    providerId: string,
    trigger: "request" | "scheduled",
    minOAuthValidityMs?: number,
    signal?: AbortSignal,
    { force = false }: { force?: boolean } = {},
  ) {
    const pending = providerRefreshesInFlight.get(providerId);
    if (pending) return pending;
    const refresh = (async () => {
      const startedAt = Date.now();
      let agyBefore: any;
      log("info", "refresh_started", { provider: providerId, trigger });
      try {
        let credential: any;
        if (providerId === AGY_PROVIDER_ID) {
          if (ownerGuard && !(await ownerGuard())) {
            log("warn", "fence_rejected", {
              operation: "credential update",
              provider: AGY_PROVIDER_ID,
            });
            throw new ProviderAuthFenceError();
          }
          agyBefore = await readStoredCredential(AGY_PROVIDER_ID);
          if (agyBefore?.type !== "oauth") return undefined;
          const minimumValidityMs = Math.max(
            PI_OAUTH_REFRESH_WINDOW_MS,
            minOAuthValidityMs ?? 0,
          );
          if (!force && agyBefore.expires > Date.now() + minimumValidityMs)
            return agyBefore;
          const renewed = await agyOAuth.refresh(
            agyBefore,
            new AbortController().signal,
          );
          let saved = false;
          credential = await credentialStore.credentials.modify(
            AGY_PROVIDER_ID,
            async (current: unknown) => {
              if (!sameStoredCredential(current, agyBefore)) return undefined;
              saved = true;
              return renewed;
            },
          );
          if (!saved) {
            log("info", "refresh_dropped", {
              provider: AGY_PROVIDER_ID,
              trigger,
              reason:
                credential === undefined ? "logged_out" : "credential_changed",
              durationMs: Date.now() - startedAt,
            });
            return credential;
          }
          if (
            minOAuthValidityMs !== undefined &&
            Date.now() + minimumValidityMs >= renewed.expires
          )
            throw new Error(
              `OAuth refresh returned a token that expires too soon for ${AGY_PROVIDER_ID}`,
            );
        } else {
          await runtime.getAuth(providerId, {
            ...(minOAuthValidityMs === undefined ? {} : { minOAuthValidityMs }),
            ...(signal ? { signal } : {}),
          });
          credential = await readStoredCredential(providerId);
        }
        log("info", "refresh_succeeded", {
          provider: providerId,
          trigger,
          expires:
            credential?.type === "oauth" && Number.isFinite(credential.expires)
              ? new Date(credential.expires).toISOString()
              : null,
          durationMs: Date.now() - startedAt,
        });
        providerLoginsExpired.delete(providerId);
        pushLoginToClaudeWorkspaces(providerId);
        await scheduleProviderCredentialRefresh(providerId);
        return credential;
      } catch (error) {
        const kind = classifyProviderRefreshFailure(error);
        const cause = providerAuthRootCause(error);
        const message =
          `${providerId}: token refresh failed (${cause})` +
          (kind === "permanent" ? `: run adm login ${providerId}` : "");
        if (kind === "permanent") {
          const stillSame =
            providerId !== AGY_PROVIDER_ID ||
            sameStoredCredential(
              await readStoredCredential(AGY_PROVIDER_ID).catch(
                () => undefined,
              ),
              agyBefore,
            );
          if (stillSame)
            providerLoginsExpired.set(providerId, {
              cause,
              since: new Date().toISOString(),
            });
        }
        log("error", "refresh_failed", {
          provider: providerId,
          trigger,
          operation: "token refresh",
          kind,
          message,
          durationMs: Date.now() - startedAt,
          cause: providerAuthCauseChain(error),
        });
        throw new ProviderRefreshError(message, kind, { cause: error });
      }
    })();
    providerRefreshesInFlight.set(providerId, refresh);
    void refresh
      .finally(() => {
        if (providerRefreshesInFlight.get(providerId) === refresh)
          providerRefreshesInFlight.delete(providerId);
      })
      .catch(() => {});
    return refresh;
  }

  // While provider-auth runs, each stored OAuth credential is refreshed
  // PROVIDER_REFRESH_LEAD_MS before its own stored `expires`, so an idle
  // login stays fresh. Rescheduled after every refresh, login and logout,
  // and on start (TASK-109).
  const providerRefreshTimers = new Map<string, unknown>();
  let refreshSchedulingClosed = false;

  function cancelProviderCredentialRefresh(providerId: string) {
    const timer = providerRefreshTimers.get(providerId);
    if (timer === undefined) return;
    refreshScheduler.clearTimer(timer);
    providerRefreshTimers.delete(providerId);
  }

  async function scheduleProviderCredentialRefresh(providerId: string) {
    cancelProviderCredentialRefresh(providerId);
    providerRefreshAttempts.delete(providerId);
    if (refreshSchedulingClosed) return;
    const credential = await readStoredCredential(providerId);
    if (credential?.type !== "oauth" || refreshSchedulingClosed) return;
    cancelProviderCredentialRefresh(providerId);
    const expires = Number.isFinite(credential.expires)
      ? (credential.expires as number)
      : undefined;
    if (expires === undefined)
      log("warn", "refresh_without_expiry", {
        provider: providerId,
        intervalMs: PROVIDER_REFRESH_WITHOUT_EXPIRY_MS,
      });
    const dueAt =
      expires === undefined
        ? refreshScheduler.now() + PROVIDER_REFRESH_WITHOUT_EXPIRY_MS
        : expires - PROVIDER_REFRESH_LEAD_MS;
    const delayMs = Math.min(
      Math.max(0, dueAt - refreshScheduler.now()),
      MAX_PROVIDER_REFRESH_TIMER_MS,
    );
    providerRefreshTimers.set(
      providerId,
      refreshScheduler.setTimer(
        () => runScheduledProviderRefresh(providerId, dueAt, expires),
        delayMs,
      ),
    );
    log("info", "refresh_scheduled", {
      provider: providerId,
      at: new Date(dueAt).toISOString(),
      delayMs,
    });
  }

  async function runScheduledProviderRefresh(
    providerId: string,
    dueAt: number,
    expires: number | undefined,
  ) {
    providerRefreshTimers.delete(providerId);
    // A delay longer than the timer limit fires early: wait again.
    if (refreshScheduler.now() < dueAt)
      return scheduleProviderCredentialRefresh(providerId);
    try {
      // Refresh anything that expires no later than the expiry this was
      // scheduled from; Pi rechecks that under the credential lock.
      await refreshProviderCredential(
        providerId,
        "scheduled",
        expires === undefined
          ? undefined
          : Math.max(0, expires - Date.now()) + 1,
      );
    } catch (error) {
      // refreshProviderCredential logged the failure. A transient failure
      // or a fence that may come back keeps the stored credential and
      // retries, also after the access token expired; a rejected refresh
      // token waits for `adm login`.
      if (error instanceof ProviderRefreshError && error.kind === "permanent")
        return;
      if (refreshSchedulingClosed) return;
      const attempt = (providerRefreshAttempts.get(providerId) ?? 0) + 1;
      providerRefreshAttempts.set(providerId, attempt);
      const delayMs =
        PROVIDER_REFRESH_RETRY_DELAYS_MS[attempt - 1] ??
        PROVIDER_REFRESH_RETRY_MAX_DELAY_MS;
      const retryAt = refreshScheduler.now() + delayMs;
      cancelProviderCredentialRefresh(providerId);
      providerRefreshTimers.set(
        providerId,
        refreshScheduler.setTimer(
          () => runScheduledProviderRefresh(providerId, retryAt, expires),
          delayMs,
        ),
      );
      log("warn", "refresh_retry_scheduled", {
        provider: providerId,
        attempt,
        at: new Date(retryAt).toISOString(),
        delayMs,
      });
    }
  }

  async function scheduleStoredProviderCredentialRefreshes() {
    for (const { providerId, type } of await credentialStore.credentials.list())
      if (type === "oauth") await scheduleProviderCredentialRefresh(providerId);
  }

  async function resolveSharedProviderAuth(providerId: string) {
    const stored = await readStoredCredential(providerId);
    if (
      stored?.type === "oauth" &&
      Date.now() + PI_OAUTH_REFRESH_WINDOW_MS >= stored.expires
    )
      await refreshProviderCredential(providerId, "request");
    return runtime.getAuth(providerId);
  }

  // What a Claude Pod writes into CLAUDE_CONFIG_DIR (TASK-90): a current
  // access token and the account, never the refresh token. Refreshes first
  // when the token would not last CLAUDE_POD_MIN_VALIDITY_MS.
  async function claudePodCredentials() {
    const stored = await readStoredCredential(CLAUDE_PROVIDER_ID);
    if (stored?.type !== "oauth")
      throw new ProviderAuthRequestError(
        "Claude Code is not logged in to this installation: run adm login claude",
      );
    const credential =
      stored.expires < Date.now() + CLAUDE_POD_MIN_VALIDITY_MS
        ? await refreshProviderCredential(
            CLAUDE_PROVIDER_ID,
            "request",
            CLAUDE_POD_MIN_VALIDITY_MS,
          )
        : stored;
    const response = await fetch(claudeProfileUrl, {
      headers: { authorization: `Bearer ${credential.access}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      log("error", "claude_profile_failed", { status: response.status });
      throw new ProviderAuthRequestError(
        `Claude Code account profile request failed (${response.status})` +
          (response.status === 401 ? ": run adm login claude" : ""),
      );
    }
    const profile = (await response.json()) as any;
    log("info", "claude_credentials_issued", {
      expires: new Date(credential.expires).toISOString(),
    });
    return {
      accessToken: credential.access,
      expiresAt: credential.expires,
      scopes: CLAUDE_CODE_SCOPES,
      subscriptionType:
        CLAUDE_SUBSCRIPTION_TYPES[profile.organization?.organization_type] ??
        null,
      oauthAccount: {
        accountUuid: profile.account?.uuid,
        emailAddress: profile.account?.email,
        organizationUuid: profile.organization?.uuid,
        displayName: profile.account?.display_name || undefined,
        accountCreatedAt: profile.account?.created_at,
      },
    };
  }

  // The access token for the agy gateway (ADM-393, piece 5a): loopback-only
  // on provider-auth, valid for at least 10 minutes (renews first if needed).
  // With `refusedSha256`, forces renewal if it matches the stored token, at
  // most once per 60 seconds; concurrent matching callers share the renewal.
  async function agyAccessToken(
    refusedSha256?: string,
  ): Promise<
    | { status: "ok"; token: { accessToken: string; expires: number } }
    | { status: "unauthenticated" }
    | { status: "cooldown" }
  > {
    const stored = await readStoredCredential(AGY_PROVIDER_ID);
    if (stored?.type !== "oauth") return { status: "unauthenticated" };
    const refusedCurrent =
      refusedSha256 !== undefined &&
      matchesAccessTokenSha256(stored.access, refusedSha256);
    const needsExpiryRenewal =
      stored.expires <= Date.now() + AGY_ACCESS_TOKEN_MIN_VALIDITY_MS;
    let credential = stored;
    if (refusedCurrent) {
      if (!providerRefreshesInFlight.has(AGY_PROVIDER_ID)) {
        const now = refreshScheduler.now();
        if (
          lastForcedAgyRenewalAt !== undefined &&
          now - lastForcedAgyRenewalAt < AGY_FORCED_RENEWAL_COOLDOWN_MS
        ) {
          log("warn", "agy_forced_renewal_throttled", {
            retryAfterMs:
              AGY_FORCED_RENEWAL_COOLDOWN_MS - (now - lastForcedAgyRenewalAt),
          });
          return { status: "cooldown" };
        }
        lastForcedAgyRenewalAt = now;
      }
      credential = await refreshProviderCredential(
        AGY_PROVIDER_ID,
        "request",
        AGY_ACCESS_TOKEN_MIN_VALIDITY_MS,
        undefined,
        { force: true },
      );
    } else if (needsExpiryRenewal) {
      credential = await refreshProviderCredential(
        AGY_PROVIDER_ID,
        "request",
        AGY_ACCESS_TOKEN_MIN_VALIDITY_MS,
      );
    }
    if (credential?.type !== "oauth") return { status: "unauthenticated" };
    if (credential.expires <= Date.now() + AGY_ACCESS_TOKEN_MIN_VALIDITY_MS)
      throw new ProviderAuthRequestError(
        "agy: renewed access token expires too soon; run adm login agy",
      );
    log("info", "agy_access_token_issued", {
      expires: new Date(credential.expires).toISOString(),
    });
    return {
      status: "ok",
      token: {
        accessToken: credential.access as string,
        expires: credential.expires as number,
      },
    };
  }

  function publish(operation: LoginOperation, value: unknown) {
    const waiter = operation.waiters.shift();
    if (waiter) waiter(value);
    else operation.events.push(value);
  }

  function next(
    operation: LoginOperation,
    response: ServerResponse,
  ): Promise<unknown | undefined> {
    const queued = operation.events.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const finish = (value: unknown | undefined) => {
        response.off("close", closed);
        resolve(value);
      };
      const closed = () => {
        const index = operation.waiters.indexOf(finish);
        if (index >= 0) operation.waiters.splice(index, 1);
        finish(undefined);
      };
      operation.waiters.push(finish);
      response.once("close", closed);
    });
  }

  function credentialNeedsRefresh(
    credential:
      | {
          type?: string;
          expires?: number;
        }
      | undefined,
  ) {
    return (
      credential?.type === "oauth" &&
      typeof credential.expires === "number" &&
      Date.now() + PI_OAUTH_REFRESH_WINDOW_MS >= credential.expires
    );
  }

  async function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(message)),
            catalogProviderTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function catalogProvider(
    id: string,
    refreshFirst: boolean,
  ): Promise<[string, SharedProviderCatalog[string]]> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      catalogProviderTimeoutMs,
    );
    try {
      if (refreshFirst) {
        const pending = refreshProviderCredential(
          id,
          "request",
          undefined,
          controller.signal,
        );
        try {
          await bounded(pending, `${id}: token refresh timed out`);
        } catch (error) {
          // Stop waiting. A refresh that ignores abort still holds Pi's
          // credential lock; it must not keep shutdown waiting too.
          if (providerRefreshesInFlight.get(id) === pending)
            providerRefreshesInFlight.delete(id);
          throw error;
        }
      }
      const [models, allModels, auth] = await bounded(
        Promise.all([
          runtime.getAvailable(id),
          runtime.getAllAvailable(id),
          runtime.checkAuth(id),
        ]),
        `${id}: catalog timed out`,
      );
      return [
        id,
        {
          ...(auth ? { auth } : {}),
          models: models.map((model: { id: string }) => model.id),
          allModels: allModels.map((model: { id: string }) => model.id),
        },
      ];
    } catch (error) {
      const cause = providerAuthCauseChain(error);
      const message =
        error instanceof ProviderRefreshError
          ? error.message
          : `${id}: catalog failed (${cause.at(-1) ?? "unknown error"})`;
      log("error", "catalog_failed", {
        provider: id,
        operation: "catalog",
        message,
        cause,
      });
      return [id, { error: message, models: [], allModels: [] }];
    } finally {
      clearTimeout(timeout);
    }
  }

  async function sharedProviderCatalog(): Promise<SharedProviderCatalog> {
    // Workspaces never see the agy login in their provider catalog.
    const providers = runtime
      .getProviders()
      .filter((provider: { id: string }) => provider.id !== AGY_PROVIDER_ID);
    const stored = new Map<string, { type?: string; expires?: number }>();
    const catalog: SharedProviderCatalog = {};
    for (const provider of providers) {
      try {
        stored.set(provider.id, await readStoredCredential(provider.id));
      } catch (error) {
        const cause = providerAuthCauseChain(error);
        const message = `${provider.id}: catalog failed (${providerAuthRootCause(error)})`;
        log("error", "catalog_failed", {
          provider: provider.id,
          operation: "catalog",
          message,
          cause,
        });
        catalog[provider.id] = { error: message, models: [], allModels: [] };
      }
    }
    const refreshing: string[] = [];
    const ready: string[] = [];
    for (const provider of providers) {
      if (catalog[provider.id]) continue;
      (credentialNeedsRefresh(stored.get(provider.id))
        ? refreshing
        : ready
      ).push(provider.id);
    }
    // Ready providers finish before any refresh takes the credential lock.
    for (const [id, entry] of await Promise.all(
      ready.map((id) => catalogProvider(id, false)),
    ))
      catalog[id] = entry;
    for (const [id, entry] of await Promise.all(
      refreshing.map((id) => catalogProvider(id, true)),
    ))
      catalog[id] = entry;
    return catalog;
  }

  async function answerResolved(c: AppContext, provider: string) {
    if (provider === AGY_PROVIDER_ID)
      return answer(c, 403, {
        error: {
          code: "PROVIDER_AUTH_FORBIDDEN",
          message: "Provider agy is not available to workspaces",
        },
      });
    const resolved = await resolveSharedProviderAuth(provider);
    return resolved
      ? answer(c, 200, resolved)
      : answer(c, 401, {
          error: {
            code: "PROVIDER_AUTH_REQUIRED",
            message: `Provider ${provider} is not authenticated`,
          },
        });
  }

  /** The body's `provider`, or undefined when it names none. */
  async function namedProvider(c: AppContext) {
    const { provider } = await body(c.env.incoming);
    return typeof provider === "string" && provider ? provider : undefined;
  }
  const providerRequired = (c: AppContext) =>
    answer(c, 400, {
      error: { code: "INVALID_REQUEST", message: "provider is required" },
    });

  const app = createApp();
  app.use(async (c, next) => {
    if (!ownerGuard || (await ownerGuard())) return next();
    log("warn", "fence_rejected", {
      method: c.env.incoming.method,
      path: c.req.path,
    });
    return answer(c, 503, { status: "unavailable" });
  });
  app.get("/health", (c) => answer(c, 200, { status: "ok" }));
  for (const area of [agentsFile, github, infisical, connectors])
    app.route("/", area.routes);
  app.post("/v1/runtime/claude/credentials", async (c) =>
    answer(c, 200, await claudePodCredentials()),
  );
  app.post("/v1/agy/access-token", async (c) => {
    const value = await optionalBody(c.env.incoming);
    let refusedSha256: string | undefined;
    if (value.refusedSha256 !== undefined) {
      if (!isHexSha256(value.refusedSha256))
        return answer(c, 400, {
          error: {
            code: "INVALID_REQUEST",
            message: "refusedSha256 must be a 64-character hex SHA-256",
          },
        });
      refusedSha256 = value.refusedSha256;
    }
    let result: Awaited<ReturnType<typeof agyAccessToken>>;
    try {
      result = await agyAccessToken(refusedSha256);
    } catch (error) {
      if (error instanceof ProviderRefreshError && error.kind === "permanent")
        return answer(c, 401, {
          error: {
            code: "PROVIDER_AUTH_REQUIRED",
            message: error.message,
          },
        });
      throw error;
    }
    if (result.status === "unauthenticated")
      return answer(c, 401, {
        error: {
          code: "PROVIDER_AUTH_REQUIRED",
          message:
            "Google Antigravity is not logged in to this installation: run adm login agy",
        },
      });
    if (result.status === "cooldown")
      return answer(c, 503, {
        error: {
          code: "AGY_RENEWAL_COOLDOWN",
          message:
            "Google Antigravity access token was already renewed recently; try again shortly",
        },
      });
    return answer(c, 200, result.token);
  });
  // Providers that do not need a refresh finish before any refresh
  // takes the credential lock, and each call is bounded, so one hung
  // token refresh cannot drop the others (TASK-97).
  app.post("/v1/provider-auth/catalog", async (c) =>
    answer(c, 200, await sharedProviderCatalog()),
  );
  app.get("/v1/provider-auth/providers", async (c) => {
    const credentials = new Map(
      (await runtime.listCredentials()).map(({ providerId, type }: any) => [
        providerId,
        type,
      ]),
    );
    return answer(
      c,
      200,
      runtime.getProviders().map((provider: any) => {
        const expired = providerLoginsExpired.get(provider.id);
        const authenticated = credentials.get(provider.id) ?? null;
        return {
          provider: provider.id,
          name: provider.name,
          authTypes: [
            ...(provider.auth.apiKey?.login ? ["api_key"] : []),
            ...(provider.auth.oauth ? ["oauth"] : []),
          ],
          authenticated,
          // login_expired: the token endpoint rejected the stored
          // refresh token; `cause` says why (TASK-109).
          status: expired
            ? "login_expired"
            : authenticated
              ? "authenticated"
              : "unauthenticated",
          ...(expired ? { cause: expired.cause } : {}),
        };
      }),
    );
  });
  app.get("/v1/provider-auth/resolve/:provider", (c) =>
    answerResolved(c, lastSegment(c)),
  );
  app.post("/v1/provider-auth/resolve", async (c) => {
    const provider = await namedProvider(c);
    return provider ? answerResolved(c, provider) : providerRequired(c);
  });
  app.post("/v1/provider-auth/logout", async (c) => {
    const provider = await namedProvider(c);
    if (!provider) return providerRequired(c);
    await runtime.logout(provider);
    cancelProviderCredentialRefresh(provider);
    providerRefreshAttempts.delete(provider);
    providerLoginsExpired.delete(provider);
    if (provider === AGY_PROVIDER_ID) lastForcedAgyRenewalAt = undefined;
    log("info", "logout", { provider });
    return answer(c, 200, {});
  });
  app.post("/v1/provider-auth/login", async (c) => {
    const value = await body(c.env.incoming);
    if (
      typeof value.provider !== "string" ||
      !value.provider ||
      (value.type !== "api_key" && value.type !== "oauth")
    )
      return answer(c, 400, {
        error: {
          code: "INVALID_REQUEST",
          message: "provider and a supported auth type are required",
        },
      });
    const id = randomUUID();
    const operation: LoginOperation = {
      controller: new AbortController(),
      events: [],
      waiters: [],
      prompts: new Map(),
    };
    operations.set(id, operation);
    const provider = value.provider;
    const loginStartedAt = Date.now();
    log("info", "login_started", { provider, type: value.type });
    void runtime
      .login(value.provider, value.type, {
        signal: operation.controller.signal,
        prompt: async (prompt: AuthPrompt) => {
          const promptId = randomUUID();
          return new Promise<string>((resolve, reject) => {
            operation.prompts.set(promptId, resolve);
            const aborted = () => {
              operation.prompts.delete(promptId);
              reject(new Error("login cancelled"));
            };
            operation.controller.signal.addEventListener("abort", aborted, {
              once: true,
            });
            publish(operation, {
              type: "prompt",
              promptId,
              prompt: cleanPrompt(prompt),
            });
          });
        },
        notify: (event: AuthEvent) => publish(operation, event),
      })
      .then(
        async () => {
          await chmod(authPath, 0o600);
          log("info", "login_succeeded", {
            provider,
            type: value.type,
            durationMs: Date.now() - loginStartedAt,
          });
          providerLoginsExpired.delete(provider);
          if (provider === AGY_PROVIDER_ID) lastForcedAgyRenewalAt = undefined;
          pushLoginToClaudeWorkspaces(provider);
          await scheduleProviderCredentialRefresh(provider);
          publish(operation, { type: "complete" });
        },
        (error: unknown) => {
          log("error", "login_failed", {
            provider,
            type: value.type,
            durationMs: Date.now() - loginStartedAt,
            cause: providerAuthCauseChain(error),
          });
          publish(operation, {
            type: "error",
            message: `${provider}: login failed (${providerAuthRootCause(error)})`,
          });
        },
      );
    return answer(c, 202, { operationId: id });
  });
  const operationPath = "/v1/provider-auth/login/:id{[0-9a-f-]+}";
  for (const path of [
    operationPath,
    `${operationPath}/events`,
    `${operationPath}/reply`,
  ])
    app.use(path, async (c, next) => {
      if (operations.has(c.req.param("id")!)) return next();
      return answer(c, 404, {
        error: {
          code: "LOGIN_NOT_FOUND",
          message: "login operation not found",
        },
      });
    });
  app.delete(operationPath, (c) => {
    const id = c.req.param("id");
    const operation = operations.get(id)!;
    operation.controller.abort();
    operation.prompts.clear();
    for (const waiter of operation.waiters.splice(0)) waiter(undefined);
    operations.delete(id);
    return answer(c, 200, {});
  });
  app.post(`${operationPath}/reply`, async (c) => {
    const operation = operations.get(c.req.param("id"))!;
    const value = await body(c.env.incoming);
    if (typeof value.value !== "string" || typeof value.promptId !== "string")
      return answer(c, 400, {
        error: {
          code: "INVALID_REQUEST",
          message: "promptId and value are required",
        },
      });
    const resolve = operation.prompts.get(value.promptId);
    if (!resolve)
      return answer(c, 409, {
        error: {
          code: "PROMPT_NOT_PENDING",
          message: "prompt is no longer pending",
        },
      });
    operation.prompts.delete(value.promptId);
    resolve(value.value);
    return answer(c, 200, {});
  });
  app.get(`${operationPath}/events`, async (c) => {
    const id = c.req.param("id");
    const event = await next(operations.get(id)!, c.env.outgoing);
    if (event === undefined) return RESPONSE_ALREADY_SENT;
    const value = event as { type?: string };
    const terminal = value.type === "complete" || value.type === "error";
    if (terminal) operations.delete(id);
    return answer(c, 200, { event: value, done: terminal });
  });
  app.notFound((c) =>
    answer(c, 404, {
      error: { code: "NOT_FOUND", message: "provider auth route not found" },
    }),
  );
  const server = createServer(
    serveApp(app, (error, { incoming: request }) => {
      const path = request.url!.split("?")[0]!;
      const cause = providerAuthCauseChain(error);
      const status = error instanceof BodyTooLargeError ? 413 : 400;
      log("error", "request_failed", {
        method: request.method,
        path,
        status,
        cause,
      });
      return Response.json(
        {
          error: {
            code: "PROVIDER_AUTH_ERROR",
            message:
              error instanceof ProviderAuthRequestError
                ? error.message
                : `provider-auth: ${request.method} ${path} failed (${cause.join(": ")})`,
          },
        },
        { status },
      );
    }),
  );
  const removedAgyHomes = await removeStaleAgyHomes(
    authDirectory,
    ownerGuard ?? (async () => true),
  );
  if (removedAgyHomes > 0)
    log("info", "agy_stale_homes_removed", { count: removedAgyHomes });
  await scheduleStoredProviderCredentialRefreshes();
  return {
    server,
    /** `reason` is what an aborted login reports; ADM-195 re-arm passes the fence. */
    close: async (reason?: Error) => {
      refreshSchedulingClosed = true;
      for (const providerId of [...providerRefreshTimers.keys()])
        cancelProviderCredentialRefresh(providerId);
      // The next owner's authority waits for this one to close.
      agyClosing.abort();
      await Promise.allSettled(providerRefreshesInFlight.values());
      for (const operation of operations.values())
        operation.controller.abort(reason);
      await Promise.allSettled(agyCleanups);
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      await agentsFile.close();
      await github.close();
      await infisical.close();
      await connectors.close();
      await credentialStore.close();
    },
  };
}
