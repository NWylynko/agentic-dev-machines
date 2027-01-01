import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { nextHistoryEvent } from "../packages/runner/test/attach-stream.ts";

const [binary] = process.argv.slice(2);
assert.ok(binary, "adm binary path is required");
const root = await mkdtemp(join(tmpdir(), "adm-bot-pod-prompt-"));
const exec = promisify(execFile);
const workspaceId = "bot-pod-prompt-001";
const namespace = "adm-bot-pod-prompt";
const podName = "workspace-bot";
const podUid = "00000000-0000-4000-8000-000000000001";
const lifecycleToken = "fixture-lifecycle-token";
const runtimeToken = "fixture-pod-runtime-token";
const tokenFile = join(root, "pod-token");
const configFile = join(root, "workspace.json");
await writeFile(tokenFile, `${runtimeToken}\n`, { mode: 0o600 });

const workspace = {
  id: workspaceId,
  name: "fixture-bot",
  role: "bot",
  namespace,
  phase: "ready",
  image: "adm-dev:test",
  storage_class: "adm-replicated",
  storage_size: "1Gi",
  cpu: "1",
  memory: "1Gi",
  agent_enabled: true,
  repositories: false,
  catalog: {},
  model: { provider: "faux", id: "faux-1" },
  herdr_space: null,
  created_at: 1,
  last_error: null,
  runtime_status: {
    podName,
    podPhase: "Running",
    ready: true,
    activity: { status: "idle" },
    selectedModel: { provider: "faux", id: "faux-1" },
  },
};
const podRunnerConfig = {
  ...workspace,
  environment: "pod",
  localRoot: join(root, "home"),
};
delete podRunnerConfig.namespace;
await writeFile(configFile, JSON.stringify(podRunnerConfig));

const lifecycleRequests = [];
const lifecycle = createServer(async (request, response) => {
  let raw = "";
  for await (const chunk of request) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  lifecycleRequests.push({
    path: request.url,
    authorization: request.headers.authorization,
    body,
  });
  const path = new URL(request.url, "http://lifecycle").pathname;
  let status = 200;
  let value = {};
  if (path === "/health") {
    value = { status: "ok" };
  } else if (path === "/v1/workspaces") {
    if (request.headers.authorization !== `Bearer ${lifecycleToken}`) {
      status = 401;
      value = { error: { code: "UNAUTHORIZED" } };
    } else {
      value = [workspace];
    }
  } else if (path.endsWith("/runtime/authorize")) {
    if (request.headers.authorization !== `Bearer ${runtimeToken}`) {
      status = 401;
      value = { error: { code: "UNAUTHORIZED" } };
    } else {
      value = { allowed: true };
    }
  } else if (
    path.endsWith("/runtime/lease") ||
    path.endsWith("/runtime/lease/renew")
  ) {
    value = {
      workspaceId,
      holder: body.holder,
      fencingToken: 1,
      expiresAt: Math.floor(Date.now() / 1000) + 30,
    };
  } else if (path.endsWith("/runtime/check")) {
    value = { valid: true };
  } else {
    status = 404;
    value = { error: { code: "NOT_FOUND" } };
  }
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
});
await new Promise((resolve) => lifecycle.listen(0, "127.0.0.1", resolve));
const lifecycleUrl = `http://127.0.0.1:${lifecycle.address().port}`;

const kubectl = join(root, "kubectl");
await writeFile(
  kubectl,
  `#!${process.execPath}
import http from "node:http";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("secret")) {
  appendFileSync(${JSON.stringify(join(root, "secret-reads"))}, "read\\n");
  process.stdout.write(${JSON.stringify(lifecycleToken)});
} else if (args[0] === "get" && args[1] === "pod") {
  process.stdout.write(JSON.stringify({
    metadata: { name: ${JSON.stringify(podName)}, namespace: ${JSON.stringify(namespace)}, uid: ${JSON.stringify(podUid)}, labels: { "adm.dev/workspace-id": ${JSON.stringify(workspaceId)}, "app.kubernetes.io/managed-by": "adm" } },
    spec: { serviceAccountName: "adm-runtime" },
    status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] }
  }));
} else if (args[0] === "exec") {
  process.stdout.write(${JSON.stringify(runtimeToken + "\n")});
} else if (args[0] === "port-forward") {
  const upstream = new URL(${JSON.stringify("http://127.0.0.1:0")});
  upstream.port = process.env.POD_RUNTIME_PORT;
  const server = http.createServer((request, response) => {
    const proxy = http.request(new URL(request.url, upstream), { method: request.method, headers: request.headers }, (remote) => {
      response.writeHead(remote.statusCode ?? 502, remote.headers);
      remote.pipe(response);
    });
    proxy.on("error", (error) => { response.writeHead(502); response.end(String(error)); });
    request.pipe(proxy);
  });
  server.listen(0, "127.0.0.1", () => {
    process.stdout.write("Forwarding from 127.0.0.1:" + server.address().port + " -> 7432\\n");
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else {
  process.stderr.write("unexpected kubectl arguments: " + JSON.stringify(args));
  process.exit(2);
}
`,
);
await chmod(kubectl, 0o755);

