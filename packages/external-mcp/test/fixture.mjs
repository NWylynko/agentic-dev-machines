// The external MCP's test cluster (TASK-238): the real `adm lifecycle-serve`
// with a fake kubectl, a stub workspace runner, real external MCP replicas
// that run the real `adm` binary, and a scripted OAuth client playing Claude.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { serveLease } from "../../../tests/support/lease-stub.mjs";
import { unusedFixedPort } from "../../runner/test/fixed-port.mjs";

// The CLI under test: CI's `cargo test` builds it before `npm test`.
export const admBinary =
  process.env.ADM_BIN ??
  join(
    process.env.CARGO_TARGET_DIR ??
      new URL("../../../target", import.meta.url).pathname,
    "debug",
    "adm",
  );

const serverMain = new URL("../src/main.ts", import.meta.url).pathname;

/** A process's stdout and stderr, kept for assertions and failure output. */
function capture(child) {
  const output = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk) => (output.stdout += chunk));
  child.stderr?.on("data", (chunk) => (output.stderr += chunk));
  return output;
}

/**
 * A workspace runner and provider-auth authority in one: the lifecycle asks
 * it for runtime status and the GitHub login, the in-Pod CLI (through the
 * fake kubectl's Pod port-forward) sends prompts and reads history.
 */
