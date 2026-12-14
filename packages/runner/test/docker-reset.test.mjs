// TASK-87: Docker's state lives on the engine Pod's scratch disk, so it is
// gone whenever that Pod is replaced (a move to another node, adm update
// --workspace). A coding agent is told once Docker was reset, in its own
// terms; caches and node_modules need no notice because tools rebuild them.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

// The prompt sections in effect for the next request, as one string. The
// transcript outlives a runner restart, so one counter spans both runners.
let lastSeq = 0;
const systemPrompt = async (runner, requestId) => {
  await runner.request("/input", "POST", {
    message: "/faux-inspect-system-prompt",
    requestId,
  });
  const event = await runner.event(
    (event) =>
      event.kind === "assistant" && event.data.text.includes('"sections"'),
    lastSeq,
  );
  lastSeq = event.seq;
  return Object.values(JSON.parse(event.data.text).at(-1).content).join("\n");
};

test(
  "a coding agent is told once Docker was reset, and not on a fresh workspace or a container restart",
  { timeout: 90000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.runner?.stop();
      await holder.lifecycle?.close();
      holder.authority?.close();
      if (holder.directory) await rm(holder.directory, { recursive: true });
    });
    lastSeq = 0;
    holder.directory = await mkdtemp(join(tmpdir(), "adm-docker-reset-"));
    const dockerDir = join(holder.directory, "workspace-docker");
    const bin = join(holder.directory, "bin");
    await mkdir(dockerDir, { recursive: true });
    await mkdir(bin, { recursive: true });
    const socket = join(dockerDir, "docker.sock");
    const engineId = join(holder.directory, "engine-id");
    // The engine's ID lives in its data root, so a new data root is a new ID.
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh\n[ "$1 $2 $3" = "info --format {{.ID}}" ] || exit 2\n[ -e "${socket}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }\ncat "${engineId}"\n`,
    );
    await chmod(join(bin, "docker"), 0o755);
    const startEngine = async (id) => {
      await rm(socket, { force: true });
      await writeFile(engineId, `${id}\n`);
      await writeFile(socket, "");
    };
    holder.authority = createServer((request, response) =>
      response.writeHead(404, { "content-type": "application/json" }).end("{}"),
    ).listen(0, "127.0.0.1");
    await once(holder.authority, "listening");
    holder.lifecycle = await startPodLifecycle({
      authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
    });
    const env = {
      DOCKER_HOST: `unix://${socket}`,
      PATH: `${bin}:${process.env.PATH}`,
    };
    const start = () =>
      startPodRunner(holder.directory, holder.lifecycle, {
        id: "coder",
        name: "coder",
        role: "coding",
        env,
      });

    await startEngine("engine-a");
    holder.runner = await start();
    assert.doesNotMatch(
      await systemPrompt(holder.runner, "fresh"),
      /Docker was reset/,
      "a new workspace's first engine is not a reset",
    );

    // Only the runner's container restarts: same engine, no notice.
    await holder.runner.stop();
    holder.runner = await start();
    assert.doesNotMatch(
      await systemPrompt(holder.runner, "restart"),
      /Docker was reset/,
    );

    // The engine Pod is replaced: a new data root, a new engine ID.
    await startEngine("engine-b");
    const reset = await systemPrompt(holder.runner, "reset");
    assert.match(
      reset,
      /Docker was reset at \d{4}-\d\d-\d\dT[\d:.]+Z: containers, images and volumes/,
    );
    assert.match(reset, /re-seed/);
    // The same text stays while it is true, so the prompt stays cacheable.
    const notice = reset.match(/Docker was reset at \S+Z/)[0];
    assert.ok((await systemPrompt(holder.runner, "after")).includes(notice));

    // The engine is unreachable (starting up): no claim either way.
    await rm(socket);
    assert.ok((await systemPrompt(holder.runner, "down")).includes(notice));
  },
);

test("a bot is never told about Docker", { timeout: 60000 }, async (t) => {
  const holder = {};
  t.after(async () => {
    await holder.runner?.stop();
    await holder.lifecycle?.close();
    holder.authority?.close();
    if (holder.directory) await rm(holder.directory, { recursive: true });
  });
  lastSeq = 0;
  holder.directory = await mkdtemp(join(tmpdir(), "adm-docker-reset-bot-"));
  holder.authority = createServer((request, response) =>
    response.writeHead(404, { "content-type": "application/json" }).end("{}"),
  ).listen(0, "127.0.0.1");
  await once(holder.authority, "listening");
  holder.lifecycle = await startPodLifecycle({
    authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
  });
  holder.runner = await startPodRunner(holder.directory, holder.lifecycle, {
    id: "bot",
    name: "bot",
    role: "bot",
  });
  assert.doesNotMatch(await systemPrompt(holder.runner, "bot"), /Docker/);
});
