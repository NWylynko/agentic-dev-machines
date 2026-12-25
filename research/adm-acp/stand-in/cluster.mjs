// Stand-in for an ADM installation (ADM-204): each `create` starts what a
// workspace Pod runs, the real runner, `adm-claude` and Claude Code in its own
// tmux server, against the fake Anthropic API. No Kubernetes, no lifecycle.
//   node scripts/pinned-claude.mjs node research/adm-acp/stand-in/cluster.mjs PORT
// ADM_STAND_IN_QUEUE_MS keeps each new agent `queued` that long.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { withoutHostAdmEnvironment } from "../../../packages/runner/test/host-environment.ts";

const run = promisify(execFile);
// A Pod has none of the settings of a Claude that runs this.
for (const name of Object.keys(process.env))
  if (/^(CLAUDE|ANTHROPIC_)/.test(name)) delete process.env[name];
const root = new URL("../../../", import.meta.url).pathname;
const image = join(root, "image");
const queueMs = Number(process.env.ADM_STAND_IN_QUEUE_MS ?? 0);
const agents = new Map();
const calls = [];

const listen = async (server, port = 0) => {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
};
const json = (response, status, value) =>
  response
    .writeHead(status, { "content-type": "application/json" })
    .end(JSON.stringify(value));

const api = startTuiFake();
const apiUrl = await listen(api.server);
const loginUrl = await listen(
  createServer((request, response) => {
    if (request.url === "/v1/runtime/claude/credentials")
      return json(response, 200, {
        accessToken: "sk-ant-oat01-fixture",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        oauthAccount: {
          accountUuid: "acct-fixture",
          emailAddress: "someone@example.com",
          organizationUuid: "org-fixture",
        },
      });
    if (request.url === "/v1/runtime/connectors/catalog")
      return json(response, 200, []);
    json(response, 404, { error: { message: request.url } });
  }),
);

async function startAgent(agent, task) {
  const directory = await mkdtemp(join(tmpdir(), `stand-in-${agent.name}-`));
  const localRoot = join(directory, "workspace");
  const cwd = join(directory, "checkout");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(directory, "tmux"));
  const config = {
    id: agent.id,
    name: agent.name,
    role: "coding",
    environment: "local",
    localRoot,
    cwd,
    harness: "claude",
    model: { provider: "claude", id: "sonnet" },
  };
  const file = join(directory, "workspace.json");
  await writeFile(file, JSON.stringify(config));
  const identity = join(directory, "identity-token");
  await writeFile(identity, "pod-identity\n");
  agent.cwd = cwd;
  agent.env = {
    ...withoutHostAdmEnvironment(),
    TMUX_TMPDIR: join(directory, "tmux"),
    PATH: `${image}:${process.env.PATH}`,
    HOME: directory,
    ADM_LIFECYCLE_URL: loginUrl,
    ADM_LIFECYCLE_TOKEN_FILE: identity,
    ADM_CLAUDE_STATE: join(localRoot, ".adm", "claude"),
    ADM_WORKSPACE_CONFIG: file,
    ANTHROPIC_BASE_URL: apiUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  agent.runner = spawn(
    process.execPath,
    [
      join(root, "packages/runner/src/main.ts"),
      ...["--port", "0", "--host", "127.0.0.1"],
      ...["--state-dir", join(directory, "runner")],
      ...["--provider", "faux", "--model", "faux-1"],
    ],
    {
      stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...withoutHostAdmEnvironment(),
        TMUX_TMPDIR: agent.env.TMUX_TMPDIR,
      },
    },
  );
  for await (const line of createInterface({ input: agent.runner.stdout })) {
    const ready = JSON.parse(line);
    if (!ready.ready) continue;
    agent.url = ready.url;
    break;
  }
  agent.runner.stdout.resume();
  await onRunner(agent, "", "PUT", config);
  const start = spawn(join(image, "adm-claude"), ["start", "--task"], {
    env: agent.env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  start.stdin.end(task);
  const [code] = await once(start, "close");
  agent.phase = code === 0 ? "ready" : "failed";
}

async function onRunner(agent, path, method = "GET", body) {
  const response = await fetch(
    `${agent.url}/v1/workspaces/${agent.id}${path}`,
    {
      method,
      headers: { "content-type": "application/json" },
      body: body && JSON.stringify(body),
    },
  );
  return { status: response.status, body: await response.json() };
}

async function stopAgent(agent) {
  agent.phase = "deleted";
  agent.runner?.kill();
  if (agent.env)
    await run("tmux", ["kill-server"], { env: agent.env }).catch(() => {});
}

const record = ({ id, name, phase, repository }) => ({
  id,
  name,
  phase,
  repository,
  role: "coding",
  harness: "claude",
});

const server = createServer(async (request, response) => {
  let text = "";
  for await (const chunk of request) text += chunk;
  const { command, name, ...options } = text ? JSON.parse(text) : {};
  if (request.url === "/calls") return json(response, 200, calls);
  calls.push({ at: new Date().toISOString(), command, name, ...options });
  if (command === "create") {
    let agent = agents.get(name);
    if (!agent || agent.phase === "deleted") {
      const id = options.operationId.replaceAll("-", "");
      agent = { id, name, phase: "queued", repository: options.repo };
      agents.set(name, agent);
      const started = new Promise((resolve) => setTimeout(resolve, queueMs))
        .then(() => {
          if (agent.phase === "deleted") return;
          agent.phase = "provisioning";
          return startAgent(agent, options.prompt);
        })
        .catch((error) => {
          console.error(error);
          agent.phase = "failed";
        });
      // The real create returns a queued agent at once, and waits for others.
      if (!queueMs) await started;
    }
    return json(response, 200, record(agent));
  }
  if (command === "list")
    return json(
      response,
      200,
      [...agents.values()]
        .filter(({ phase }) => phase !== "deleted")
        .map(record),
    );
  const agent = agents.get(name);
  if (!agent)
    return json(response, 404, {
      error: { message: `workspace not found: ${name}` },
    });
  if (command === "status") {
    const runtime =
      agent.phase === "ready"
        ? (await onRunner(agent, "/runtime-status")).body
        : undefined;
    return json(response, 200, {
      workspace: { ...record(agent), runtime_status: runtime },
      agent: runtime?.activity ?? { status: "unavailable" },
    });
  }
  if (command === "destroy") {
    await stopAgent(agent);
    return json(response, 200, record(agent));
  }
  if (agent.phase !== "ready")
    return json(response, 409, {
      error: { message: `workspace ${name} is ${agent.phase}, not ready` },
    });
  if (command === "exec")
    return json(response, 200, { env: agent.env, cwd: agent.cwd });
  const { status, body } = await onRunner(
    agent,
    options.path,
    options.method,
    options.body,
  );
  json(response, status, body);
});
server.requestTimeout = 0;
console.log(
  `stand-in at ${await listen(server, Number(process.argv[2] ?? 0))}`,
);

for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    await Promise.all([...agents.values()].map(stopAgent));
    process.exit(0);
  });
