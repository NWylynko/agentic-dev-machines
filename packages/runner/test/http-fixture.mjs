// Shared runner, Pod and lifecycle fixtures for the http-*.test.mjs suites.
// The suites are split so node --test runs them in parallel.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after } from "node:test";
import {
  followView as followAttachView,
  nextHistoryEvent,
} from "./attach-stream.ts";
import { withoutHostAdmEnvironment } from "./host-environment.ts";

const main = new URL("../src/main.ts", import.meta.url);

// A test that times out while a runner starts never gets to stop it, and a
// runner left alive keeps its test file from ending (ADM-290).
const running = new Set();
let testsEnded = false;
after(() => {
  testsEnded = true;
  for (const child of running) child.kill("SIGKILL");
});

async function startRunner(
  directory,
  env = {},
  {
    useFaux = true,
    defaultModel = true,
    port = 0,
    host = "127.0.0.1",
    tokenFile,
    workspaceConfigFile,
    lifecycleUrl,
    podUid,
    afterLeaseCommand,
    nodeArgs = [],
  } = {},
) {
  if (testsEnded) throw new Error("The test that starts this runner is over");
  const child = spawn(
    process.execPath,
    [
      ...nodeArgs,
      main.pathname,
      "--port",
      String(port),
      "--host",
      host,
      "--state-dir",
      directory,
      ...(tokenFile ? ["--token-file", tokenFile] : []),
      ...(workspaceConfigFile
        ? ["--workspace-config", workspaceConfigFile]
        : []),
      ...(lifecycleUrl ? ["--lifecycle-url", lifecycleUrl] : []),
      ...(podUid ? ["--pod-uid", podUid] : []),
      ...(afterLeaseCommand
        ? ["--after-lease-command", afterLeaseCommand]
        : []),
      ...(useFaux
        ? ["--provider", "faux", ...(defaultModel ? ["--model", "faux-1"] : [])]
        : ["--auth-path", join(directory, "empty-auth.json")]),
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: useFaux
        ? { ...withoutHostAdmEnvironment(), ...env }
        : { PATH: process.env.PATH, HOME: directory, ...env },
    },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  running.add(child);
  child.once("exit", () => running.delete(child));
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`Runner exited ${code}: ${errors}`)),
    );
    lines.on("line", (line) => {
      try {
        const value = JSON.parse(line);
        if (value.ready) resolve(value);
      } catch {
        /* Other stdout is diagnostic. */
      }
    });
  });
  const { url } = await ready;
  return {
    url,
    child,
    get errors() {
      return errors;
    },
    async stop(signal = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
        await exited;
      }
      lines.close();
    },
    async request(path, method = "GET", body, signal, token) {
      const response = await fetch(url + path, {
        method,
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

async function startPodRunner(
  root,
  lifecycle,
  {
    id,
    name,
    role,
    host,
    podUid,
    port = 7432,
    manager,
    harness,
    noControl,
    env = {},
    // null: no Pi model, as a Claude workspace created with no model has.
    model = { provider: "faux", id: "faux-1" },
    nodeArgs,
  },
) {
  const workspace = {
    id,
    name,
    role,
    phase: "ready",
    namespace: `fixture-${id}`,
    ...(manager ? { manager } : {}),
    ...(noControl ? { noControl } : {}),
    runtimePort: port,
    runtime_status: {
      podIP: host,
      ready: true,
      activity: { status: "idle" },
    },
  };
  const token = `token-${id}`;
  const tokenFile = await lifecycle.addWorkspace(workspace, token);
  const workspaceConfigFile = join(root, `${id}.json`);
  await writeFile(
    workspaceConfigFile,
    JSON.stringify({
      id,
      name,
      role,
      environment: "pod",
      localRoot: join(root, id, role === "coding" ? "repos" : "home"),
      ...(manager ? { manager } : {}),
      ...(harness ? { harness } : {}),
      ...(noControl ? { noControl } : {}),
      model,
    }),
    { mode: 0o600 },
  );
  const runner = await startRunner(
    join(root, id),
    { ADM_RUNTIME_PORT: String(port), ...env },
    {
      host,
      port,
      tokenFile,
      workspaceConfigFile,
      lifecycleUrl: lifecycle.url,
      podUid,
      // The Pod entrypoint passes no --model: a null model stays null.
      defaultModel: model !== null,
      nodeArgs,
    },
  );
  return { runner, token, workspace };
}

async function startBotLifecycle(
  directory,
  workspaces,
  { holdDirectory = false, holdProviderCatalog = false, onOperation } = {},
  testContext,
) {
  await mkdir(directory, { recursive: true });
  const tokenFile = join(directory, "projected-token");
  await writeFile(tokenFile, "fixture-runtime-token\n", { mode: 0o600 });
  const authorizations = [];
  const agentMessages = [];
  // `loseAnswer`: the next message's answer never reaches its sender.
  const messageFaults = { loseAnswer: false };
  const operations = new Map();
  // Added to what a lease renewal answers, how many were answered, and how far
  // this lifecycle's clock is ahead, for a runner whose clock is too.
  const renewal = { answer: {}, count: 0, aheadMs: 0 };
  const tokens = new Map([["fixture-runtime-token", "fixture-source"]]);
  const providerCatalogRequests = [];
  const heldProviderCatalogResponses = [];
  let signalDirectoryRequest;
  let signalDirectoryAbort;
  const directoryRequest = new Promise((resolve) => {
    signalDirectoryRequest = resolve;
  });
  const directoryAbort = new Promise((resolve) => {
    signalDirectoryAbort = resolve;
  });
  // One-delivery bearers the lifecycle hands a manager bot with an agent's
  // message (TASK-140), like src/lifecycle.rs.
  const agentMessageDeliveries = new Map();
  const server = createServer(async (request, response) => {
    const headers = { "content-type": "application/json" };
    const bearer = request.headers.authorization?.replace(/^Bearer /, "");
    const delivery = agentMessageDeliveries.get(bearer);
    if (delivery) {
      let body = "";
      for await (const chunk of request) body += chunk;
      const allowed =
        request.method === "POST" &&
        request.url ===
          `/v1/workspaces/${encodeURIComponent(delivery.managerId)}/runtime/authorize` &&
        JSON.parse(body || "{}").action === "message";
      agentMessageDeliveries.delete(bearer);
      response.writeHead(allowed ? 200 : 403, headers).end(
        JSON.stringify(
          allowed
            ? {
                allowed: true,
                agent: delivery.agent,
                bot: delivery.bot,
                owner: delivery.owner,
              }
            : { error: { message: "not authorized" } },
        ),
      );
      return;
    }
    const sourceId = tokens.get(bearer);
    if (!sourceId) {
      response
        .writeHead(403, headers)
        .end(JSON.stringify({ error: { message: "forbidden" } }));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const value = body ? JSON.parse(body) : {};
    if (
      holdProviderCatalog &&
      request.method === "POST" &&
      request.url === "/v1/provider-auth/catalog"
    ) {
      // A deliberately slow provider catalogue: it answers only at close.
      providerCatalogRequests.push(sourceId);
      heldProviderCatalogResponses.push(response);
      return;
    }
    if (request.method === "GET" && request.url === "/v1/runtime/workspaces") {
      if (holdDirectory) {
        signalDirectoryRequest();
        response.once("close", signalDirectoryAbort);
        return;
      }
      response
        .writeHead(200, headers)
        .end(
          JSON.stringify(
            workspaces.filter(
              (workspace) =>
                workspace.role === "coding" &&
                workspace.phase !== "deleted" &&
                workspace.phase !== "deleting",
            ),
          ),
        );
      return;
    }
    // Bots see and message each other (ADM-185), like src/bot_messages.rs.
    const source = workspaces.find((workspace) => workspace.id === sourceId);
    if (request.method === "GET" && request.url === "/v1/runtime/bots") {
      const bots = workspaces
        .filter(({ id, role }) => role === "bot" && id !== sourceId)
        .map(({ id, name, harness }) => ({
          id,
          name,
          harness: harness ?? "pi",
          status: "idle",
        }));
      response
        .writeHead(source?.role === "bot" ? 200 : 403, headers)
        .end(JSON.stringify(source?.role === "bot" ? bots : {}));
      return;
    }
    // A bot adopts an agent whose manager bot is deleted (TASK-161), like
    // src/manager_messages.rs adopt_agent.
    const adopt = /^\/v1\/workspaces\/([^/]+)\/runtime\/adopt$/.exec(
      request.url ?? "",
    );
    if (request.method === "POST" && adopt) {
      const agent = workspaces.find(
        (workspace) => workspace.id === decodeURIComponent(adopt[1]),
      );
      const bot = workspaces.find((workspace) => workspace.id === sourceId);
      const manager = workspaces.find(
        (workspace) => workspace.id === agent?.manager,
      );
      const [status, reply] =
        bot?.role !== "bot" || agent?.role !== "coding"
          ? [403, { error: { message: "not authorized" } }]
          : !manager
            ? [
                409,
                {
                  error: {
                    code: "AGENT_HAS_NO_MANAGER",
                    message: "no manager",
                  },
                },
              ]
            : manager.id !== bot.id &&
                !["deleting", "deleted"].includes(manager.phase)
              ? [
                  409,
                  {
                    error: {
                      code: "AGENT_MANAGER_ALIVE",
                      message: `managed by bot ${manager.name}`,
                    },
                  },
                ]
              : [200, undefined];
      if (status === 200 && manager.id !== bot.id) {
        agent.previousManagers = [
          ...(agent.previousManagers ?? []),
          manager.id,
        ];
        agent.manager = bot.id;
      }
      response.writeHead(status, headers).end(
        JSON.stringify(
          reply ?? {
            id: agent.id,
            name: agent.name,
            manager: agent.manager,
            previousManagers: agent.previousManagers ?? [],
          },
        ),
      );
      return;
    }
    const managerMessage = /^\/v1\/workspaces\/([^/]+)\/runtime\/message$/.exec(
      request.url ?? "",
    );
    if (request.method === "POST" && managerMessage) {
      const target = decodeURIComponent(managerMessage[1]);
      const fromBot = source?.role === "bot";
      const receiver = workspaces.find(
        ({ id, name, role }) =>
          role === "bot" && (id === target || name === target),
      );
      if (fromBot && !receiver) {
        response.writeHead(404, headers).end(
          JSON.stringify({
            error: {
              code: "BOT_NOT_FOUND",
              message: `there is no bot ${target}`,
            },
          }),
        );
        return;
      }
      const managerId = fromBot ? receiver.id : target;
      const agent = workspaces.find((workspace) => workspace.id === sourceId);
      const manager = workspaces.find(
        (workspace) => workspace.id === managerId,
      );
      agentMessages.push({ managerId, sourceId, ...value });
      if (
        !fromBot &&
        (agent?.role !== "coding" || agent.manager !== managerId)
      ) {
        response
          .writeHead(403, headers)
          .end(JSON.stringify({ error: { message: "not authorized" } }));
        return;
      }
      if (
        manager?.role !== "bot" ||
        ["deleting", "deleted"].includes(manager.phase)
      ) {
        response
          .writeHead(410, headers)
          .end(JSON.stringify({ error: { message: "manager is deleting" } }));
        return;
      }
      const deliveryBearer = `agent-message-delivery-${randomUUID()}`;
      agentMessageDeliveries.set(deliveryBearer, {
        managerId,
        [fromBot ? "bot" : "agent"]: { id: agent.id, name: agent.name },
      });
      try {
        const forwarded = await fetch(
          `http://${manager.runtime_status.podIP}:${manager.runtimePort}/v1/workspaces/${encodeURIComponent(managerId)}/agent-messages`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${deliveryBearer}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              text: fromBot
                ? `[bot ${agent.name} ${agent.id}] From another bot, not from the user:\n> ${value.text.replaceAll("\n", "\n> ")}`
                : value.text,
              requestId: value.requestId,
            }),
            // AGENT_MESSAGE_FORWARD_TIMEOUT in src/manager_messages.rs.
            signal: AbortSignal.timeout(25_000),
          },
        );
        const answer = await forwarded.text();
        if (messageFaults.loseAnswer) {
          messageFaults.loseAnswer = false;
          response.destroy();
          return;
        }
        // Its own words never reach the sender (ADM-378, src/no_control.rs).
        if (manager.noControl && forwarded.ok) {
          response
            .writeHead(202, headers)
            .end(JSON.stringify({ status: "delivered", canAnswer: false }));
          return;
        }
        response.writeHead(forwarded.status, headers).end(answer);
      } catch (error) {
        if (error.name === "TimeoutError") {
          response.writeHead(504, headers).end(
            JSON.stringify({
              error: {
                code: "MESSAGE_UNCONFIRMED",
                message: `manager bot ${manager.name} (${managerId}) did not confirm the message; it may still have arrived`,
              },
            }),
          );
          return;
        }
        response.writeHead(410, headers).end(
          JSON.stringify({
            error: {
              message: `manager bot ${manager.name} (${managerId}) is not running: ${error.cause?.code ?? error.message}`,
            },
          }),
        );
      } finally {
        agentMessageDeliveries.delete(deliveryBearer);
      }
      return;
    }
    const runtime =
      /^\/v1\/workspaces\/([^/]+)\/runtime\/(authorize|lease|lease\/renew|check)$/.exec(
        request.url ?? "",
      );
    if (request.method === "POST" && runtime) {
      const id = decodeURIComponent(runtime[1]);
      const action = runtime[2];
      if (action === "authorize") {
        const target = workspaces.find((workspace) => workspace.id === id);
        const allowed =
          target &&
          target.phase !== "deleted" &&
          target.phase !== "deleting" &&
          (sourceId === id ||
            (target.role === "coding" &&
              workspaces.some(
                (workspace) =>
                  workspace.id === sourceId && workspace.role === "bot",
              )));
        authorizations.push({ id, action: value.action, sourceId });
        response
          .writeHead(allowed ? 200 : 403, headers)
          .end(
            JSON.stringify(
              allowed
                ? { allowed: true, stopping: target.phase === "stopping" }
                : { error: { message: "not authorized" } },
            ),
          );
        return;
      }
      const own = workspaces.find((workspace) => workspace.id === sourceId);
      if (id !== sourceId || !own) {
        response
          .writeHead(403, headers)
          .end(JSON.stringify({ error: { message: "not authorized" } }));
        return;
      }
      response.writeHead(200, headers).end(
        JSON.stringify({
          workspaceId: id,
          holder: value.holder,
          fencingToken: 1,
          expiresAt: Math.floor((Date.now() + renewal.aheadMs) / 1000) + 60,
          valid: true,
          ...(action === "lease/renew" ? renewal.answer : {}),
        }),
      );
      if (action === "lease/renew") renewal.count++;
      return;
    }
    const authorize = /^\/v1\/workspaces\/([^/]+)\/runtime\/authorize$/.exec(
      request.url ?? "",
    );
    if (request.method === "POST" && authorize) {
      const id = decodeURIComponent(authorize[1]);
      authorizations.push({ id, action: value.action });
      const allowed = workspaces.some((workspace) => workspace.id === id);
      response
        .writeHead(allowed ? 200 : 403, headers)
        .end(
          JSON.stringify(
            allowed
              ? { allowed: true }
              : { error: { message: "not authorized" } },
          ),
        );
      return;
    }
    // A bot's Claude Code (adm-claude start): the shared login and the
    // connector catalog, as the lifecycle serves any workspace Pod.
    if (
      request.method === "POST" &&
      request.url === "/v1/runtime/claude/credentials"
    ) {
      response.writeHead(200, headers).end(
        JSON.stringify({
          accessToken: "sk-ant-oat01-fixture",
          expiresAt: Date.now() + 8 * 3600_000,
          scopes: [
            "user:inference",
            "user:profile",
            "user:sessions:claude_code",
          ],
          subscriptionType: "max",
          oauthAccount: {
            accountUuid: "acct-fixture",
            emailAddress: "bot@example.com",
            organizationUuid: "org-fixture",
          },
        }),
      );
      return;
    }
    if (
      request.method === "POST" &&
      request.url === "/v1/runtime/connectors/catalog"
    ) {
      response.writeHead(200, headers).end("[]");
      return;
    }
    if (request.method === "POST" && request.url === "/v1/runtime/operations") {
      const previous = operations.get(value.operationId);
      if (
        previous &&
        JSON.stringify(previous.request) !== JSON.stringify(value)
      ) {
        response.writeHead(409, headers).end(
          JSON.stringify({
            error: {
              message: "operationId was already used with a different request",
            },
          }),
        );
        return;
      }
      const receipt = previous?.receipt ?? {
        operationId: value.operationId,
        kind: value.kind,
        status: "accepted",
        workspaceId: value.workspaceId ?? `created-${value.operationId}`,
      };
      operations.set(value.operationId, { request: value, receipt });
      if (!previous) onOperation?.(value, receipt);
      response.writeHead(202, headers).end(JSON.stringify(receipt));
      return;
    }
    const operationStatus = /^\/v1\/runtime\/operations\/([^/]+)$/.exec(
      request.url ?? "",
    );
    if (request.method === "GET" && operationStatus) {
      const receipt = operations.get(
        decodeURIComponent(operationStatus[1]),
      )?.receipt;
      response
        .writeHead(receipt ? 200 : 404, headers)
        .end(JSON.stringify(receipt ?? { error: { message: "not found" } }));
      return;
    }
    response
      .writeHead(404, headers)
      .end(JSON.stringify({ error: { message: "not found" } }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const close = () => {
    for (const response of heldProviderCatalogResponses.splice(0))
      response.writeHead(503).end();
    return server.listening
      ? new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        )
      : Promise.resolve();
  };
  testContext?.after(close);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    tokenFile,
    addWorkspace(workspace, token) {
      const tokenPath = join(directory, `${workspace.id}-token`);
      return writeFile(tokenPath, `${token}\n`, { mode: 0o600 }).then(() => {
        tokens.set(token, workspace.id);
        const existing = workspaces.findIndex(
          (item) => item.id === workspace.id,
        );
        if (existing < 0) workspaces.push(workspace);
        else workspaces[existing] = workspace;
        return tokenPath;
      });
    },
    /**
     * The owner's message as the lifecycle hands it over (ADM-379,
     * src/bot_keys.rs); its answer's status and body.
     */
    async ownerMessage(botId, requestId, text) {
      const { runtime_status, runtimePort } = workspaces.find(
        ({ id }) => id === botId,
      );
      const bearer = `agent-message-delivery-${randomUUID()}`;
      agentMessageDeliveries.set(bearer, { managerId: botId, owner: true });
      const answer = await fetch(
        `http://${runtime_status.podIP}:${runtimePort}/v1/workspaces/${botId}/agent-messages`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          body: JSON.stringify({
            requestId,
            text: `[owner ${requestId}] From the user, through their website:\n\n${text}`,
          }),
        },
      );
      return { status: answer.status, body: await answer.json() };
    },
    authorizations,
    renewal,
    agentMessages,
    messageFaults,
    operations,
    providerCatalogRequests,
    directoryRequest,
    directoryAbort,
    close,
  };
}

// A Pod runner whose first lease renewal reports controller maintenance
// window `maintenanceAckWindow`, so it acks; `ack` answers that ack. Later
// renewals report no window. Resolves `acked` on the ack and `renewedAfterAck`
// on the next renewal.
async function startMaintenanceAckRunner(t, name, ack) {
  const directory = await mkdtemp(join(tmpdir(), `adm-runner-${name}-`));
  const tokenFile = join(directory, "service-account-token");
  const workspaceConfigFile = join(directory, "workspace.json");
  const id = `workspace-${name}`;
  await writeFile(tokenFile, `${name}-identity\n`, { mode: 0o600 });
  await writeFile(
    workspaceConfigFile,
    JSON.stringify({
      id,
      name,
      role: "coding",
      environment: "pod",
      localRoot: directory,
      model: { provider: "faux", id: "faux-1" },
    }),
  );
  const holder = "a1b2c3d4-e5f6-47a8-9012-123456789abc";
  const fixture = { id, renewals: 0, acks: [] };
  let ackSeen, renewSeenAfterAck;
  fixture.acked = new Promise((resolve) => (ackSeen = resolve));
  fixture.renewedAfterAck = new Promise(
    (resolve) => (renewSeenAfterAck = resolve),
  );
  const control = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const headers = { "content-type": "application/json" };
    if (request.headers.authorization !== `Bearer ${name}-identity`) {
      response
        .writeHead(401, headers)
        .end(JSON.stringify({ error: { code: "UNAUTHORIZED" } }));
      return;
    }
    if (request.url?.endsWith("/runtime/lease/ack")) {
      fixture.acks.push(body);
      ackSeen();
      response.writeHead(ack.status, headers).end(JSON.stringify(ack.body));
      return;
    }
    const renewal = request.url?.endsWith("/runtime/lease/renew");
    if (renewal && ++fixture.renewals > 1 && fixture.acks.length)
      renewSeenAfterAck();
    response.writeHead(200, headers).end(
      JSON.stringify({
        workspaceId: id,
        holder: body.holder ?? holder,
        fencingToken: 1,
        expiresAt: Math.floor(Date.now() / 1000) + 30,
        maintenanceId:
          renewal && fixture.renewals === 1 ? maintenanceAckWindow : null,
        valid: true,
        allowed: true,
      }),
    );
  });
  await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await fixture.runner?.stop();
    await new Promise((resolve) => control.close(resolve));
  });
  fixture.runner = await startRunner(
    join(directory, "state"),
    {},
    {
      tokenFile,
      workspaceConfigFile,
      lifecycleUrl: `http://127.0.0.1:${control.address().port}`,
      podUid: holder,
    },
  );
  return fixture;
}
const maintenanceAckWindow = "8f6f2f0e-3b9a-4f43-9d64-6e2b0f1d2a11";

