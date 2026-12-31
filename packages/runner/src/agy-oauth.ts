// Google Antigravity (`agy`) login and renewal for provider-auth (ADM-393).
// Runs the unmodified `agy` binary in a private 0700 HOME directory with a
// minimal environment; never calls Google directly, never logs tokens or
// pasted codes, and never passes agy's output on except the sign-in URL.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { OAuthAuth, ProviderAuthInteraction } from "@earendil-works/pi-ai";

export const AGY_PROVIDER_ID = "agy";
export const AGY_PROVIDER_NAME = "Google Antigravity";
export const AGY_ACCESS_TOKEN_MIN_VALIDITY_MS = 10 * 60 * 1000;
export const AGY_FORCED_RENEWAL_COOLDOWN_MS = 60_000;
export const AGY_HOME_PREFIX = "agy-home-";

const AGY_DEFAULT_REFRESH_TIMEOUT_MS = 60_000;
const AGY_KILL_GRACE_MS = 2_000;
const AGY_TOKEN_DIR_REL = [".gemini", "antigravity-cli"] as const;
const AGY_TOKEN_FILE = "antigravity-oauth-token-unified";
const AGY_SESSION_FILE = "antigravity-oauth-token-unified-session";
const AGY_PAST_EXPIRY = "2000-01-01T00:00:00Z";

const AGY_PASSTHROUGH_ENV = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

/** Marks a renewal failure whose stderr indicated a revoked/rejected token. */
export class AgyPermanentRefreshError extends Error {}

type AgyTokenFile = Record<string, unknown> & {
  token: Record<string, unknown> & {
    access_token: string;
    refresh_token: string;
    expiry: string;
  };
};

type AgyCredential = {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  agyTokenFile?: unknown;
};

type ExitResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agyEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  for (const name of AGY_PASSTHROUGH_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function tokenFilePath(home: string) {
  return join(home, ...AGY_TOKEN_DIR_REL, AGY_TOKEN_FILE);
}

function sessionFilePath(home: string) {
  return join(home, ...AGY_TOKEN_DIR_REL, AGY_SESSION_FILE);
}

function watchExit(child: ChildProcess): Promise<ExitResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: ExitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.once("error", (error) => done({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => done({ code, signal }));
  });
}

function stopChild(
  child: ChildProcess,
  exited: Promise<ExitResult>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return exited.then(() => {});
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  try {
    child.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  const forceKill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }, AGY_KILL_GRACE_MS);
  forceKill.unref();
  return exited.then(() => {}).finally(() => clearTimeout(forceKill));
}

function formatAgyExitError(
  subcommand: "login" | "usage",
  result: ExitResult,
  permanent: boolean,
): Error {
  let summary: string;
  if (result.error) {
    const errCode = (result.error as NodeJS.ErrnoException).code;
    summary = `could not start agy ${subcommand}${errCode ? ` (${errCode})` : ""}`;
  } else if (result.code !== null) {
    summary = `agy ${subcommand} exited with code ${result.code}`;
  } else if (result.signal) {
    summary = `agy ${subcommand} ended with signal ${result.signal}`;
  } else {
    summary = `agy ${subcommand} failed`;
  }
  if (permanent) return new AgyPermanentRefreshError(summary);
  return new Error(`${summary}; run adm login agy`);
}

async function readAgyTokenFile(
  home: string,
  subcommand: "login" | "usage",
): Promise<AgyCredential & { agyTokenFile: AgyTokenFile }> {
  let raw: string;
  try {
    raw = await readFile(tokenFilePath(home), "utf8");
  } catch {
    throw new Error(
      `agy ${subcommand} did not write the login file; run adm login agy`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never quote JSON.parse's error: it can contain a snippet of the file.
    throw new Error(
      `agy ${subcommand} wrote an unreadable login file; run adm login agy`,
    );
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.token))
    throw new Error(
      `agy ${subcommand} wrote an invalid login file; run adm login agy`,
    );
  const { access_token, refresh_token, expiry } = parsed.token;
  const expires = typeof expiry === "string" ? Date.parse(expiry) : Number.NaN;
  if (
    typeof access_token !== "string" ||
    !access_token ||
    typeof refresh_token !== "string" ||
    !refresh_token ||
    !Number.isFinite(expires)
  )
    throw new Error(
      `agy ${subcommand} wrote an incomplete login file; run adm login agy`,
    );
  return {
    type: "oauth",
    access: access_token,
    refresh: refresh_token,
    expires,
    agyTokenFile: parsed as AgyTokenFile,
  };
}

const HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

export function isHexSha256(value: unknown): value is string {
  return typeof value === "string" && HEX_SHA256.test(value);
}

export function matchesAccessTokenSha256(token: string, hex: string): boolean {
  const actual = createHash("sha256").update(token, "utf8").digest();
  const expected = Buffer.from(hex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Deletes leftover `agy-home-*` folders from a previous crash, only while this
 * provider-auth holds the owner fence so a non-owner cannot remove a running
 * renewal's HOME.
 */
export async function removeStaleAgyHomes(
  homeParent: string,
  canRemove: () => Promise<boolean>,
): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(homeParent);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const stale = entries.filter((name) => name.startsWith(AGY_HOME_PREFIX));
  if (stale.length === 0) return 0;
  const holdsFence = async () => {
    try {
      return await canRemove();
    } catch {
      return false;
    }
  };
  let removed = 0;
  for (const name of stale) {
    if (!(await holdsFence())) break;
    await rm(join(homeParent, name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

async function withTempAgyHome<T>(
  homeParent: string,
  trackCleanup: (cleanup: Promise<void>) => void,
  fn: (home: string) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(join(homeParent, AGY_HOME_PREFIX));
  await chmod(home, 0o700);
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  trackCleanup(done);
  try {
    return await fn(home);
  } finally {
    try {
      await rm(home, { recursive: true, force: true });
    } finally {
      finish();
    }
  }
}

export function createAgyOAuth({
  homeParent,
  agyBin = "agy",
  refreshTimeoutMs = AGY_DEFAULT_REFRESH_TIMEOUT_MS,
  permanentFailurePattern,
  trackCleanup,
  closing,
}: {
  homeParent: string;
  agyBin?: string;
  refreshTimeoutMs?: number;
  permanentFailurePattern: RegExp;
  trackCleanup: (cleanup: Promise<void>) => void;
  /** Aborted when provider-auth closes: ends a running renewal at once. */
  closing?: AbortSignal;
}): OAuthAuth {
  return {
    name: AGY_PROVIDER_NAME,
    isSubscription: true,
    login: (interaction: ProviderAuthInteraction) =>
      withTempAgyHome(homeParent, trackCleanup, async (home) => {
        if (interaction.signal.aborted) throw new Error("agy login cancelled");
        const child = spawn(agyBin, ["login", "--no-browser"], {
          env: agyEnv(home),
          stdio: ["pipe", "pipe", "ignore"],
        });
        child.stdin.on("error", () => {});
        const exited = watchExit(child);
        let aborted = false;
        const onAbort = () => {
          aborted = true;
          void stopChild(child, exited);
        };
        interaction.signal.addEventListener("abort", onAbort, { once: true });
        try {
          const url = await new Promise<string>((resolve, reject) => {
            let buffer = "";
            let settled = false;
            const finish = (fn: () => void) => {
              if (settled) return;
              settled = true;
              child.stdout.off("data", onData);
              interaction.signal.removeEventListener("abort", onSignalAbort);
              fn();
            };
            const onSignalAbort = () =>
              finish(() => reject(new Error("agy login cancelled")));
            const onData = (chunk: Buffer) => {
              buffer = (buffer + chunk.toString("utf8")).slice(-16_384);
              const lines = buffer.split(/\r?\n/);
              buffer = lines.pop() ?? "";
              for (const line of lines) {
                const trimmed = line.trim();
                if (/^https:\/\/\S+$/.test(trimmed)) {
                  buffer = "";
                  finish(() => resolve(trimmed));
                  return;
                }
              }
            };
            child.stdout.on("data", onData);
            interaction.signal.addEventListener("abort", onSignalAbort, {
              once: true,
            });
            void exited.then((result) => {
              if (settled) return;
              const trimmed = buffer.trim();
              buffer = "";
              if (
                !aborted &&
                !result.error &&
                result.code === 0 &&
                /^https:\/\/\S+$/.test(trimmed)
              ) {
                finish(() => resolve(trimmed));
                return;
              }
              finish(() =>
                reject(
                  aborted
                    ? new Error("agy login cancelled")
                    : formatAgyExitError("login", result, false),
                ),
              );
            });
          });
          // Discard any remaining stdout without buffering it in memory.
          child.stdout.resume();
          interaction.notify({ type: "auth_url", url });
          const code = await interaction.prompt({
            type: "manual_code",
            message:
              "Paste the authorization code (or full callback URL) and press Enter:",
          });
          if (aborted || interaction.signal.aborted)
            throw new Error("agy login cancelled");
          child.stdin.end(`${code.replace(/[\r\n]+/g, "")}\n`);
          const result = await exited;
          if (aborted || interaction.signal.aborted)
            throw new Error("agy login cancelled");
          if (result.error || result.code !== 0)
            throw formatAgyExitError("login", result, false);
          return await readAgyTokenFile(home, "login");
        } finally {
          interaction.signal.removeEventListener("abort", onAbort);
          await stopChild(child, exited);
        }
      }),
    // Ignores Pi's 15 s signal and uses agy's 60 s time limit instead.
    refresh: (credential) =>
      withTempAgyHome(homeParent, trackCleanup, async (home) => {
        const stored = credential as AgyCredential;
        const tokenDir = join(home, ...AGY_TOKEN_DIR_REL);
        await mkdir(tokenDir, { recursive: true, mode: 0o700 });
        await chmod(join(home, AGY_TOKEN_DIR_REL[0]), 0o700);
        await chmod(tokenDir, 0o700);
        const base = isPlainObject(stored.agyTokenFile)
          ? stored.agyTokenFile
          : {};
        const baseToken = isPlainObject(base.token) ? base.token : {};
        const seed = {
          ...base,
          token: {
            ...baseToken,
            access_token: stored.access,
            refresh_token: stored.refresh,
            token_type:
              typeof baseToken.token_type === "string"
                ? baseToken.token_type
                : "Bearer",
            expiry: AGY_PAST_EXPIRY,
          },
        };
        await writeFile(tokenFilePath(home), JSON.stringify(seed), {
          mode: 0o600,
        });
        await chmod(tokenFilePath(home), 0o600);
        await writeFile(sessionFilePath(home), "", { mode: 0o600 });
        await chmod(sessionFilePath(home), 0o600);

        if (closing?.aborted) throw new Error("provider-auth is closing");
        const child = spawn(agyBin, ["usage"], {
          env: agyEnv(home),
          stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = watchExit(child);
        // Only checks for a permanent rejection marker; output is never kept or logged.
        let tail = "";
        let permanent = false;
        const watch = (chunk: Buffer) => {
          if (permanent) return;
          tail = (tail + chunk.toString("utf8")).slice(-4096);
          if (permanentFailurePattern.test(tail)) {
            permanent = true;
            tail = "";
          }
        };
        child.stdout.on("data", watch);
        child.stderr.on("data", watch);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          void stopChild(child, exited);
        }, refreshTimeoutMs);
        timer.unref();
        const onClosing = () => void stopChild(child, exited);
        closing?.addEventListener("abort", onClosing, { once: true });
        try {
          const result = await exited;
          if (closing?.aborted) throw new Error("provider-auth is closing");
          if (timedOut)
            throw new Error(
              `agy usage timed out after ${Math.round(refreshTimeoutMs / 1000)} s; run adm login agy`,
            );
          if (result.error || result.code !== 0)
            throw formatAgyExitError("usage", result, permanent);
          const updated = await readAgyTokenFile(home, "usage");
          if (updated.access === stored.access)
            throw new Error(
              "agy usage did not renew the access token; run adm login agy",
            );
          return updated;
        } finally {
          clearTimeout(timer);
          closing?.removeEventListener("abort", onClosing);
          tail = "";
          await stopChild(child, exited);
        }
      }),
    // Workspaces never resolve agy; returning no token adds a second guard.
    toAuth: async () => ({}),
  };
}