async function startRunnerStub() {
  const prompts = new Map();
  // By workspace ID: goals, loops and wakeup of GET /v1/workspaces/ID, and
  // every change asked for (adm loops, ADM-131).
  const schedules = new Map();
  const scheduleChanges = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const path = new URL(request.url, "http://runner").pathname;
    const reply = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (path === "/health") return reply(200, { status: "ok" });
    // Provider logins, checked when a create names a model (TASK-242).
    if (path === "/v1/provider-auth/providers")
      return reply(
        200,
        ["anthropic", "openai", "claude"].map((provider) => ({
          provider,
          status: "authenticated",
        })),
      );
    if (path === "/v1/connectors")
      return reply(200, [
        { name: "notify", access: "default" },
        { name: "cloudflare", access: "opt-in" },
      ]);
    if (path === "/v1/runtime/repos/token")
      return reply(409, {
        error: { code: "GITHUB_NOT_LOGGED_IN", message: "not logged in" },
      });
    const match = /^\/v1\/workspaces\/([^/]+)\/(.+)$/.exec(path);
    if (match && match[2] === "runtime-status")
      return reply(200, { activity: { status: "idle" } });
    if (match && request.headers.authorization !== "Bearer fixture-pod-token")
      return reply(401, { error: { code: "UNAUTHORIZED" } });
    if (match && match[2] === "input" && request.method === "POST") {
      const { message, waitMs, conversation } = JSON.parse(raw);
      prompts.set(match[1], [...(prompts.get(match[1]) ?? []), message]);
      // adm prompt --wait (TASK-244): the reply says how long it may wait.
      if (waitMs !== undefined)
        return reply(200, {
          status: "admitted",
          turn: { status: "completed", seq: 1, reply: `waited ${waitMs}` },
        });
      // adm prompt --conversation (ADM-188) is echoed back.
      return reply(200, { accepted: true, queued: false, conversation });
    }
    const schedule = schedules.get(match?.[1]);
    if (schedule && match[2] === "wakeup") {
      const body = JSON.parse(raw);
      scheduleChanges.push([match[2], body]);
      if (body.stop) schedule.wakeup = null;
      return reply(200, { wakeup: null });
    }
    if (schedule && match[2] === "loops/delete") {
      const { id } = JSON.parse(raw);
      scheduleChanges.push([match[2], { id }]);
      const index = schedule.loops.findIndex((loop) => loop.id === id);
      if (index < 0)
        return reply(404, {
          error: { code: "LOOP_NOT_FOUND", message: "Loop not found" },
        });
      schedule.loops.splice(index, 1);
      return reply(200, { deleted: true });
    }
    if (schedule && ["goals", "loops"].includes(match[2])) {
      const body = JSON.parse(raw);
      scheduleChanges.push([match[2], body]);
      const records = schedule[match[2]];
      let record = records.find((item) => item.id === body.id);
      if (!record) {
        record = {
          id: `new-${records.length + 1}`,
          status: "active",
          nextAt: Date.UTC(2027, 0, 2, 15, 4),
        };
        records.push(record);
      }
      const { run: _, ...fields } = body;
      Object.assign(record, fields);
      return reply(200, record);
    }
    const whole = /^\/v1\/workspaces\/([^/]+)$/.exec(path);
    if (
      whole &&
      request.method === "GET" &&
      request.headers.authorization === "Bearer fixture-pod-token"
    )
      return reply(200, { id: whole[1], ...schedules.get(whole[1]) });
    if (match && match[2] === "history")
      return reply(200, {
        events: (prompts.get(match[1]) ?? []).map((text, index) => ({
          seq: index + 1,
          kind: "user",
          text,
        })),
      });
    return reply(404, { error: { code: "NOT_FOUND" } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    port: server.address().port,
    schedules,
    scheduleChanges,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * The real lifecycle on a fake cluster. `t.after` cleanup is registered
 * before anything starts, so a failed start never leaves processes behind.
 */
export async function startCluster(
  t,
  {
    lifecycleEnv = {},
    lifecycleProgram = admBinary,
    // A test with a real runner names its port, and the lifecycle's, which
    // that runner keeps calling after a restart.
    runtimeStatusPort,
    lifecyclePort = 0,
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "adm-external-mcp-"));
  const processes = [];
  const closers = [];
  t.after(async () => {
    for (const child of processes)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    for (const close of closers) await close();
    await rm(root, { recursive: true, force: true });
  });
  const kubectl = join(root, "kubectl");
  await copyFile(new URL("./fake-kubectl.py", import.meta.url), kubectl);
  await copyFile(
    new URL("./fake-browser.mjs", import.meta.url),
    join(root, "fake-browser.mjs"),
  );
  await chmod(kubectl, 0o755);
  // `kubectl` on the external MCP's PATH, as in its image.
  await mkdir(join(root, "bin"));
  await writeFile(
    join(root, "bin", "kubectl"),
    `#!/bin/sh\nexec ${kubectl} "$@"\n`,
    { mode: 0o755 },
  );
  // The servers' adm, logging each run so a test can tell adm never started.
  const admRuns = join(root, "adm-runs");
  await writeFile(
    join(root, "bin", "adm-logged"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> '${admRuns}'\nexec '${admBinary}' "$@"\n`,
    { mode: 0o755 },
  );
  const token = "operator-lifecycle-token";
  await writeFile(join(root, "lifecycle-token"), `${token}\n`, {
    mode: 0o600,
  });
  const kubeconfig = join(root, "kubeconfig");
  closers.push(await serveLease(kubeconfig, kubectl));
  const runner = await startRunnerStub();
  closers.push(runner.close);
  await writeFile(join(root, "runner-url"), runner.url);
  const lifecycleLog = { stderr: "" };
  let lifecycle;
  const startLifecycle = async () => {
    lifecycle = spawn(
      lifecycleProgram,
      [
        "--state-dir",
        join(root, "lifecycle-state"),
        "--kubectl",
        kubectl,
        "--kubeconfig",
        kubeconfig,
        "--runner-url",
        runner.url,
        "--runtime-status-port",
        String(runtimeStatusPort ?? runner.port),
        "--lifecycle-token-file",
        join(root, "lifecycle-token"),
        "lifecycle-serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(lifecyclePort),
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ADM_PROVIDER_AUTH_URL: runner.url,
          ...lifecycleEnv,
        },
      },
    );
    processes.push(lifecycle);
    const from = lifecycleLog.stderr.length;
    lifecycle.stderr.on("data", (chunk) => (lifecycleLog.stderr += chunk));
    // It picks its own port: one picked here could go to another test's server
    // first, such as a Lease stub, which would answer in its place (ADM-319).
    const deadline = Date.now() + 15_000;
    for (;;) {
      // Up to its newline: the line arrives in pieces, and half an address is
      // one too, http://127 (ADM-331).
      const ready = /^adm lifecycle ready on (\S+)\n/m.exec(
        lifecycleLog.stderr.slice(from),
      );
      if (ready) return `http://${ready[1]}`;
      assert.ok(
        Date.now() < deadline && lifecycle.exitCode === null,
        `lifecycle did not start: ${lifecycleLog.stderr}`,
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const lifecycleUrl = await startLifecycle();
  await writeFile(join(root, "lifecycle-url"), lifecycleUrl);

  /** The operator's own `adm`, on a client machine with its own state. */
  const client = async (
    args,
    { state = join(root, "client"), env = {} } = {},
  ) => {
    const child = spawn(
      admBinary,
      [
        ...args,
        "--lifecycle-url",
        lifecycleUrl,
        "--lifecycle-token-file",
        join(root, "lifecycle-token"),
        "--kubectl",
        kubectl,
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: state,
          XDG_CONFIG_HOME: join(state, "config"),
          XDG_DATA_HOME: join(state, "data"),
          XDG_STATE_HOME: join(state, "state"),
          ADM_STATE_DIR: join(state, "adm"),
          ...env,
        },
      },
    );
    const output = capture(child);
    // Not "exit", which can come before the last of its output.
    const [code] = await once(child, "close");
    return { code, ...output };
  };

  /** One external MCP replica, as the Deployment runs it. */
  const startServer = async ({ publicUrl, port = 0, release } = {}) => {
    const home = join(root, `replica-${processes.length}`);
    const child = spawn(process.execPath, [serverMain], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        ADM_STATE_DIR: join(home, "adm"),
        KUBECONFIG: join(home, "kubeconfig"),
        ADM_LIFECYCLE_NAMESPACE: "adm-system",
        ADM_EXTERNAL_MCP_ADM: join(root, "bin", "adm-logged"),
        ADM_EXTERNAL_MCP_HOST: "127.0.0.1",
        ADM_EXTERNAL_MCP_PORT: String(port),
        ADM_EXTERNAL_MCP_LIFECYCLE_URL: lifecycleUrl,
        ADM_EXTERNAL_MCP_LIFECYCLE_TOKEN_FILE: join(root, "lifecycle-token"),
        ...(publicUrl === undefined ? {} : { ADM_EXTERNAL_MCP_URL: publicUrl }),
        // Set by setup/update in the Deployment's Pod template (ADM-182).
        ...(release === undefined ? {} : { ADM_RELEASE: release }),
      },
    });
    processes.push(child);
    const log = { stderr: "", lines: [] };
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => {
      log.stderr += `${line}\n`;
      try {
        log.lines.push(JSON.parse(line));
      } catch {}
    });
    if (publicUrl === undefined) {
      const [code] = await once(child, "close");
      return { code, log };
    }
    const listening = await new Promise((resolve, reject) => {
      lines.on("line", (line) => {
        const found = /listening on (http:\/\/\S+)/.exec(line);
        if (found) resolve(found[1]);
      });
      child.on("exit", () =>
        reject(new Error(`external MCP exited: ${log.stderr}`)),
      );
    });
    return { url: `${listening}/mcp`, child, log };
  };

  /** The first replica; its own address is the public URL Claude knows. */
  const startServers = async (count = 1) => {
    const port = await unusedFixedPort();
    const publicUrl = `http://127.0.0.1:${port}/mcp`;
    const replicas = [];
    for (let index = 0; index < count; index++)
      replicas.push(
        await startServer({
          publicUrl,
          port: index === 0 ? port : 0,
        }),
      );
    return { publicUrl, replicas };
  };

  return {
    root,
    kubectl,
    schedules: runner.schedules,
    scheduleChanges: runner.scheduleChanges,
    lifecycleUrl,
    lifecycleLog,
    token,
    client,
    startServer,
    startServers,
    stopLifecycle: async () => {
      lifecycle.kill("SIGKILL");
      if (lifecycle.exitCode === null && lifecycle.signalCode === null)
        await once(lifecycle, "exit");
    },
    /** As Kubernetes does it: a SIGTERM, then the next one. */
    restartLifecycle: async () => {
      lifecycle.kill("SIGTERM");
      if (lifecycle.exitCode === null && lifecycle.signalCode === null)
        await once(lifecycle, "exit");
      assert.equal(await startLifecycle(), lifecycleUrl);
    },
    /** Every argv the servers ran adm with, one line each. */
    admRuns: () =>
      readFile(admRuns, "utf8").then(
        (text) => text.split("\n").filter(Boolean),
        () => [],
      ),
    database: join(root, "lifecycle-state", "workspaces.sqlite"),
  };
}

export const base64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** PKCE S256, as Claude always sends it. */
export function pkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export const claudeRedirect = "https://claude.ai/api/mcp/auth_callback";

export async function register(origin, body, headers = {}) {
  const response = await fetch(`${origin}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/** The authorize page: its one-time code and the approval it waits on. */
export async function authorize(origin, query) {
  const response = await fetch(
    `${origin}/authorize?${new URLSearchParams(query)}`,
    { redirect: "manual" },
  );
  const page = await response.text();
  const code = /data-user-code="([A-Z0-9-]+)"/.exec(page)?.[1];
  const approval = /data-approval="([^"]+)"/.exec(page)?.[1];
  return { status: response.status, page, code, approval };
}

/** What the authorize page's script does: wait until approved, then redirect. */
export async function awaitApproval(origin, approval) {
  for (;;) {
    const response = await fetch(
      `${origin}/authorize/wait?${new URLSearchParams({ approval })}`,
    );
    const body = await response.json();
    if (body.status !== "pending")
      return { httpStatus: response.status, ...body };
  }
}

export async function token(origin, form) {
  const response = await fetch(`${origin}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  return { status: response.status, body: await response.json() };
}

/**
 * Connects like Claude: register, authorize, the operator approves the code
 * with their own `adm`, then the token exchange with PKCE.
 */
export async function connect(cluster, origin, options = {}) {
  const redirectUri = options.redirectUri ?? claudeRedirect;
  const registered = await register(origin, {
    client_name: "Claude",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const { verifier, challenge } = pkce();
  const page = await authorize(origin, {
    response_type: "code",
    client_id: registered.body.client_id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "claude-state",
    resource: options.resource ?? `${origin}/mcp`,
  });
  assert.equal(page.status, 200, page.page);
  assert.match(page.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const waiting = awaitApproval(origin, page.approval);
  const approved = await cluster.client(
    ["external-mcp", "approve", page.code],
    options.clientState ? { state: options.clientState } : {},
  );
  assert.equal(approved.code, 0, approved.stdout + approved.stderr);
  const { redirect } = await waiting;
  const location = new URL(redirect);
  assert.equal(`${location.origin}${location.pathname}`, redirectUri);
  assert.equal(location.searchParams.get("state"), "claude-state");
  const tokens = await token(origin, {
    grant_type: "authorization_code",
    code: location.searchParams.get("code"),
    redirect_uri: redirectUri,
    client_id: registered.body.client_id,
    code_verifier: verifier,
  });
  assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
  return {
    clientId: registered.body.client_id,
    approvedOutput: approved.stdout,
    ...tokens.body,
  };
}

let rpcId = 0;
/** One JSON-RPC request over Streamable HTTP. */
export async function mcp(url, accessToken, method, params = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, headers: response.headers, body };
}

/** Runs a script with the `execute` tool and returns its result value. */
export async function execute(url, accessToken, code) {
  const response = await mcp(url, accessToken, "tools/call", {
    name: "execute",
    arguments: { code },
  });
  if (response.status !== 200) return response;
  const { result } = response.body;
  const value = result.structuredContent?.value;
  return { status: 200, result, value };
}
