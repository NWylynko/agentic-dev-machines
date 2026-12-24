import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
  access,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { parseArgs } from "node:util";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { Workspace } from "./workspace.ts";
import { WorkspaceResources } from "./resources.ts";
import { reportActivity } from "./activity.ts";
import {
  failLifecycleAvailability,
  lifecycleAvailabilityError,
  lifecycleReconnects,
  onLifecycleReconnected,
  restoreLifecycleAvailability,
  suspendLifecycleAvailability,
  waitForLifecycleAvailability,
} from "./lifecycle-availability.ts";
import { botAgentManagementFromEnvironment } from "./bot-management.ts";
import {
  claudeAgentUnsupported,
  claudeAgentUnsupportedActions,
  claudeStateDirectory,
} from "./claude-agent.ts";
import { pullClaudeLogin, watchClaudeLogin } from "./claude-login.ts";
import { watchClaudeRestart } from "./claude-resume.ts";
import { connectorLifecycleFromEnvironment } from "./connectors.ts";
import {
  agentMessageInput,
  type AgentMessageAuthorization,
} from "./manager-messages.ts";
import { chatClears } from "./chat-clear.ts";
import {
  refuseNewScheduleWhileStopping,
  streamWorkspaceDrain,
} from "./drain.ts";
import { ApiError, workspaceIdPattern, type WorkspaceConfig } from "./types.ts";
import {
  attachEntriesPage,
  attachWindow,
  publicBotView,
} from "./attach-view.ts";
import type { Message } from "@earendil-works/pi-ai";
import {
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from "@earendil-works/chord/context";

const { values } = parseArgs({
  options: {
    host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "7432" },
    "state-dir": { type: "string", default: "./.adm/runner" },
    provider: { type: "string" },
    model: { type: "string" },
    "auth-path": { type: "string" },
    "token-file": { type: "string" },
    "workspace-config": { type: "string" },
    "lifecycle-url": { type: "string" },
    "pod-uid": { type: "string" },
    "after-lease-command": { type: "string" },
    "events-keepalive-ms": { type: "string", default: "15000" },
  },
});
const host = values.host!,
  port = Number(values.port),
  stateDirectory = values["state-dir"]!;
const tokenFile = values["token-file"];
// Event streams carry an SSE comment at this interval and declare it in the
// `x-adm-events-keepalive-ms` header, so a client can tell a silent half-open
// stream from an idle workspace.
const eventsKeepaliveMs = Number(values["events-keepalive-ms"]);
if (!Number.isSafeInteger(eventsKeepaliveMs) || eventsKeepaliveMs < 1)
  throw new Error("--events-keepalive-ms must be a positive integer");
const lifecycleUrl = values["lifecycle-url"] ?? process.env.ADM_LIFECYCLE_URL;
if (!["127.0.0.1", "::1", "localhost"].includes(host) && !lifecycleUrl)
  throw new Error(
    "Non-loopback runner binds require --lifecycle-url for authenticated authorization",
  );
if (lifecycleUrl && !tokenFile)
  throw new Error(
    "Lifecycle-authenticated runner requires --token-file for its projected Pod identity",
  );
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("Invalid port");
await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
const stateDirectoryInfo = await lstat(stateDirectory);
if (stateDirectoryInfo.isSymbolicLink() || !stateDirectoryInfo.isDirectory())
  throw new Error("Runner state path must be a real directory, not a symlink");