const followView = (runner, id, onView, query = "", token) =>
  followAttachView(runner.url, `/v1/workspaces/${id}`, onView, {
    query,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

// The first ADM history event after `after` matching `predicate`.
async function nextEvent(
  runner,
  id,
  predicate,
  after = 0,
  diagnostics = false,
  timeoutMs = 0,
  token,
) {
  const reading = nextHistoryEvent(
    runner.url,
    `/v1/workspaces/${id}`,
    predicate,
    {
      after,
      diagnostics,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    },
  );
  if (!timeoutMs) return reading;
  let timer;
  try {
    return await Promise.race([
      reading,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for the event")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const fauxTurn = (answer, calls = []) =>
  "/faux " + JSON.stringify({ calls, answer });
// A short faux turn can start and end within one watch callback. This answer
// streams over many throttled partial commits, so a client sees the run working.
const longFauxAnswer = (text) => `${text} ${"streaming ".repeat(2_000)}`;

async function writeLifecycleWorkspace(directory, id) {
  const tokenFile = join(directory, "service-account-token");
  const workspaceConfigFile = join(directory, "workspace.json");
  await writeFile(tokenFile, "pod-token\n", { mode: 0o600 });
  await writeFile(
    workspaceConfigFile,
    JSON.stringify({
      id,
      name: "outage",
      role: "coding",
      environment: "pod",
      localRoot: directory,
      model: { provider: "faux", id: "faux-1" },
    }),
  );
  return { tokenFile, workspaceConfigFile };
}

export {
  main,
  startRunner,
  startPodRunner,
  startBotLifecycle,
  startMaintenanceAckRunner,
  maintenanceAckWindow,
  followView,
  nextEvent,
  fauxTurn,
  longFauxAnswer,
  writeLifecycleWorkspace,
};