const podRunner = spawn(
  process.execPath,
  [
    "packages/runner/src/main.ts",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--state-dir",
    join(root, "pod-runtime"),
    "--provider",
    "faux",
    "--model",
    "faux-1",
    "--workspace-config",
    configFile,
    "--token-file",
    tokenFile,
    "--lifecycle-url",
    lifecycleUrl,
    "--pod-uid",
    podUid,
  ],
  {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, POD_RUNTIME_PORT: "0" },
  },
);
const runnerExited = once(podRunner, "exit");
const lines = createInterface({ input: podRunner.stdout });
let runnerErrors = "";
podRunner.stderr.on("data", (chunk) => (runnerErrors += chunk));
const ready = new Promise((resolve, reject) => {
  podRunner.once("exit", (code) =>
    reject(new Error(`workspace Pod runtime exited ${code}: ${runnerErrors}`)),
  );
  lines.on("line", (line) => {
    try {
      const value = JSON.parse(line);
      if (value.ready) resolve(value);
    } catch {}
  });
});

try {
  const { url } = await ready;
  process.env.POD_RUNTIME_PORT = new URL(url).port;
  const runCli = async (args) =>
    exec(
      binary,
      [
        "--state-dir",
        join(root, "cli-state"),
        "--kubectl",
        kubectl,
        "--lifecycle-url",
        lifecycleUrl,
        "--lifecycle-token-file",
        join(root, "lifecycle-token"),
        ...args,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, POD_RUNTIME_PORT: new URL(url).port },
      },
    );
  await writeFile(join(root, "lifecycle-token"), `${lifecycleToken}\n`, {
    mode: 0o600,
  });

  const message =
    "/faux " +
    JSON.stringify({
      calls: [
        {
          tool: "sendMessage",
          args: { text: "Pod-owned bot message reached the terminal." },
        },
      ],
      answer: "Private pod diagnostic.",
    });
  const first = JSON.parse(
    (await runCli(["prompt", "fixture-bot", message, "--request-id", "fixture-id", "--json"]))
      .stdout,
  );
  const duplicate = JSON.parse(
    (await runCli(["prompt", "fixture-bot", message, "--request-id", "fixture-id", "--json"]))
      .stdout,
  );
  assert.equal(first.status, "admitted");
  assert.equal(duplicate.status, "admitted");
  assert.equal(first.submissionId, duplicate.submissionId);

  // "admitted" says only that the bot has the prompt. Its turn is over once its
  // last answer is there, which the default history must hide.
  await Promise.race([
    nextHistoryEvent(
      url,
      `/v1/workspaces/${workspaceId}`,
      (event) =>
        event.kind === "assistant" &&
        event.data.text === "Private pod diagnostic.",
      {
        diagnostics: true,
        headers: { authorization: `Bearer ${runtimeToken}` },
      },
    ),
    // Only for a turn that never gets there.
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error(`the bot's turn never ended: ${runnerErrors}`)),
        30_000,
      ).unref(),
    ),
  ]);
  const historyResponse = await fetch(
    `${url}/v1/workspaces/${workspaceId}/history?diagnostics=false`,
    { headers: { authorization: `Bearer ${runtimeToken}` } },
  );
  assert.equal(historyResponse.status, 200);
  const history = await historyResponse.json();
  assert.ok(
    history.events.some(
      (event) =>
        event.kind === "message" &&
        event.data.text === "Pod-owned bot message reached the terminal.",
    ),
  );
  assert.ok(
    history.events.every((event) =>
      ["user", "message", "status"].includes(event.kind),
    ),
    "the default bot history hides model and tool diagnostics",
  );
  assert.ok(
    lifecycleRequests.some(
      (entry) =>
        entry.path === `/v1/workspaces/${workspaceId}/runtime/authorize` &&
        entry.authorization === `Bearer ${runtimeToken}` &&
        entry.body.action === "prompt",
    ),
    "the pod identity authorizes CLI prompts through the lifecycle service",
  );
  assert.ok(
    lifecycleRequests.some((entry) => entry.path.endsWith("/runtime/lease")),
    "the pod runner acquires its durable lifecycle fence",
  );

  // TASK-244: adm prompt --wait waits for the turn this prompt started and
  // prints its final reply; a failed turn is an error; --timeout leaves a
  // still-running turn running.
  const runCliResult = async (args) => {
    try {
      const { stdout, stderr } = await runCli(args);
      return { code: 0, stdout, stderr };
    } catch (error) {
      return { code: error.code, stdout: error.stdout, stderr: error.stderr };
    }
  };
  const replied = await runCliResult(["prompt", "fixture-bot", "say hi", "--wait"]);
  assert.equal(replied.code, 0, replied.stderr);
  assert.equal(replied.stdout, "Echo: say hi\n");

  const failed = await runCliResult([
    "prompt",
    "fixture-bot",
    "/faux-fail-once boom",
    "--wait",
  ]);
  assert.equal(failed.code, 1, failed.stdout);
  assert.match(failed.stderr, /Authentication credentials are invalid \(faux injected failure\)/);

  const fifo = join(root, "hold-turn");
  await exec("mkfifo", [fifo]);
  const blocked =
    "/faux " +
    JSON.stringify({
      calls: [{ tool: "bash", args: { command: `cat ${fifo}` } }],
      answer: "Released at last.",
    });
  const started = Date.now();
  const timedOut = await runCliResult([
    "prompt",
    "fixture-bot",
    blocked,
    "--wait",
    "--timeout",
    "1s",
  ]);
  assert.equal(timedOut.code, 1, timedOut.stdout);
  assert.match(timedOut.stderr, /still running after 1s/);
  assert.ok(Date.now() - started < 20_000, "the timeout ends the wait");
  // The turn keeps running: release it and its reply arrives.
  await writeFile(fifo, "go\n");
  const released = Date.now() + 15_000;
  for (;;) {
    const replies = await fetch(
      `${url}/v1/workspaces/${workspaceId}/history?diagnostics=true&after=0&limit=1000`,
      { headers: { authorization: `Bearer ${runtimeToken}` } },
    ).then((response) => response.json());
    if (
      replies.events.some(
        (event) => event.kind === "assistant" && event.data.text === "Released at last.",
      )
    )
      break;
    assert.ok(Date.now() < released, "the timed-out turn finished on its own");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  // ADM-82: one line for a person, and --model for an agent nobody attaches to.
  const status = async () => {
    const response = await fetch(`${url}/v1/workspaces/${workspaceId}`, {
      headers: { authorization: `Bearer ${runtimeToken}` },
    });
    return (await response.json()).status;
  };
  const idle = async () => {
    const deadline = Date.now() + 15_000;
    for (let now; (now = await status()) !== "idle"; ) {
      assert.ok(Date.now() < deadline, `the bot is idle again, not ${now}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  await idle();
  const refused = await runCliResult(["prompt", "fixture-bot", "not sent", "--model", "faux/no-such-model"]);
  assert.equal(refused.code, 1, refused.stdout);
  assert.match(refused.stderr, /the prompt was not sent to fixture-bot: .*not in the configured catalog/);
  const switched = await runCliResult(["prompt", "fixture-bot", "with a model", "--model", "faux/faux-1", "--wait"]);
  assert.equal(switched.code, 0, switched.stderr);
  assert.equal(switched.stdout, "Echo: with a model\n");
  assert.ok(
    lifecycleRequests.some((entry) => entry.body.action === "model"),
    "--model goes through the runner's own model route",
  );
  assert.deepEqual(await runCliResult(["prompt", "fixture-bot", "one line"]), {
    code: 0,
    stdout: "Sent to fixture-bot\n",
    stderr: "",
  });
  await idle();
  assert.deepEqual(await runCliResult(["abort", "fixture-bot"]), {
    code: 0,
    stdout: "Aborted fixture-bot (nothing was running)\n",
    stderr: "",
  });
  assert.equal(
    JSON.parse((await runCliResult(["abort", "fixture-bot", "--json"])).stdout).id,
    workspaceId,
  );

  // A command makes several lifecycle requests and reads the operator token's
  // Secret once for all of them.
  const config = join(root, "config");
  await mkdir(join(config, "adm"), { recursive: true });
  await writeFile(
    join(config, "adm", "config.json"),
    JSON.stringify({
      lifecycle: { url: lifecycleUrl, forward: false, namespace: "adm-system", kubectl, kubeconfig: join(root, "kubeconfig") },
    }),
  );
  const before = lifecycleRequests.length;
  await exec(binary, ["prompt", "fixture-bot", "one token"], {
    env: { ...process.env, XDG_CONFIG_HOME: config },
  });
  const asOperator = lifecycleRequests
    .slice(before)
    .filter((entry) => entry.authorization === `Bearer ${lifecycleToken}`);
  assert.ok(asOperator.length > 1, JSON.stringify(asOperator));
  assert.equal(await readFile(join(root, "secret-reads"), "utf8"), "read\n");
  console.log("Pod-owned bot prompt and lifecycle routing scenario passed");
} finally {
  podRunner.kill("SIGTERM");
  await runnerExited;
  lines.close();
  await new Promise((resolve) => lifecycle.close(resolve));
  await rm(root, { recursive: true });
}