await chmod(stateDirectory, 0o700);
for (const directory of ["sessions", "tombstones"].map((name) =>
  join(stateDirectory, name),
)) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function atomicJson(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

const ownerPath = join(stateDirectory, "owner.json");
const ownerDatabasePath = join(stateDirectory, "owner.sqlite");
let ownerDatabase: DatabaseSync | undefined;
let runtimeLease:
  | {
      workspaceId: string;
      holder: string;
      fencingToken: number;
      expiresAt: number;
      /** A start still delivers the prompts that waited for it (ADM-68). */
      starting: boolean;
    }
  | undefined;
const startOver = new EventEmitter();
let runtimeLeaseError: Error | undefined;
let fenceShutdown: Promise<void> | undefined;
let leaseExpiryTimer: NodeJS.Timeout | undefined;
async function processStart(pid: number): Promise<string | undefined> {
  try {
    const record = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = record.lastIndexOf(")");
    if (close < 0) throw new Error(`Cannot identify process ${pid}`);
    const fields = record
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    const start = fields[19];
    if (!start) throw new Error(`Cannot identify process ${pid}`);
    return start;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function acquireOwner() {
  const ownProcessStart = await processStart(process.pid);
  if (!ownProcessStart)
    throw new Error("Runner ownership requires process identity from /proc");

  // This transaction is the ownership lock. Metadata can be restored or
  // replaced, but SQLite releases this kernel lock only when its owner exits.
  const lockFile = await open(
    ownerDatabasePath,
    fsConstants.O_CREAT | fsConstants.O_RDWR | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await lockFile.stat()).isFile())
      throw new Error("Runner ownership database must be a regular file");
    await lockFile.chmod(0o600);
  } catch (error) {
    await lockFile.close();
    throw error;
  }
  await lockFile.close();

  const database = new DatabaseSync(ownerDatabasePath);
  try {
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
  } catch (error) {
    database.close();
    const sqliteError = error as Error & { errcode?: number };
    if (
      sqliteError.errcode === 5 ||
      /database is locked|database is busy/i.test(sqliteError.message)
    )
      throw new Error("Another runner owns this state directory");
    throw error;
  }
  ownerDatabase = database;

  try {
    try {
      const previous = JSON.parse(await readFile(ownerPath, "utf8")) as {
        pid?: number;
        processStart?: string;
      };
      if (!Number.isSafeInteger(previous.pid))
        throw new Error(
          "Runner owner lock is invalid; refusing to risk a second writer",
        );
      if (typeof previous.processStart !== "string") {
        let stale = false;
        try {
          process.kill(previous.pid!, 0);
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code === "ESRCH") stale = true;
          else throw failure;
        }
        if (stale) await unlink(ownerPath);
        else
          throw new Error(
            "A legacy runner owner lock refers to a live process; refusing to risk a second writer",
          );
      } else {
        const currentStart = await processStart(previous.pid!);
        if (
          currentStart === undefined ||
          currentStart !== previous.processStart
        )
          await unlink(ownerPath);
        else throw new Error("Another runner owns this state directory");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await atomicJson(ownerPath, {
      pid: process.pid,
      processStart: ownProcessStart,
    });
  } catch (error) {
    ownerDatabase = undefined;
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }
}
await acquireOwner();
const registryPath = join(stateDirectory, "workspaces.json");
const configs = new Map<string, WorkspaceConfig>();
const botAgents = botAgentManagementFromEnvironment({
  lifecycleUrl,
  tokenFile: values["token-file"],
  runtimePort: process.env.ADM_RUNTIME_PORT,
});
try {
  for (const config of JSON.parse(
    await readFile(registryPath, "utf8"),
  ) as WorkspaceConfig[])
    configs.set(config.id, config);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const workspaces = new Map<string, Workspace>();
async function isDeleted(id: string) {
  try {
    await access(join(stateDirectory, "tombstones", `${id}.json`));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function assertActive(id: string, signal?: AbortSignal) {
  if (runtimeLeaseError)
    throw new ApiError(
      503,
      "RUNTIME_OWNERSHIP_LOST",
      runtimeLeaseError.message,
    );
  if (await isDeleted(id))
    throw new ApiError(
      410,
      "WORKSPACE_DELETED",
      "This workspace was deliberately deleted",
    );
  if (lifecycleUrl) {
    if (!runtimeLease || runtimeLease.workspaceId !== id)
      throw new ApiError(
        503,
        "RUNTIME_LEASE_MISSING",
        "Workspace runtime does not hold its lifecycle fence",
      );
    for (;;) {
      await waitForLifecycleAvailability(signal);
      try {
        const checked = await lifecycleRuntimeCall(
          id,
          "check",
          {
            holder: runtimeLease.holder,
            fencingToken: runtimeLease.fencingToken,
          },
          signal,
        );
        if (checked.valid !== true)
          throw new Error(
            "Lifecycle returned an invalid workspace lease check",
          );
        restoreLifecycleAvailability();
        return;
      } catch (error) {
        if (signal?.aborted) throw error;
        if (isLifecycleUnavailable(error)) {
          suspendLifecycleAvailability(error);
          continue;
        }
        const message = error instanceof Error ? error.message : String(error);
        // Shutdown drains admissions and Durable work, which may be waiting
        // on this check. Publish the fence loss now, then let the caller unwind.
        void fenceLost(error);
        throw new ApiError(503, "RUNTIME_OWNERSHIP_LOST", message);
      }
    }
  }
}
function isLifecycleUnavailable(error: unknown): boolean {
  return error instanceof ApiError
    ? error.status >= 500
    : error instanceof TypeError ||
        (error instanceof Error &&
          ["AbortError", "TimeoutError"].includes(error.name));
}
function scheduleLeaseExpiry(expiresAt: number) {
  if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer);
  const remaining = leaseExpiryDelay(expiresAt);
  if (remaining === undefined) {
    void fenceLost(
      new Error("Lifecycle returned an invalid workspace lease expiry"),
    );
    return;
  }
  leaseExpiryTimer = setTimeout(() => {
    void fenceLost(new Error("Workspace runtime lease expired"));
  }, remaining);
  leaseExpiryTimer.unref();
}
// The lifecycle issues 300 s leases (TASK-91), and maintenance windows extend
// them to at most 300 s. The bound allows 30 s of clock skew between the
// lifecycle's node and this one; anything later is not a lease it issued.
const RUNTIME_LEASE_MAX_DELAY_MS = 330_000;
function leaseExpiryDelay(expiresAt: number): number | undefined {
  if (!Number.isSafeInteger(expiresAt)) return undefined;
  const remaining = expiresAt * 1000 - Date.now();
  return remaining > 0 && remaining <= RUNTIME_LEASE_MAX_DELAY_MS
    ? remaining
    : undefined;
}
function fenceLost(error: unknown) {
  if (fenceShutdown) return fenceShutdown;
  runtimeLeaseError = error instanceof Error ? error : new Error(String(error));
  if (leaseExpiryTimer) clearTimeout(leaseExpiryTimer);
  failLifecycleAvailability(runtimeLeaseError);
  process.stderr.write(
    `FATAL workspace runtime lost its lifecycle fence: ${runtimeLeaseError.message}\n`,
  );
  fenceShutdown = (async () => {
    for (const workspace of workspaces.values()) {
      try {
        await workspace.close(true);
      } catch (closeError) {
        process.stderr.write(
          `FATAL failed to stop fenced workspace ${workspace.config.id}: ${String(closeError)}\n`,
        );
      }
    }
  })();
  return fenceShutdown;
}
async function lifecycleRuntimeCall(
  id: string,
  action: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (!lifecycleUrl || !tokenFile)
    throw new Error("Lifecycle runtime transport is not configured");
  const token = (await readFile(tokenFile, "utf8")).trim();
  if (!token) throw new Error("Projected workspace identity token is empty");
  let response: Response;
  try {
    response = await fetch(
      `${lifecycleUrl.replace(/\/$/, "")}/v1/workspaces/${encodeURIComponent(id)}/runtime/${action}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
          : AbortSignal.timeout(5_000),
      },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    const cause = (error as Error & { cause?: { code?: string } }).cause;
    throw new TypeError(
      `Workspace lifecycle ${action} request failed: ${(error as Error).message}${cause?.code ? ` (${cause.code})` : ""}`,
    );
  }
  const value = (await response.json().catch(() => ({}))) as {
    error?: { code?: string; message?: string };
    fencingToken?: number;
    holder?: string;
    expiresAt?: number;
    maintenanceId?: string | null;
    starting?: boolean;
    /** coding-agent-idle-stop (ADM-198); null when off or not for this one. */
    idleStopAfterSeconds?: number | null;
    /** bot-idle-clear (ADM-201); null when off or not a bot. */
    idleClearAfterSeconds?: number | null;
    /** The workspace's name now: adm rename changes it (ADM-86). */
    name?: string;
    /** The stop an idle-stop call began, if any. */
    operationId?: string | null;
    valid?: boolean;
    acknowledged?: boolean;
    reason?: string;
  };
  if (!response.ok)
    throw new ApiError(
      response.status,
      value.error?.code ?? "RUNTIME_FENCE_REJECTED",
      value.error?.message ?? `Workspace lifecycle rejected runtime ${action}`,
    );
  return value;
}
function runtimeAction(method: string, pathname: string): string {
  const endpoint = pathname.match(/^\/v1\/workspaces\/[^/]+(?:\/(.*))?$/)?.[1];
  if (endpoint && /^(resources|trust|extensions|tools)(\/|$)/.test(endpoint))
    return "resources";
  if (endpoint === "bash" || endpoint?.startsWith("bash/")) return "bash";
  if (endpoint === "agent-messages") return "message";
  if (method === "GET") return "read";
  if (method === "DELETE") return "delete";
  if (method === "PUT" && endpoint === "model") return "model";
  if (method !== "POST") return "read";
  if (endpoint === "input") return "prompt";
  if (endpoint === "abort") return "abort";
  // Only the lifecycle itself may drain (ADM-68).
  if (endpoint === "drain" || endpoint === "agent-ready") return "lifecycle";
  if (endpoint === "resume" || endpoint === "retry") return "resume";
  if (endpoint === "goals") return "goal";
  if (endpoint === "loops" || endpoint === "wakeup") return "loop";
  if (endpoint === "queue/clear" || endpoint === "clear") return "prompt";
  return "read";
}
async function authorizeRuntimeRequest(
  request: IncomingMessage,
  pathname: string,
  signal?: AbortSignal,
) {
  const authorization = request.headers.authorization ?? "";
  if (lifecycleUrl) {
    const match = pathname.match(/^\/v1\/workspaces(?:\/([^/]+))?/);
    const id = match?.[1]
      ? decodeURIComponent(match[1])
      : [...configs.keys()][0];
    if (!id)
      throw new ApiError(
        401,
        "UNAUTHORIZED",
        "Workspace runtime identity is unavailable",
      );
    for (;;) {
      await waitForLifecycleAvailability(signal);
      let response: Response;
      try {
        response = await fetch(
          `${lifecycleUrl.replace(/\/$/, "")}/v1/workspaces/${encodeURIComponent(id)}/runtime/authorize`,
          {
            method: "POST",
            headers: {
              authorization,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              action: runtimeAction(request.method ?? "GET", pathname),
            }),
            signal: signal
              ? AbortSignal.any([signal, AbortSignal.timeout(5_000)])
              : AbortSignal.timeout(5_000),
          },
        );
      } catch (error) {
        if (signal?.aborted) throw error;
        suspendLifecycleAvailability(error);
        continue;
      }
      if (!response.ok) {
        const value = (await response.json().catch(() => ({}))) as {
          error?: { code?: string; message?: string };
        };
        const failure = new ApiError(
          response.status,
          value.error?.code ?? "UNAUTHORIZED",
          value.error?.message ?? "Lifecycle rejected the workspace request",
        );
        if (response.status >= 500) {
          suspendLifecycleAvailability(failure);
          continue;
        }
        throw failure;
      }
      // An agent message's authorization names the speaking agent (TASK-140).
      return (await response.json()) as AgentMessageAuthorization;
    }
  }
  if (!tokenFile) return;
  let expected: Buffer;
  try {
    expected = Buffer.from((await readFile(tokenFile, "utf8")).trim());
  } catch (error) {
    throw new ApiError(
      503,
      "AUTH_UNAVAILABLE",
      `Runtime token unavailable: ${(error as Error).message}`,
    );
  }
  const supplied = authorization.startsWith("Bearer ")
    ? Buffer.from(authorization.slice(7))
    : Buffer.alloc(0);
  if (
    expected.length === 0 ||
    expected.length !== supplied.length ||
    !timingSafeEqual(expected, supplied)
  )
    throw new ApiError(
      401,
      "UNAUTHORIZED",
      "A valid workspace runtime bearer token is required",
    );
}
/**
 * A workspace with no agent (harness none, TASK-268) is never opened: no Pi
 * Durable state, connectors, browser or wakeups. The runner only holds its
 * lease and answers status; agent routes answer NO_AGENT.
 */
function hasNoAgent(id: string) {
  return configs.get(id)?.harness === "none";
}
function noAgentError() {
  return new ApiError(
    409,
    "NO_AGENT",
    "This workspace has no agent (harness none); use adm shell or adm exec",
  );
}
async function openWorkspace(
  config: WorkspaceConfig,
  passive = false,
  deferActivation = false,
) {
  const workspace = await Workspace.open(
    config,
    join(stateDirectory, "sessions", config.id),
    (signal) => assertActive(config.id, signal),
    values["auth-path"],
    botAgents,
    passive,
    deferActivation,
    values.provider,
    lifecycleUrl
      ? {
          wait: waitForLifecycleAvailability,
          suspend: suspendLifecycleAvailability,
        }
      : undefined,
    connectorLifecycleFromEnvironment({ lifecycleUrl, tokenFile }),
  );
  workspaces.set(config.id, workspace);
  // A turn its Pod's end cut off goes on by itself (ADM-180), before any
  // prompt: `input` carries it on first too.
  if (workspace.claudeCode && !passive)
    await watchClaudeRestart(workspace.claudeCode, (resume) =>
      serialized(async () => {
        await assertActive(config.id);
        await resume();
      }),
    );
  // A turn the shared login's renewal stopped goes on by itself (ADM-217),
  // unless a prompt that waited for this start comes first (ADM-68).
  if (workspace.claudeCode && !passive)
    await watchClaudeLogin(workspace.claudeCode, async (resume) => {
      if (runtimeLease?.starting) await once(startOver, "over");
      await serialized(async () => {
        await assertActive(config.id);
        await resume();
      });
    });
  return workspace;
}
if (values["workspace-config"]) {
  const workspaceConfig = JSON.parse(
    await readFile(values["workspace-config"], "utf8"),
  ) as WorkspaceConfig;
  const config = validateConfig(workspaceConfig.id, workspaceConfig);
  const previous = configs.get(config.id);
  // Identity is the workspace ID (the key), its role and its environment.
  // Everything else is the lifecycle's to change: adm update rewrites the
  // mounted config (an old bot gains localRoot and cwd), and the runner takes it.
  if (
    previous &&
    (previous.role !== config.role ||
      previous.environment !== config.environment)
  )
    throw new Error(
      `Mounted workspace configuration conflicts with persisted runtime identity: role ${previous.role}/${config.role}, environment ${previous.environment}/${config.environment}`,
    );
  const registration = {
    ...config,
    ...(previous
      ? previous.onboardingRequired
        ? { onboardingRequired: true }
        : {}
      : config.role === "bot"
        ? { onboardingRequired: true }
        : {}),
  };
  if (JSON.stringify(previous) !== JSON.stringify(registration)) {
    configs.set(config.id, registration);
    await atomicJson(registryPath, [...configs.values()]);
  }
}
const runtimeLeaseHolder = lifecycleUrl
  ? (values["pod-uid"] ?? process.env.ADM_POD_UID)
  : undefined;
if (lifecycleUrl) {
  if (configs.size !== 1)
    throw new Error(
      "A lifecycle-owned Pod runtime must open exactly one workspace",
    );
  if (!runtimeLeaseHolder || !/^[0-9a-f-]{36}$/i.test(runtimeLeaseHolder))
    throw new Error(
      "Lifecycle-owned Pod runtime requires its Kubernetes Pod UID",
    );
}
// The runtime serves health while it waits for its lease, but no workspace
// work until the lease is held and its workspaces are open.
let runtimeServing = false;
let runtimeLeaseWait: Error | undefined;
function runtimeStartingError() {
  return new ApiError(
    503,
    "RUNTIME_STARTING",
    runtimeLeaseWait
      ? `Workspace runtime is waiting for its lifecycle lease: ${runtimeLeaseWait.message}`
      : "Workspace runtime is starting",
  );
}
// The Pod's helpers that call the lifecycle as this Pod (git identity,
// Claude's boot) are refused until this runtime holds its lease, so the
// entrypoint hands them here instead of running them first. Not awaited: a
// slow helper must not hold up serving; a failure is logged, and the helper
// itself says what to run.
//
// A failure runs the command again once, when the lifecycle is next reachable
// after being unavailable (ADM-195): a boot that failed because the lifecycle
// was restarting comes back with it. If the lifecycle already came back while
// the command ran, it runs again at once. A success never runs again. No
// timer: a failure with no outage behind it waits for the next reconnect, or
// for a person (`adm NAME` starts Claude).
let afterLeaseRerunOnReconnect = false;
function runAfterLeaseCommand() {
  const command = values["after-lease-command"];
  if (!command) return;
  const reconnectsAtStart = lifecycleReconnects();
  // stdout carries the runner's ready line; the helper's output goes to stderr.
  const child = spawn(command, [], { stdio: ["ignore", 2, 2] });
  child.once("error", (error) =>
    process.stderr.write(
      `${JSON.stringify({ level: "error", event: "after_lease_command_failed", command, error: error.message })}\n`,
    ),
  );
  child.once("exit", (code, signal) => {
    if (code === 0) return;
    const reconnectedMeanwhile = lifecycleReconnects() !== reconnectsAtStart;
    process.stderr.write(
      `${JSON.stringify({
        level: "error",
        event: "after_lease_command_failed",
        command,
        code,
        signal,
        next: reconnectedMeanwhile
          ? "the lifecycle reconnected while it ran: running it again now"
          : "it runs again when the lifecycle reconnects",
      })}\n`,
    );
    if (stopping || runtimeLeaseError) return;
    if (reconnectedMeanwhile) runAfterLeaseCommand();
    else afterLeaseRerunOnReconnect = true;
  });
}
onLifecycleReconnected(() => {
  const rerun = afterLeaseRerunOnReconnect && !stopping && !runtimeLeaseError;
  afterLeaseRerunOnReconnect = false;
  process.stderr.write(
    `${JSON.stringify({ level: "info", event: "lifecycle_reconnected", afterLeaseRerun: rerun })}\n`,
  );
  if (rerun) runAfterLeaseCommand();
});
// A slow or unreachable lifecycle at startup is waited out, as renewal does,
// rather than exiting into Kubernetes restart backoff. Rejections still exit.
async function acquireStartupRuntimeLease() {
  const workspaceId = [...configs.keys()][0]!;
  const holder = runtimeLeaseHolder!;
  while (!stopping) {
    let acquired: Awaited<ReturnType<typeof lifecycleRuntimeCall>>;
    try {
      acquired = await lifecycleRuntimeCall(workspaceId, "lease", { holder });
    } catch (error) {
      if (!isLifecycleUnavailable(error)) throw error;
      runtimeLeaseWait = error as Error;
      process.stderr.write(
        `Waiting for workspace lifecycle lease: ${runtimeLeaseWait.message}\n`,
      );
      await sleep(1_000);
      continue;
    }
    if (
      acquired.holder !== holder ||
      !Number.isSafeInteger(acquired.fencingToken) ||
      acquired.fencingToken! < 1 ||
      leaseExpiryDelay(acquired.expiresAt!) === undefined
    )
      throw new Error("Lifecycle returned an invalid workspace runtime lease");
    runtimeLease = {
      workspaceId,
      holder,
      fencingToken: acquired.fencingToken!,
      expiresAt: acquired.expiresAt!,
      starting: acquired.starting === true,
    };
    runtimeLeaseWait = undefined;
    scheduleLeaseExpiry(runtimeLease.expiresAt);
    return;
  }
}
async function startRuntimeLeaseRenewal() {
  const { workspaceId, holder } = runtimeLease!;
  const agent = workspaces.get(workspaceId);
  const lookAtActivity =
    agent?.config.role === "coding" && !agent.passive
      ? await reportActivity(
          agent,
          (report) =>
            lifecycleRuntimeCall(workspaceId, "activity", {
              holder,
              fencingToken: runtimeLease!.fencingToken,
              ...report,
            }),
          isLifecycleUnavailable,
        )
      : undefined;
  let renewing = false;
  const renewal = setInterval(async () => {
    if (renewing || !runtimeLease || runtimeLeaseError) return;
    renewing = true;
    try {
      const renewed = await lifecycleRuntimeCall(workspaceId, "lease/renew", {
        holder,
        fencingToken: runtimeLease.fencingToken,
      });
      if (renewed.fencingToken !== runtimeLease.fencingToken)
        throw new Error("Lifecycle changed the active workspace fence");
      if (
        renewed.holder !== holder ||
        leaseExpiryDelay(renewed.expiresAt!) === undefined
      )
        throw new Error(
          "Lifecycle returned an invalid renewed workspace lease",
        );
      runtimeLease.expiresAt = renewed.expiresAt!;
      runtimeLease.starting = renewed.starting === true;
      if (!runtimeLease.starting) startOver.emit("over");
      scheduleLeaseExpiry(runtimeLease.expiresAt);
      if (renewed.maintenanceId) {
        const acknowledgement = await lifecycleRuntimeCall(
          workspaceId,
          "lease/ack",
          {
            holder,
            fencingToken: runtimeLease.fencingToken,
            maintenanceId: renewed.maintenanceId,
            expiresAt: renewed.expiresAt,
          },
        );
        // The window ended between this renew and the ack. The lifecycle
        // accepted the lease, so this is not a fencing event (TASK-93).
        if (acknowledgement.acknowledged === false)
          process.stderr.write(
            `Workspace maintenance window ${renewed.maintenanceId} ended before its acknowledgement (${acknowledgement.reason ?? "no reason given"}); the runtime lease is still held\n`,
          );
      }
      restoreLifecycleAvailability();
      // Not awaited: a slow look at the agent never holds up a renewal.
      const agent = workspaces.get(workspaceId);
      if (renewed.name) agent?.renamed(renewed.name);
      agent?.lookAgain();
      lookAtActivity?.();
      if (agent?.config.role === "bot") {
        const limit = renewed.idleClearAfterSeconds;
        void agent.idle.renewed(limit, () => clearIdleChat(agent, limit!));
        return;
      }
      if (agent?.config.role !== "coding") return;
      void agent.idle.renewed(renewed.idleStopAfterSeconds, async (seconds) => {
        const { operationId } = await lifecycleRuntimeCall(
          workspaceId,
          "idle-stop",
          {
            holder,
            fencingToken: runtimeLease!.fencingToken,
            idleSeconds: seconds,
          },
        );
        return !!operationId;
      });
    } catch (error) {
      // Only a rejection fences the runtime. An unreachable lifecycle leaves
      // the lease to run out on its own deadline (TASK-91).
      if (isLifecycleUnavailable(error)) {
        process.stderr.write(
          `Workspace lifecycle lease renewal failed, lifecycle unavailable; the lease is held until ${new Date(runtimeLease.expiresAt * 1000).toISOString()}: ${error instanceof ApiError ? `${error.status} ${error.code} ` : ""}${(error as Error).message}\n`,
        );
        suspendLifecycleAvailability(error);
      } else await fenceLost(error);
    } finally {
      renewing = false;
    }
  }, 10_000);
  renewal.unref();
}

function validateConfig(id: string, input: unknown): WorkspaceConfig {
  const config = input as WorkspaceConfig;
  if (
    input &&
    typeof input === "object" &&
    Object.hasOwn(input, "onboardingRequired")
  )
    throw new ApiError(
      400,
      "INVALID_WORKSPACE",
      "onboardingRequired is managed by the runner",
    );
  if (
    !config ||
    config.id !== id ||
    !["coding", "bot"].includes(config.role) ||
    !["local", "kubernetes", "pod"].includes(config.environment)
  )
    throw new ApiError(
      400,
      "INVALID_WORKSPACE",
      "id, role, and environment must be valid",
    );
  if (
    typeof config.name !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/.test(config.name)
  )
    throw new ApiError(
      400,
      "INVALID_NAME",
      "Use a short printable workspace name",
    );
  if (
    config.role === "bot" &&
    (config.environment === "kubernetes" ||
      config.namespace ||
      config.kubeconfig)
  )
    throw new ApiError(
      400,
      "BOT_ENVIRONMENT_FORBIDDEN",
      "Bots run in their own Pod, not in a Kubernetes namespace",
    );
  if (
    config.manager !== undefined &&
    (config.role !== "coding" ||
      typeof config.manager !== "string" ||
      !workspaceIdPattern.test(config.manager))
  )
    throw new ApiError(
      400,
      "INVALID_MANAGER",
      "manager must be a bot's immutable workspace ID on a coding workspace",
    );
  if (
    config.harness !== undefined &&
    (!["claude", "none"].includes(config.harness) || !config.localRoot)
  )
    throw new ApiError(
      400,
      "INVALID_HARNESS",
      "harness may only be claude or none, on a workspace with a localRoot",
    );
  if (
    config.harness === "none" &&
    (config.role !== "coding" || config.environment !== "pod")
  )
    throw new ApiError(
      400,
      "INVALID_HARNESS",
      "harness none is only for a coding workspace's Pod; a bot is an agent",
    );
  if (
    config.hiddenTools !== undefined &&
    (!Array.isArray(config.hiddenTools) ||
      !config.hiddenTools.every(
        (hidden) => typeof hidden === "string" && /^[^:]+:.+$/.test(hidden),
      ))
  )
    throw new ApiError(
      400,
      "INVALID_HIDDEN_TOOLS",
      "hiddenTools must be a list of CONNECTOR:TOOL",
    );
  if (Object.hasOwn(config, "mcpServers"))
    throw new ApiError(
      400,
      "MCP_SERVERS_REMOVED",
      "Per-workspace MCP servers are replaced by installation connectors; add one with adm mcp add NAME URL",
    );
  if (
    ["local", "pod"].includes(config.environment) &&
    (!config.localRoot || !isAbsolute(config.localRoot))
  )
    throw new ApiError(
      400,
      "INVALID_LOCAL_ROOT",
      "Local and pod workspaces require an explicit absolute localRoot",
    );
  if (config.role === "coding" && config.environment === "kubernetes") {
    if (
      !config.namespace ||
      config.namespace.length > 63 ||
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(config.namespace)
    )
      throw new ApiError(
        400,
        "INVALID_NAMESPACE",
        "Kubernetes coding workspaces require a valid namespace",
      );
    if (
      config.kubectl !== undefined &&
      (typeof config.kubectl !== "string" ||
        !/^[\w./@+-]+$/.test(config.kubectl))
    )
      throw new ApiError(
        400,
        "INVALID_KUBECTL",
        "kubectl must be a command name or path without spaces",
      );
    if (
      config.kubeconfig !== undefined &&
      (typeof config.kubeconfig !== "string" ||
        !config.kubeconfig ||
        config.kubeconfig.includes("\0") ||
        config.kubeconfig.split(":").some((path) => !path.startsWith("/")))
    )
      throw new ApiError(
        400,
        "INVALID_KUBECONFIG",
        "kubeconfig must be an absolute host-side path list without NUL bytes",
      );
    if (!config.kubeconfig)
      throw new ApiError(
        400,
        "KUBECONFIG_REQUIRED",
        "Kubernetes coding workspaces require a pinned host kubeconfig; create with --kubeconfig or rebind an existing workspace with adm reconnect NAME --kubeconfig PATHS",
      );
    if (
      config.remoteEnv !== undefined &&
      (typeof config.remoteEnv !== "string" ||
        !config.remoteEnv.startsWith("/") ||
        config.remoteEnv.split("/").includes("..") ||
        !/^\/(?:[\w.@+-]+\/)*[\w.@+-]+$/.test(config.remoteEnv))
    )
      throw new ApiError(
        400,
        "INVALID_REMOTE_ENV",
        "remoteEnv must be an absolute container path",
      );
    if (
      config.container !== undefined &&
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(config.container)
    )
      throw new ApiError(400, "INVALID_CONTAINER", "container name is invalid");
    if (
      config.cwd !== undefined &&
      (typeof config.cwd !== "string" ||
        !config.cwd.startsWith("/") ||
        config.cwd.includes("\0"))
    )
      throw new ApiError(
        400,
        "INVALID_CWD",
        "Kubernetes cwd must be an absolute path",
      );
  }
  if (
    config.model &&
    (typeof config.model.provider !== "string" ||
      typeof config.model.id !== "string")
  )
    throw new ApiError(400, "INVALID_MODEL", "Model requires provider and id");
  if (!config.model && values.provider && values.model)
    config.model = { provider: values.provider, id: values.model ?? "faux-1" };
  return config;
}
async function body(request: IncomingMessage, maxBytes = 1024 * 1024) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (Buffer.byteLength(text) > maxBytes)
      throw new ApiError(
        413,
        "BODY_TOO_LARGE",
        "Request body exceeds the route limit",
      );
  }
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError(400, "INVALID_JSON", "Request body must be JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ApiError(
      400,
      "INVALID_BODY",
      "Request body must be a JSON object",
    );
  return value as Record<string, unknown>;
}

function importedPiMessages(value: unknown): Message[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 1000)
    throw new ApiError(
      400,
      "INVALID_IMPORT",
      "Pi transcript import requires one to 1000 messages",
    );
  let totalBytes = 0;
  const availableToolCalls = new Set<string>();
  const messages = value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported message must be an object",
      );
    const message = item as Record<string, any>;
    if (!["user", "assistant", "toolResult"].includes(message.role))
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported messages must be Pi user, assistant, or tool-result messages",
      );
    if (
      message.role === "user" &&
      typeof message.content !== "string" &&
      (!Array.isArray(message.content) ||
        message.content.some(
          (part: any) =>
            !part ||
            typeof part !== "object" ||
            Array.isArray(part) ||
            (part.type === "text" && typeof part.text !== "string") ||
            !["text", "image"].includes(part.type),
        ))
    )
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported user content is invalid",
      );
    if (
      message.role !== "user" &&
      (!Array.isArray(message.content) ||
        (message.role === "assistant" &&
          (typeof message.api !== "string" ||
            typeof message.provider !== "string" ||
            typeof message.model !== "string" ||
            ![
              "pending",
              "stop",
              "length",
              "toolUse",
              "error",
              "aborted",
              "deferred",
            ].includes(message.stopReason) ||
            !message.usage ||
            typeof message.usage !== "object" ||
            ["input", "output", "cacheRead", "cacheWrite"].some(
              (field) =>
                !Number.isFinite(message.usage[field]) ||
                message.usage[field] < 0,
            ))) ||
        (message.role === "toolResult" &&
          (typeof message.toolCallId !== "string" ||
            !availableToolCalls.has(message.toolCallId) ||
            typeof message.toolName !== "string" ||
            typeof message.isError !== "boolean")))
    )
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported message metadata or content is invalid",
      );
    if (message.role === "toolResult")
      availableToolCalls.delete(message.toolCallId);
    if (
      message.timestamp !== undefined &&
      (!Number.isFinite(message.timestamp) ||
        typeof message.timestamp !== "number")
    )
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Message timestamp must be numeric",
      );
    for (const part of message.content) {
      if (typeof message.content === "string") break;
      if (!part || typeof part !== "object" || Array.isArray(part))
        throw new ApiError(
          400,
          "INVALID_IMPORT",
          "Message content part must be an object",
        );
      if (
        (part.type === "text" && typeof part.text !== "string") ||
        (part.type === "thinking" &&
          (message.role !== "assistant" ||
            typeof part.thinking !== "string")) ||
        (part.type === "toolCall" &&
          (message.role !== "assistant" ||
            typeof part.id !== "string" ||
            !part.id ||
            typeof part.name !== "string" ||
            !part.name ||
            !part.arguments ||
            typeof part.arguments !== "object" ||
            Array.isArray(part.arguments) ||
            availableToolCalls.has(part.id))) ||
        (part.type === "image" &&
          !["user", "assistant", "toolResult"].includes(message.role)) ||
        (message.role === "toolResult" &&
          !["text", "image"].includes(part.type)) ||
        !["text", "thinking", "toolCall", "image"].includes(part.type)
      )
        throw new ApiError(
          400,
          "INVALID_IMPORT",
          "Message content part is invalid for its role",
        );
      if (part.type === "toolCall") availableToolCalls.add(part.id);
      if (part.type === "image") {
        if (
          !["image/png", "image/jpeg", "image/webp"].includes(part.mimeType) ||
          typeof part.data !== "string" ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            part.data,
          )
        )
          throw new ApiError(
            400,
            "INVALID_IMPORT_IMAGE",
            "Imported image must use base64 PNG, JPEG, or WebP content",
          );
        const image = Buffer.from(part.data, "base64");
        const signatureMatches =
          (part.mimeType === "image/png" &&
            image
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
          (part.mimeType === "image/jpeg" &&
            image[0] === 255 &&
            image[1] === 216 &&
            image[2] === 255) ||
          (part.mimeType === "image/webp" &&
            image.toString("ascii", 0, 4) === "RIFF" &&
            image.toString("ascii", 8, 12) === "WEBP");
        if (
          !image.length ||
          image.length > 4 * 1024 * 1024 ||
          !signatureMatches
        )
          throw new ApiError(
            400,
            "INVALID_IMPORT_IMAGE",
            "Imported image is invalid or exceeds 4 MiB",
          );
      }
    }
    totalBytes += Buffer.byteLength(JSON.stringify(message));
    if (totalBytes > 8 * 1024 * 1024)
      throw new ApiError(
        413,
        "IMPORT_TOO_LARGE",
        "Imported message history exceeds 8 MiB",
      );
    return message as Message;
  });
  return messages;
}

function importedPiTree(value: unknown, selectedLeafId: unknown) {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 1000 ||
    typeof selectedLeafId !== "string"
  )
    throw new ApiError(
      400,
      "INVALID_IMPORT",
      "Pi tree import requires one to 1000 entries and a selected leaf",
    );
  const byId = new Map<
    string,
    { id: string; parentId: string | null; message: unknown }
  >();
  const roots = new Set<string>();
  const children = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported entry must be an object",
      );
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      !entry.id ||
      entry.id.length > 128 ||
      (entry.parentId !== null && typeof entry.parentId !== "string") ||
      byId.has(entry.id)
    )
      throw new ApiError(
        400,
        "INVALID_IMPORT",
        "Imported entry identity is invalid",
      );
    const parentId = entry.parentId as string | null;
    if (parentId === null) roots.add(entry.id);
    else {
      if (!byId.has(parentId))
        throw new ApiError(
          400,
          "INVALID_IMPORT",
          "Imported entry parent is missing or out of order",
        );
      children.add(parentId);
    }
    byId.set(entry.id, { id: entry.id, parentId, message: entry.message });
  }
  if (roots.size !== 1)
    throw new ApiError(
      400,
      "INVALID_IMPORT",
      "Imported branches must share one history root",
    );
  const leaves = [...byId.keys()].filter((id) => !children.has(id));
  if (!leaves.includes(selectedLeafId))
    throw new ApiError(
      400,
      "INVALID_IMPORT",
      "Selected imported leaf does not exist",
    );
  const branches = leaves.map((leafId) => {
    const path: { id: string; parentId: string | null; message: unknown }[] =
      [];
    let current:
      | { id: string; parentId: string | null; message: unknown }
      | undefined = byId.get(leafId);
    while (current) {
      path.push(current);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    path.reverse();
    const messages = importedPiMessages(path.map((entry) => entry.message));
    return {
      leafId,
      entries: path.map((entry, index) => ({
        ...entry,
        message: messages[index],
      })),
    };
  });
  return { branches, selectedLeafId };
}
/**
 * Whether Claude Code was ever started here (a Claude agent, or the removed
 * `adm claude`/`--claude`, which adm update now refuses to run past (TASK-255)):
 * image/adm-claude's `enabled` marker on the volume (TASK-240).
 */
async function claudeCodeEnabled(workspace: Workspace) {
  if (!workspace.config.localRoot) return false;
  try {
    await access(join(claudeStateDirectory(workspace.config), "enabled"));
    return true;
  } catch {
    return false;
  }
}

const secondsSince = (at: number) =>
  Math.max(0, Math.floor((Date.now() - at) / 1000));

async function runtimeStatusReport(workspace: Workspace) {
  const report = await runtimeActivityReport(workspace);
  // For `adm list`; what stops an agent for being idle is `idle` (ADM-263).
  const working = ["running", "waiting"].includes(report.activity.status);
  const { loops, wakeup } = await runtimeScheduleReport(workspace);
  const clears =
    workspace.config.role === "bot"
      ? (await chatClears(workspace.config)).slice(-3)
      : [];
  return {
    ...(workspace.config.role === "coding"
      ? { idle: workspace.idle.report() }
      : {}),
    ...(working
      ? {}
      : { idleSeconds: secondsSince(await workspace.lastWorkedAt()) }),
    ...report,
    ...((await claudeCodeEnabled(workspace)) ? { claudeCode: true } : {}),
    ...(wakeup ? { wakeup } : {}),
    ...(loops.length ? { loops } : {}),
    // The last times ADM emptied a bot's chat, for adm status (ADM-201).
    ...(clears.length
      ? {
          clears: clears.map(({ at, by, reason }) => ({
            at,
            by,
            ...(reason ? { reason } : {}),
          })),
        }
      : {}),
  };
}

/**
 * The armed or failed wakeup (ADM-192), for adm status: when, why and, once
 * failed, the error. Not its prompt, which can be 100k characters, and the
 * lifecycle reads at most 64 KiB of this report.
 */
async function runtimeScheduleReport(workspace: Workspace) {
  const { loops, wakeup } = await workspace.schedule();
  // By code point: a cut surrogate pair is JSON the lifecycle refuses.
  const cut = (text: string, length: number) =>
    [...text].slice(0, length).join("");
  return {
    wakeup: wakeup && {
      status: wakeup.status,
      at: wakeup.at,
      target: wakeup.target,
      reason: cut(wakeup.reason, 1000),
      // Due, but put off (ADM-201).
      ...(wakeup.waitingFor ? { waitingFor: wakeup.waitingFor } : {}),
      ...(wakeup.error ? { error: cut(wakeup.error, 2000) } : {}),
    },
    // Only loops that need a look (ADM-202): one waits, or its run failed.
    loops: loops
      .filter(
        (loop) => loop.status === "active" && (loop.waitingFor || loop.error),
      )
      .slice(0, 5)
      .map((loop) => ({
        id: loop.id,
        prompt: cut(loop.prompt, 200),
        ...(loop.waitingFor
          ? { waitingFor: cut(loop.waitingFor, 500) }
          : { error: cut(loop.error!, 500) }),
      })),
  };
}

async function runtimeActivityReport(workspace: Workspace) {
  // A Claude Code agent's activity is Claude's, not Pi's (TASK-141).
  if (workspace.claudeCode) {
    const claude = await workspace.claudeCode.status();
    return {
      activity: {
        status: claude.status,
        ...(claude.error ? { error: claude.error.slice(0, 2000) } : {}),
        // What a waiting Claude asks (TASK-161), for listAgents and adm status.
        ...(claude.pendingQuestions
          ? { pendingQuestions: claude.pendingQuestions }
          : {}),
        ...(claude.pendingQuestionsError
          ? { error: claude.pendingQuestionsError }
          : {}),
      },
    };
  }
  const status = await workspace.status();
  const selectedModel = await workspace.conversationSelectedModel();
  const activity = ["needs_model", "running", "error", "idle"].includes(
    status.status,
  )
    ? status.status
    : "unavailable";
  const error =
    typeof status.error === "string" ? status.error.slice(0, 2000) : undefined;
  return {
    activity: { status: activity, ...(error ? { error } : {}) },
    ...(selectedModel ? { selectedModel } : {}),
    ...(status.connectors.length
      ? {
          connectors: status.connectors.map(({ name, status, error }) => ({
            name,
            status,
            ...(error ? { error } : {}),
          })),
        }
      : {}),
    ...(status.browser
      ? {
          browser: {
            status: status.browser.status,
            ...(status.browser.error ? { error: status.browser.error } : {}),
          },
        }
      : {}),
    ...(status.agentsFile
      ? {
          agentsFile: {
            source: status.agentsFile.source,
            status: status.agentsFile.status,
            revision: status.agentsFile.revision,
            ...(status.agentsFile.error
              ? { error: status.agentsFile.error.slice(0, 2000) }
              : {}),
          },
        }
      : {}),
  };
}
/** `waitMs` of an input that waits for its turn (TASK-244): 1 ms to 1 h. */
function turnWaitMs(value: unknown) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 3_600_000
  )
    throw new ApiError(
      400,
      "INVALID_WAIT",
      "waitMs must be a whole number of milliseconds from 1 to 3600000",
    );
  return value;
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}
let mutation = Promise.resolve();
async function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutation.then(operation);
  mutation = result.then(
    () => {},
    () => {},
  );
  return result;
}

const idleClearsPutOff = new Map<string, string>();
/**
 * Empties the chat of a bot idle for `seconds` (ADM-201). False when it was
 * put off: the next lease renewal looks again.
 */
async function clearIdleChat(workspace: Workspace, seconds: number) {
  const { id } = workspace.config;
  return serialized(async () => {
    try {
      // Again, with every request that came before this one handled.
      if (await workspace.idle.notIdleFor(seconds)) return false;
      await assertActive(id);
      await workspace.clearChat("idle");
      idleClearsPutOff.delete(id);
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      // Once per reason, not on every renewal.
      if (idleClearsPutOff.get(id) !== reason) {
        idleClearsPutOff.set(id, reason);
        process.stderr.write(
          `${JSON.stringify({ level: "warn", event: "idle_clear_put_off", workspace: id, reason })}\n`,
        );
      }
      return false;
    }
  });
}

/**
 * Counts a request that may bring work until the returned function is called
 * (ADM-198). It counts from before its authorization, so the last look before
 * an idle stop sees every request authorized before that stop was admitted;
 * the lifecycle has a later one cancel the stop, or refuses it.
 */
function countWorkRequest(request: IncomingMessage, pathname: string) {
  const id = /^\/v1\/workspaces\/([^/]+)\/./.exec(pathname)?.[1];
  const workspace = id === undefined ? undefined : workspaces.get(id);
  if (
    !workspace ||
    request.method === "GET" ||
    // The look itself is one of these.
    runtimeAction(request.method!, pathname) === "lifecycle"
  )
    return () => {};
  const { workRequests } = workspace;
  workRequests.open++;
  workRequests.seen++;
  return () => {
    workRequests.open--;
    workspace.lastWorkAt = Date.now();
  };
}

const server = createServer(async (request, response) => {
  let workRequestDone = () => {};
  const requestController = new AbortController();
  const requestSignal = requestController.signal;
  request.once("aborted", () => requestController.abort());
  response.once("close", () => {
    if (!response.writableEnded) requestController.abort();
  });
  try {
    // An attached terminal reconnects as soon as shutdown ends its stream.
    // Refuse it and close its connection, which would otherwise hold the
    // stopping process open.
    if (stopping) {
      response.setHeader("connection", "close");
      throw new ApiError(503, "RUNNER_STOPPING", "The runner is shutting down");
    }
    if (request.headers.origin)
      throw new ApiError(
        403,
        "ORIGIN_FORBIDDEN",
        "Browser origins may not control the runner",
      );
    const url = new URL(request.url!, "http://127.0.0.1");
    if (url.pathname === "/health" && request.method === "GET") {
      if (runtimeLeaseError)
        return json(response, 503, {
          status: "error",
          error: runtimeLeaseError.message,
        });
      if (!runtimeServing)
        return json(response, 200, {
          status: "starting",
          version: "0.1.0",
          ...(runtimeLeaseWait ? { reason: runtimeLeaseWait.message } : {}),
        });
      if (lifecycleAvailabilityError() && !runtimeLeaseError)
        return json(response, 200, {
          status: "degraded",
          version: "0.1.0",
          reason: "lifecycle-unavailable",
          leaseExpiresAt: runtimeLease?.expiresAt,
        });
      return json(response, 200, { status: "ok", version: "0.1.0" });
    }
    // Readiness: /health stays the liveness probe, so waiting for a lease
    // keeps the Pod alive but out of service.
    if (url.pathname === "/ready" && request.method === "GET") {
      if (runtimeLeaseError)
        throw new ApiError(
          503,
          "RUNTIME_OWNERSHIP_LOST",
          runtimeLeaseError.message,
        );
      if (!runtimeServing) throw runtimeStartingError();
      return json(response, 200, { status: "ready" });
    }
    if (!runtimeServing) throw runtimeStartingError();
    // Runtime status (activity + selected model) is unauthenticated: the
    // workspace NetworkPolicy admits only the lifecycle and bots, and a token
    // mint plus lifecycle authorize round trip per Pod made `adm list` slow.
    const runtimeStatusId =
      request.method === "GET"
        ? /^\/v1\/workspaces\/([^/]+)\/runtime-status$/.exec(url.pathname)?.[1]
        : undefined;
    if (runtimeStatusId !== undefined) {
      if (hasNoAgent(runtimeStatusId))
        return json(response, 200, { activity: { status: "none" } });
      const workspace = workspaces.get(runtimeStatusId);
      if (!workspace)
        throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
      return json(response, 200, await runtimeStatusReport(workspace));
    }
    // The lifecycle's push after a Claude login refresh (ADM-217). Like
    // runtime-status, only the NetworkPolicy guards it: it carries nothing and
    // only makes this Pod fetch its own login again.
    const claudeLoginId =
      request.method === "POST"
        ? /^\/v1\/workspaces\/([^/]+)\/claude-login$/.exec(url.pathname)?.[1]
        : undefined;
    if (claudeLoginId !== undefined) {
      const claude = workspaces.get(claudeLoginId)?.claudeCode;
      if (!claude)
        throw new ApiError(
          404,
          "NOT_A_CLAUDE_AGENT",
          "No Claude Code agent with this workspace ID runs here",
        );
      await pullClaudeLogin(claude);
      return json(response, 200, { written: true });
    }
    workRequestDone = countWorkRequest(request, url.pathname);
    const authorization = await authorizeRuntimeRequest(
      request,
      url.pathname,
      requestSignal,
    );
    if (url.pathname === "/v1/workspaces" && request.method === "GET")
      return json(response, 200, {
        workspaces: await Promise.all(
          [...configs.values()].map(async (config) =>
            (await isDeleted(config.id))
              ? { ...config, status: "deleted" }
              : hasNoAgent(config.id)
                ? { ...config, status: "none" }
                : workspaces.get(config.id)!.status(),
          ),
        ),
      });
    const match =
      /^\/v1\/workspaces\/([^/]+)(?:\/(input|clear|agent-messages|agent-ready|drain|abort|events|entries|history|notes|goals|loops|wakeup|resume|retry|kubernetes-connection|model|models|branches|branch|tree|new|import|compact|reset|settings|queue\/clear|queue|tools|resources\/reload|resources|trust|extensions(?:\/.*)?|bash(?:\/[^/]+(?:\/events|\/abort)?)?))?$/.exec(
        url.pathname,
      );
    if (!match) throw new ApiError(404, "NOT_FOUND", "Unknown endpoint");
    let id: string;
    try {
      id = decodeURIComponent(match[1]!);
    } catch {
      throw new ApiError(
        400,
        "INVALID_ID",
        "Workspace ID must use valid URL encoding",
      );
    }
    const action = match[2];
    const extensionOperationRoute =
      /^extensions\/commands\/([^/]+)\/(events|ui|cancel)$/.exec(action ?? "");
    if (!workspaceIdPattern.test(id))
      throw new ApiError(400, "INVALID_ID", "Invalid immutable workspace ID");
    if (hasNoAgent(id)) throw noAgentError();
    // A message to this bot from an agent it manages (TASK-140) or another
    // bot (ADM-185): a follow-up turn after the current one, never a steer.
    if (action === "agent-messages" && request.method === "POST") {
      const data = await body(request);
      const workspace = workspaces.get(id);
      if (!workspace || workspace.config.role !== "bot")
        throw new ApiError(
          404,
          "WORKSPACE_NOT_FOUND",
          "Agent messages go to a bot workspace on this runner",
        );
      const { content, requestId } = agentMessageInput(authorization, data);
      // One harness per workspace (TASK-255): a Claude bot gets every
      // report typed into its Claude session, a Pi bot as a follow-up turn.
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        if (workspace.claudeCode) {
          return json(
            response,
            202,
            await workspace.claudeCode.message(content, requestId),
          );
        }
        return json(
          response,
          202,
          await workspace.input(content, requestId, "followUp"),
        );
      });
    }
    if (request.method === "POST" && action === "drain") {
      const data = await body(request);
      const workspace = workspaces.get(id);
      if (!workspace)
        throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
      return await streamWorkspaceDrain(
        workspace,
        data.force === true,
        response,
        // After any prompt that is being taken right now.
        typeof data.idleSeconds === "number"
          ? () =>
              serialized(async () =>
                workspace.idle.notIdleFor(data.idleSeconds as number),
              )
          : undefined,
      );
    }
    if (request.method === "POST" && action === "agent-ready") {
      await body(request);
      const workspace = workspaces.get(id);
      if (!workspace)
        throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
      return json(
        response,
        200,
        (await workspace.claudeCode?.whenReady()) ?? { status: "ready" },
      );
    }
    // A Claude Code agent (TASK-141/142): Claude in tmux answers status;
    // routes that would run Pi refuse.
    const claudeCode = workspaces.get(id)?.claudeCode;
    if (action === "notes" && !claudeCode)
      throw new ApiError(
        409,
        "NOT_A_CLAUDE_AGENT",
        "Workspace notes are for a Claude Code agent's hook; a Pi agent has them in its prompt",
      );
    // adm clear (ADM-201), for Claude and Pi bots alike.
    if (request.method === "POST" && action === "clear") {
      const { value } = await body(request);
      const workspace = workspaces.get(id);
      if (!workspace)
        throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
      // A Claude bot's own clearChat (ADM-211), in the middle of its turn.
      if (value !== undefined) {
        await assertActive(id, requestSignal);
        return json(response, 200, await workspace.askNewChat(value));
      }
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(response, 200, await workspace.clearChat("person"));
      });
    }
    if (claudeCode) {
      // A Claude bot keeps its wakeups (TASK-225), armed by its Claude
      // through the bot MCP server (target claude, checked below).
      // Its loops too (ADM-202).
      const botSchedule =
        (action === "wakeup" || action === "loops") &&
        claudeCode.config.role === "bot";
      if (action && claudeAgentUnsupportedActions.has(action) && !botSchedule)
        throw claudeAgentUnsupported(action);
      if (request.method === "GET" && !action)
        return json(response, 200, {
          id,
          name: claudeCode.config.name,
          harness: "claude",
          ...(await claudeCode.status()),
          promptCache: await claudeCode.promptCache(),
          // A Claude bot's own next check-in (TASK-225) and loops (ADM-202).
          ...(claudeCode.config.role === "bot"
            ? await workspaces
                .get(id)!
                .schedule()
                .then(({ loops, wakeup }) => ({ loops, wakeup }))
            : {}),
        });
      // The workspace notes Pi has as prompt sections, for Claude's
      // UserPromptSubmit hook (TASK-314, image/adm-claude-notes).
      if (request.method === "GET" && action === "notes")
        return json(response, 200, { notes: await claudeCode.notes() });
      if (request.method === "GET" && action === "history")
        return json(
          response,
          200,
          await claudeCode.history(historyPageQuery(url)),
        );
      if (request.method === "POST" && action === "input") {
        const data = await body(request);
        if (typeof data.message !== "string" || data.images !== undefined)
          throw new ApiError(
            400,
            "INVALID_MESSAGE",
            "A Claude Code agent takes text input only",
          );
        if (data.requestId !== undefined && typeof data.requestId !== "string")
          throw new ApiError(
            400,
            "INVALID_REQUEST_ID",
            "requestId must be a string",
          );
        const whenBusy = data.whenBusy ?? "steer";
        if (!["steer", "followUp", "reject"].includes(whenBusy as string))
          throw new ApiError(400, "INVALID_QUEUE_MODE", "Invalid whenBusy");
        const conversation = conversationChoice(data.conversation);
        const waitMs = turnWaitMs(data.waitMs);
        const { admitted, before, clearedSession } = await serialized(
          async () => {
            await assertActive(id, requestSignal);
            // After /clear the turn is everything in the new conversation.
            const before =
              waitMs !== undefined && conversation !== "clear"
                ? await claudeCode.historyLength()
                : 0;
            const { clearedSession, ...admitted } = await claudeCode.input(
              data.message as string,
              data.requestId as string | undefined,
              whenBusy as "steer" | "followUp" | "reject",
              conversation,
            );
            return { admitted, before, clearedSession };
          },
        );
        if (waitMs === undefined) return json(response, 202, admitted);
        return json(response, 200, {
          ...admitted,
          turn: await claudeCode.waitForTurn(before, waitMs, clearedSession),
        });
      }
      if (request.method === "POST" && action === "abort") {
        await body(request);
        return await serialized(async () => {
          await assertActive(id, requestSignal);
          return json(response, 200, {
            id,
            name: claudeCode.config.name,
            harness: "claude",
            ...(await claudeCode.abort()),
          });
        });
      }
    }
    if (action === "bash" && request.method === "POST") {
      const data = await body(request);
      if (
        typeof data.command !== "string" ||
        typeof data.requestId !== "string" ||
        (data.excludeFromContext !== undefined &&
          typeof data.excludeFromContext !== "boolean")
      )
        throw new ApiError(
          400,
          "INVALID_BASH",
          "Bash requires command, requestId, and an optional boolean excludeFromContext",
        );
      const workspace = workspaces.get(id);
      if (!workspace)
        throw new ApiError(
          404,
          "WORKSPACE_NOT_FOUND",
          "Workspace was not found",
        );
      return json(
        response,
        202,
        await workspace.startBash(
          data.command,
          data.requestId,
          data.excludeFromContext === true,
        ),
      );
    }
    const bashOperation = /^bash\/([^/]+)(?:\/(events|abort))?$/.exec(
      action ?? "",
    );
    if (bashOperation && bashOperation[1]) {
      const operationId = decodeURIComponent(bashOperation[1]);
      const workspace = workspaces.get(id);
      if (!workspace)
        throw new ApiError(
          404,
          "WORKSPACE_NOT_FOUND",
          "Workspace was not found",
        );
      if (bashOperation[2] === "abort" && request.method === "POST")
        return json(response, 200, await workspace.abortBash(operationId));
      if (bashOperation[2] === "events" && request.method === "GET") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        response.flushHeaders();
        let closed = false;
        let cursor = Number(url.searchParams.get("after") ?? 0);
        const sendChunk = (chunk: {
          operationId: string;
          sequence: number;
          text: string;
          stream: "stdout" | "stderr";
        }) => {
          if (
            chunk.operationId !== operationId ||
            chunk.sequence <= cursor ||
            closed
          )
            return;
          cursor = chunk.sequence;
          response.write(
            `id: ${cursor}\nevent: output\ndata: ${JSON.stringify(chunk)}\n\n`,
          );
        };
        const onOutput = (chunk: {
          operationId: string;
          text: string;
          stream: "stdout" | "stderr";
        }) => {
          sendChunk(chunk as typeof chunk & { sequence: number });
        };
        const waiting = new AbortController();
        workspace.events.on("bash", onOutput);
        response.once("close", () => {
          closed = true;
          waiting.abort();
          workspace.events.off("bash", onOutput);
        });
        const replay = await workspace.bashReplay(operationId, cursor);
        for (const chunk of replay.chunks) sendChunk(chunk);
        const result =
          replay.result ??
          (await workspace.waitForBash(operationId, waiting.signal));
        if (closed) return;
        closed = true;
        workspace.events.off("bash", onOutput);
        if (!result)
          throw new ApiError(
            404,
            "BASH_NOT_FOUND",
            "No bash operation with this ID ran in this conversation",
          );
        if (result.output && cursor === 0)
          response.write(
            `event: output\ndata: ${JSON.stringify({ operationId, text: result.output, stream: "stdout" })}\n\n`,
          );
        response.end(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
        return;
      }
    }
    if (request.method === "PUT" && !action) {
      const config = validateConfig(id, await body(request));
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        const previous = configs.get(id);
        if (
          previous &&
          [
            "role",
            "environment",
            "namespace",
            "localRoot",
            "kubeconfig",
            "harness",
          ].some(
            (key) =>
              previous[key as keyof WorkspaceConfig] !==
              config[key as keyof WorkspaceConfig],
          )
        )
          throw new ApiError(
            409,
            "IDENTITY_CONFLICT",
            "Workspace role, environment, and Kubernetes connection cannot change",
          );
        if (!previous) {
          const registration = {
            ...config,
            ...(config.role === "bot" ? { onboardingRequired: true } : {}),
          };
          configs.set(id, registration);
          try {
            await atomicJson(registryPath, [...configs.values()]);
            await openWorkspace(registration, false, true);
            await workspaces.get(id)!.activate();
          } catch (error) {
            const cleanupErrors: unknown[] = [];
            try {
              await workspaces.get(id)?.close(true);
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
            workspaces.delete(id);
            configs.delete(id);
            try {
              await atomicJson(registryPath, [...configs.values()]);
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
            if (cleanupErrors.length)
              throw new AggregateError(
                [error, ...cleanupErrors],
                "Workspace registration failed and rollback was incomplete",
              );
            throw error;
          }
        }
        return json(response, 200, await workspaces.get(id)!.status());
      });
    }
    const config = configs.get(id);
    if (!config) {
      await assertActive(id, requestSignal);
      throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
    }
    if (request.method === "DELETE" && !action) {
      return await serialized(async () => {
        await atomicJson(join(stateDirectory, "tombstones", `${id}.json`), {
          id,
          deletedAt: Date.now(),
        });
        const current = workspaces.get(id);
        if (current && !current.passive) {
          await current.close(true);
          workspaces.delete(id);
          await openWorkspace(config, true);
        }
        json(response, 200, { id, status: "deleted" });
      });
    }
    const workspace = workspaces.get(id);
    if (!workspace) {
      await assertActive(id, requestSignal);
      throw new ApiError(404, "WORKSPACE_NOT_FOUND", "Unknown workspace");
    }
    if (request.method === "PUT" && action === "kubernetes-connection") {
      const data = await body(request);
      if (
        typeof data.kubectl !== "string" ||
        !/^[\w./@+-]+$/.test(data.kubectl)
      )
        throw new ApiError(
          400,
          "INVALID_KUBECTL",
          "kubectl must be a command name or path without spaces",
        );
      if (
        typeof data.kubeconfig !== "string" ||
        !data.kubeconfig ||
        data.kubeconfig.includes("\0") ||
        data.kubeconfig.split(":").some((path) => !path.startsWith("/"))
      )
        throw new ApiError(
          400,
          "INVALID_KUBECONFIG",
          "kubeconfig must be an absolute host-side path list without NUL bytes",
        );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.rebindKubernetesConnection(
            data.kubectl as string,
            data.kubeconfig as string,
            async (config) => {
              const updated = [...configs.values()].map((entry) =>
                entry.id === id ? config : entry,
              );
              await atomicJson(registryPath, updated);
              configs.set(id, config);
            },
          ),
        );
      });
    }
    if (request.method === "GET" && action === "history") {
      const diagnostics = url.searchParams.get("diagnostics") === "true";
      const page = historyPageQuery(url);
      return json(
        response,
        200,
        "last" in page
          ? await workspace.newestHistory(page.last, diagnostics)
          : await workspace.history(page.after, page.limit, diagnostics),
      );
    }
    await assertActive(id, requestSignal);
    if (request.method === "GET" && action === "tools")
      return json(response, 200, await workspace.toolMetadata());
    if (request.method === "GET" && action === "branches")
      return json(response, 200, await workspace.branches());
    if (request.method === "POST" && action === "new") {
      await body(request);
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(response, 200, await workspace.newSession());
      });
    }
    if (request.method === "POST" && action === "import") {
      const data = await body(request, 9 * 1024 * 1024);
      const imported = importedPiTree(data.entries, data.selectedLeafId);
      let sourceSession: { id?: string; cwd?: string } | undefined;
      if (data.session !== undefined) {
        if (
          !data.session ||
          typeof data.session !== "object" ||
          Array.isArray(data.session)
        )
          throw new ApiError(
            400,
            "INVALID_IMPORT",
            "Pi session header must be an object",
          );
        const session = data.session as Record<string, unknown>;
        if (
          (session.id !== undefined &&
            (typeof session.id !== "string" || session.id.length > 128)) ||
          (session.cwd !== undefined &&
            (typeof session.cwd !== "string" || session.cwd.length > 4096))
        )
          throw new ApiError(
            400,
            "INVALID_IMPORT",
            "Pi session header fields are invalid",
          );
        sourceSession = {
          ...(typeof session.id === "string" ? { id: session.id } : {}),
          ...(typeof session.cwd === "string" ? { cwd: session.cwd } : {}),
        };
      }
      return await serialized(async () => {
        await assertActive(id);
        return json(
          response,
          201,
          await workspace.importMessages(
            imported.branches,
            imported.selectedLeafId,
            sourceSession,
          ),
        );
      });
    }
    if (request.method === "PUT" && action === "branch") {
      const data = await body(request);
      if (
        !Number.isSafeInteger(data.conversationId) ||
        (data.conversationId as number) < 1
      )
        throw new ApiError(
          400,
          "INVALID_CONVERSATION_ID",
          "conversationId must be a positive Durable conversation ID",
        );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.selectBranch(data.conversationId as number),
        );
      });
    }
    if (request.method === "GET" && action === "tree") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 200);
      if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000
      )
        throw new ApiError(
          400,
          "INVALID_CURSOR",
          "after must be nonnegative; limit must be 1..1000",
        );
      return json(
        response,
        200,
        await workspace.tree(
          after,
          limit,
          url.searchParams.get("diagnostics") === "true",
        ),
      );
    }
    if (request.method === "POST" && action === "tree") {
      const data = await body(request);
      if (!Number.isSafeInteger(data.entryId) || (data.entryId as number) < 1)
        throw new ApiError(
          400,
          "INVALID_ENTRY_ID",
          "entryId must be a positive Durable entry ID",
        );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.forkBranch(data.entryId as number),
        );
      });
    }
    if (request.method === "POST" && action === "compact") {
      const data = await body(request);
      if (
        data.instructions !== undefined &&
        typeof data.instructions !== "string"
      )
        throw new ApiError(
          400,
          "INVALID_COMPACTION_INSTRUCTIONS",
          "instructions must be text",
        );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          202,
          await workspace.compact(data.instructions as string | undefined),
        );
      });
    }
    if (request.method === "POST" && action === "reset") {
      const data = await body(request);
      if (data.handoff !== undefined && typeof data.handoff !== "string")
        throw new ApiError(400, "INVALID_HANDOFF", "handoff must be text");
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          202,
          await workspace.reset(data.handoff as string | undefined),
        );
      });
    }
    if (
      action === "resources" ||
      action === "resources/reload" ||
      action === "trust" ||
      action === "extensions" ||
      action === "extensions/commands" ||
      action === "extensions/shortcuts" ||
      Boolean(extensionOperationRoute)
    ) {
      const resources =
        workspace.resources ??
        new WorkspaceResources(
          workspace.config,
          join(stateDirectory, "sessions", id),
          () => assertActive(id, requestSignal),
        );
      if (request.method === "GET" && action === "resources")
        return json(response, 200, await resources.get());
      if (request.method === "GET" && action === "extensions") {
        const snapshot = await resources.get();
        return json(response, 200, {
          extensions: snapshot.extensions,
          diagnostics: snapshot.diagnostics,
        });
      }
      if (request.method === "POST" && action === "extensions/commands") {
        const data = await body(request);
        if (
          typeof data.name !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(data.name) ||
          (data.args !== undefined && typeof data.args !== "string") ||
          (data.requestId !== undefined &&
            (typeof data.requestId !== "string" ||
              data.requestId.length < 1 ||
              data.requestId.length > 128))
        )
          throw new ApiError(
            400,
            "INVALID_EXTENSION_COMMAND",
            "name and optional string args are required",
          );
        return json(
          response,
          200,
          await workspace.extensionCommand(
            data.name,
            (data.args as string | undefined) ?? "",
            data.requestId as string | undefined,
          ),
        );
      }
      if (request.method === "POST" && action === "extensions/shortcuts") {
        const data = await body(request);
        const shortcut = data.name ?? data.shortcut;
        if (
          typeof shortcut !== "string" ||
          shortcut.length > 512 ||
          (data.requestId !== undefined &&
            (typeof data.requestId !== "string" ||
              data.requestId.length < 1 ||
              data.requestId.length > 128))
        )
          throw new ApiError(
            400,
            "INVALID_EXTENSION_SHORTCUT",
            "shortcut must be text",
          );
        return json(
          response,
          200,
          await workspace.extensionShortcut(
            shortcut,
            data.requestId as string | undefined,
          ),
        );
      }
      if (extensionOperationRoute) {
        const operation = await workspace.extensionOperation(
          extensionOperationRoute[1]!,
        );
        if (
          !operation &&
          (await workspace.extensionRequestByOperation(
            extensionOperationRoute[1]!,
          ))
        )
          throw new ApiError(
            410,
            "EXTENSION_EVENT_HISTORY_EXPIRED",
            "This operation receipt is retained, but its bounded event history has expired",
          );
        if (!operation)
          throw new ApiError(
            404,
            "EXTENSION_OPERATION_NOT_FOUND",
            "Unknown or completed extension operation",
          );
        if (
          request.method === "GET" &&
          extensionOperationRoute[2] === "events"
        ) {
          const after = Number(url.searchParams.get("after") ?? 0);
          if (!Number.isSafeInteger(after) || after < 0)
            throw new ApiError(
              400,
              "INVALID_CURSOR",
              "after must be nonnegative",
            );
          if (after < operation.oldestSequence - 1)
            throw new ApiError(
              410,
              "EXTENSION_EVENT_HISTORY_EXPIRED",
              "The requested extension event cursor is no longer retained",
            );
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          response.flushHeaders();
          let ended = false;
          let lastSent = after;
          const write = (event: { seq: number }) => {
            if (!ended && event.seq > lastSent) {
              lastSent = event.seq;
              response.write(
                `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`,
              );
            }
          };
          const close = () => {
            if (ended) return;
            ended = true;
            operation.off("event", write);
            operation.off("finish", finish);
            response.end();
          };
          const finish = () => {
            for (const event of operation.eventsAfter(after)) write(event);
            close();
          };
          operation.on("event", write);
          operation.once("finish", finish);
          response.once("close", close);
          if (operation.done) finish();
          else for (const event of operation.eventsAfter(after)) write(event);
          return;
        }
        if (request.method === "POST" && extensionOperationRoute[2] === "ui") {
          const data = await body(request);
          if (
            typeof data.requestId !== "string" ||
            !("result" in data) ||
            !operation.respond(data.requestId, data.result)
          )
            throw new ApiError(
              409,
              "EXTENSION_UI_RESPONSE_REJECTED",
              "Unknown request or invalid UI response",
            );
          return json(response, 200, { accepted: true });
        }
        if (
          request.method === "POST" &&
          extensionOperationRoute[2] === "cancel"
        ) {
          operation.cancel();
          return json(response, 202, { cancelled: true });
        }
      }
      if (request.method === "GET" && action === "trust")
        return json(response, 200, resources.trust());
      if (request.method === "PUT" && action === "trust") {
        const data = await body(request);
        if (typeof data.trusted !== "boolean" && !Array.isArray(data.updates))
          throw new ApiError(
            400,
            "INVALID_TRUST",
            "trusted must be a boolean or updates must contain project trust decisions",
          );
        return await serialized(async () => {
          await assertActive(id, requestSignal);
          await workspace.clearExtensionRegistry();
          const snapshot = Array.isArray(data.updates)
            ? await resources.setTrustUpdates(
                data.updates as { path: string; decision: boolean | null }[],
              )
            : await resources.setTrust(data.trusted as boolean);
          workspace.refreshExtensionRegistry();
          return json(response, 200, snapshot);
        });
      }
      if (request.method === "POST" && action === "resources/reload")
        return await serialized(async () => {
          await assertActive(id, requestSignal);
          return json(response, 200, await workspace.reloadResources());
        });
    }
    if (request.method === "GET" && action === "settings")
      return json(response, 200, await workspace.settings());
    if (request.method === "GET" && action === "queue")
      return json(response, 200, await workspace.inputQueue());
    if (request.method === "POST" && action === "queue/clear") {
      await body(request);
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(response, 200, await workspace.clearInputQueue());
      });
    }
    if (request.method === "PUT" && action === "settings") {
      const data = await body(request);
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(response, 200, await workspace.changeSettings(data));
      });
    }
    if (request.method === "GET" && action === "models") {
      const controller = new AbortController();
      let deadlineReached = false;
      const deadline = setTimeout(() => {
        deadlineReached = true;
        controller.abort();
      }, 15_000);
      request.once("aborted", () => controller.abort());
      response.once("close", () => {
        if (!response.writableEnded) controller.abort();
      });
      try {
        return json(
          response,
          200,
          await workspace.modelCatalog(
            controller.signal,
            url.searchParams.get("refresh") === "true",
          ),
        );
      } catch (error) {
        if (!deadlineReached || response.writableEnded) throw error;
        return json(response, 200, {
          models: [],
          providers: [],
          providerErrors: [],
          error: "Model catalog timed out",
        });
      } finally {
        clearTimeout(deadline);
      }
    }
    if (request.method === "PUT" && action === "model") {
      const data = await body(request);
      if (
        typeof data.provider !== "string" ||
        !data.provider ||
        typeof data.modelId !== "string" ||
        !data.modelId
      )
        throw new ApiError(
          400,
          "INVALID_MODEL",
          "Model selection requires provider and modelId",
        );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.changeModel(
            data.provider as string,
            data.modelId as string,
          ),
        );
      });
    }
    if (request.method === "GET" && !action)
      return json(response, 200, await workspace.status());
    if (request.method === "POST" && action === "goals") {
      const data = await body(request);
      refuseNewScheduleWhileStopping(
        authorization,
        "value" in data ? data.value : data,
      );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.saveGoal(
            "value" in data ? data.value : data,
            typeof data.requestId === "string" ? data.requestId : undefined,
          ),
        );
      });
    }
    // A bot's own next check-in (TASK-225), also armed by its Claude Code
    // through the bot MCP server with target claude.
    if (request.method === "POST" && action === "wakeup") {
      const data = await body(request);
      const wakeup = "value" in data ? data.value : data;
      refuseNewScheduleWhileStopping(authorization, wakeup);
      if (
        workspace.claudeCode &&
        (wakeup as { stop?: unknown; target?: unknown } | null)?.stop !==
          true &&
        (wakeup as { target?: unknown } | null)?.target !== "claude"
      )
        throw claudeAgentUnsupported("a Pi wakeup");
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.saveWakeup(
            "value" in data ? data.value : data,
            typeof data.requestId === "string" ? data.requestId : undefined,
          ),
        );
      });
    }
    if (request.method === "POST" && action === "loops") {
      const data = await body(request);
      refuseNewScheduleWhileStopping(
        authorization,
        "value" in data ? data.value : data,
      );
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(
          response,
          200,
          await workspace.saveLoop(
            "value" in data ? data.value : data,
            typeof data.requestId === "string" ? data.requestId : undefined,
          ),
        );
      });
    }
    if (request.method === "POST" && action === "input") {
      const data = await body(request, 6 * 1024 * 1024);
      const message = data.message,
        images = data.images,
        requestId = data.requestId,
        whenBusy = data.whenBusy;
      if (
        typeof message !== "string" ||
        (!message.trim() && images === undefined)
      )
        throw new ApiError(
          400,
          "INVALID_MESSAGE",
          "Input requires text or image content",
        );
      if (
        images !== undefined &&
        (!Array.isArray(images) || images.length < 1 || images.length > 4)
      )
        throw new ApiError(
          400,
          "INVALID_IMAGES",
          "Input images must contain one to four images",
        );
      let imageBytes = 0;
      const content =
        images === undefined
          ? message
          : [
              ...(message.trim()
                ? [{ type: "text" as const, text: message }]
                : []),
              ...images.map((image) => {
                if (!image || typeof image !== "object" || Array.isArray(image))
                  throw new ApiError(
                    400,
                    "INVALID_IMAGE",
                    "Image content must be an object",
                  );
                const candidate = image as Record<string, unknown>;
                if (
                  candidate.type !== "image" ||
                  !["image/png", "image/jpeg", "image/webp"].includes(
                    String(candidate.mimeType),
                  ) ||
                  typeof candidate.data !== "string" ||
                  !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
                    candidate.data,
                  )
                )
                  throw new ApiError(
                    400,
                    "INVALID_IMAGE",
                    "Image must use base64 PNG, JPEG, or WebP content",
                  );
                const bytes = Buffer.from(candidate.data, "base64");
                if (
                  !bytes.length ||
                  bytes.toString("base64") !== candidate.data
                )
                  throw new ApiError(
                    400,
                    "INVALID_IMAGE",
                    "Image data must be canonical base64",
                  );
                const signatureMatches =
                  (candidate.mimeType === "image/png" &&
                    bytes.length >= 8 &&
                    bytes
                      .subarray(0, 8)
                      .equals(
                        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
                      )) ||
                  (candidate.mimeType === "image/jpeg" &&
                    bytes.length >= 3 &&
                    bytes[0] === 255 &&
                    bytes[1] === 216 &&
                    bytes[2] === 255) ||
                  (candidate.mimeType === "image/webp" &&
                    bytes.length >= 12 &&
                    bytes.toString("ascii", 0, 4) === "RIFF" &&
                    bytes.toString("ascii", 8, 12) === "WEBP");
                if (!signatureMatches)
                  throw new ApiError(
                    400,
                    "IMAGE_MIME_MISMATCH",
                    "Image bytes do not match their declared PNG, JPEG, or WebP MIME type",
                  );
                imageBytes += bytes.length;
                if (imageBytes > 4 * 1024 * 1024)
                  throw new ApiError(
                    413,
                    "IMAGES_TOO_LARGE",
                    "Prompt images must total at most 4 MiB",
                  );
                return {
                  type: "image" as const,
                  mimeType: candidate.mimeType as string,
                  data: candidate.data,
                };
              }),
            ];
      if (requestId !== undefined && typeof requestId !== "string")
        throw new ApiError(
          400,
          "INVALID_REQUEST_ID",
          "requestId must be a string",
        );
      if (
        whenBusy !== undefined &&
        whenBusy !== "steer" &&
        whenBusy !== "followUp" &&
        whenBusy !== "reject"
      )
        throw new ApiError(400, "INVALID_QUEUE_MODE", "Invalid whenBusy");
      const conversation = conversationChoice(data.conversation);
      const waitMs = turnWaitMs(data.waitMs);
      const { admitted, after } = await serialized(async () => {
        await assertActive(id, requestSignal);
        // A new conversation's turn is everything in it.
        const after =
          waitMs !== undefined && conversation !== "clear"
            ? await workspace.latestEntryId()
            : 0;
        const admitted =
          conversation === "clear"
            ? await workspace.inputInNewConversation(
                content,
                requestId,
                whenBusy ?? "steer",
              )
            : await workspace.input(content, requestId, whenBusy);
        return { admitted, after };
      });
      if (waitMs === undefined) return json(response, 202, admitted);
      // Outside `serialized`: waiting must not hold up other requests.
      return json(response, 200, {
        ...admitted,
        turn: await workspace.waitForTurn(after, waitMs, requestSignal),
      });
    }
    if (request.method === "POST" && action === "abort") {
      const data = await body(request);
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        await workspace.conversation.abort(
          (await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT,
          { background: data.background === true },
        );
        return json(response, 200, await workspace.status());
      });
    }
    if (
      request.method === "POST" &&
      (action === "resume" || action === "retry")
    ) {
      await body(request);
      return await serialized(async () => {
        await assertActive(id, requestSignal);
        return json(response, 202, await workspace.resume());
      });
    }
    if (request.method === "GET" && action === "entries")
      return json(
        response,
        200,
        await attachEntriesPage(
          workspace.conversation,
          url,
          workspace.config.role === "bot" &&
            url.searchParams.get("diagnostics") !== "true",
        ),
      );
    // Attach: the selected conversation's Durable view, then the Chord ops of
    // every commit that changes it. A bot's users get only its public view.
    if (request.method === "GET" && action === "events") {
      const diagnostics = url.searchParams.get("diagnostics") === "true";
      const publicOnly = workspace.config.role === "bot" && !diagnostics;
      const window = attachWindow(url);
      const conversationIdParam = url.searchParams.get("conversationId");
      const requestedConversationId = Number(conversationIdParam ?? 0);
      if (
        conversationIdParam !== null &&
        (!Number.isSafeInteger(requestedConversationId) ||
          requestedConversationId < 1)
      )
        throw new ApiError(
          400,
          "INVALID_CONVERSATION_ID",
          "conversationId must be a positive Durable conversation ID",
        );
      const streamConversation = workspace.conversation;
      if (
        requestedConversationId &&
        requestedConversationId !== Number(streamConversation.id)
      )
        throw new ApiError(
          409,
          "WORKSPACE_SESSION_CHANGED",
          "The selected workspace session changed; reconnect to load it",
        );
      const watching = new AbortController();
      const watch = await streamConversation.watch(
        withAbortSignal(watching.signal, BACKGROUND_CONTEXT),
        window,
      );
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-adm-events-keepalive-ms": String(eventsKeepaliveMs),
      });
      response.flushHeaders();
      const streamOpenedAt = Date.now();
      workspace.attached++;
      const eventsKeepalive = setInterval(() => {
        if (!response.destroyed) response.write(": keepalive\n\n");
      }, eventsKeepaliveMs);
      let ended = false;
      const send = (event: "view" | "ops" | "error", data: unknown) => {
        if (!ended && !response.destroyed)
          response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const close = (cause: "client" | "branch" | "workspace" | "watch") => {
        if (ended) return;
        ended = true;
        workspace.attached--;
        workspace.lastWorkAt = Date.now();
        clearInterval(eventsKeepalive);
        process.stderr.write(
          `${JSON.stringify({
            event: "workspace_events_closed",
            workspaceId: id,
            conversationId: Number(streamConversation.id),
            cause,
            upMs: Date.now() - streamOpenedAt,
          })}\n`,
        );
        watching.abort();
        void watch.stop();
        workspace.events.off("branch", closeOnBranch);
        workspace.events.off("close", closeOnWorkspace);
        response.end();
      };
      const closeOnBranch = () => close("branch"),
        closeOnWorkspace = () => close("workspace");
      workspace.events.once("branch", closeOnBranch);
      workspace.events.once("close", closeOnWorkspace);
      response.once("close", () => close("client"));
      let shown = publicOnly ? publicBotView(watch.value) : watch.value;
      send("view", {
        workspaceId: id,
        conversationId: Number(streamConversation.id),
        value: shown,
      });
      watch.start(async (call) => {
        if (call.kind !== "value") return;
        if (!publicOnly) return send("ops", { ops: call.ops });
        const next = publicBotView(call.value);
        if (JSON.stringify(next) === JSON.stringify(shown)) return;
        shown = next;
        send("ops", { ops: [["r", next]] });
      });
      void watch.closed.then((end) => {
        if (ended) return;
        if (end.kind === "failed" || end.kind === "listener_error") {
          process.stderr.write(
            `${JSON.stringify({
              event: "workspace_events_failed",
              workspaceId: id,
              end: end.kind,
              error: String(end.error).slice(0, 2000),
            })}\n`,
          );
          send("error", { error: "The workspace conversation view failed" });
        }
        close("watch");
      });
      return;
    }
    throw new ApiError(404, "NOT_FOUND", "Endpoint is not implemented");
  } catch (error) {
    const failure =
      error instanceof ApiError
        ? error
        : new ApiError(
            500,
            "RUNNER_FAILURE",
            error instanceof Error ? error.message : "Runner operation failed",
          );
    if (!response.headersSent)
      json(response, failure.status, {
        error: { code: failure.code, message: failure.message },
      });
    else response.end();
  } finally {
    workRequestDone();
  }
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  const closing = await Promise.allSettled(
    [...workspaces.values()].map((workspace) => workspace.close()),
  );
  const errors = closing.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  try {
    await unlink(ownerPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(error);
  }
  const database = ownerDatabase;
  ownerDatabase = undefined;
  if (database) {
    try {
      database.exec("ROLLBACK");
    } catch (error) {
      errors.push(error);
    }
    try {
      database.close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(errors, "Runner shutdown was incomplete");
}
process.on("SIGTERM", () => {
  void shutdown().catch(() => {
    process.exitCode = 1;
  });
});
process.on("SIGINT", () => {
  void shutdown().catch(() => {
    process.exitCode = 1;
  });
});
process.on("unhandledRejection", (reason) => {
  if (
    reason instanceof ApiError &&
    (reason.code === "WORKSPACE_DELETED" ||
      reason.code === "RUNTIME_FENCE_REJECTED")
  ) {
    console.error(
      JSON.stringify({
        event: "runtime-work-cancelled",
        code: reason.code,
        message: reason.message,
      }),
    );
    return;
  }
  throw reason;
});

await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, host, resolve);
});
if (lifecycleUrl) await acquireStartupRuntimeLease();
if (!stopping) {
  for (const config of configs.values())
    if (!hasNoAgent(config.id))
      await openWorkspace(config, await isDeleted(config.id));
  if (lifecycleUrl) await startRuntimeLeaseRenewal();
  runtimeServing = true;
  runAfterLeaseCommand();
  const address = server.address();
  if (address && typeof address !== "string")
    console.log(
      JSON.stringify({
        ready: true,
        url: `http://${host === "::1" ? "[::1]" : host}:${address.port}`,
        pid: process.pid,
      }),
    );
}

/**
 * A history page: `after`/`limit` pages forward from a cursor; `last` is the
 * newest N events, for a bot catching up without reading everything.
 */
function historyPageQuery(
  url: URL,
): { after: number; limit: number } | { last: number } {
  const last = url.searchParams.get("last");
  if (last !== null) {
    const value = Number(last);
    if (url.searchParams.has("after") || url.searchParams.has("limit"))
      throw new ApiError(
        400,
        "INVALID_CURSOR",
        "last cannot be combined with after or limit",
      );
    if (!Number.isInteger(value) || value < 1 || value > 1000)
      throw new ApiError(400, "INVALID_CURSOR", "last must be 1..1000");
    return { last: value };
  }
  const after = Number(url.searchParams.get("after") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 200);
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000
  )
    throw new ApiError(
      400,
      "INVALID_CURSOR",
      "after must be nonnegative; limit must be 1..1000",
    );
  return { after, limit };
}

/** Input's `conversation`: keep it ("continue") or start fresh ("clear"). */
function conversationChoice(value: unknown) {
  if (value === undefined) return undefined;
  if (value !== "continue" && value !== "clear")
    throw new ApiError(
      400,
      "INVALID_CONVERSATION",
      'conversation must be "continue" or "clear"',
    );
  return value;
}
