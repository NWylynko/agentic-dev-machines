// TASK-314: a Claude Code agent hears what a Pi agent hears about its own
// workspace (disk nearly full, Docker reset), in the same words. Pi has them
// as prompt sections (disk-full.test.mjs, docker-reset.test.mjs, whose fake
// df and docker this reuses); the runner renders the same notes for Claude at
// /notes, and Claude's UserPromptSubmit hook (image/adm-claude-notes) adds
// each one to the turn after it changes. Two real Pod runners (Pi with the
// faux model, Claude Code) share the fake df and Docker engine; real
// adm-claude and claude against the fake Anthropic API.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { claudePod } from "./claude-pod.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

test(
  "a Claude Code agent is told its disk is nearly full or Docker was reset, in the words a Pi agent gets",
  { skip, timeout: 180000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.claude?.stop();
      await holder.pi?.stop();
      await holder.claudeRunner?.stop();
      for (const server of [holder.front, holder.api?.server, holder.authority])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      await holder.lifecycle?.close();
      if (holder.directory)
        await rm(holder.directory, { recursive: true, maxRetries: 10 });
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-claude-notes-"),
    ));
    const work = join(directory, "volume");
    const scratch = join(directory, "scratch");
    const bin = join(directory, "bin");
    const dockerDir = join(directory, "docker");
    for (const dir of [
      join(work, "home", "promo-video"),
      scratch,
      bin,
      dockerDir,
    ])
      await mkdir(dir, { recursive: true });
    await writeFile(
      join(work, "home", "promo-video", "cut.mp4"),
      Buffer.alloc(3 << 20),
    );
    // disk-full.test.mjs's df: used KiB of an 8Gi volume and a 16Gi scratch.
    const usage = (name) => join(directory, `${name}-used-kib`);
    await writeFile(
      join(bin, "df"),
      `#!/bin/sh\n[ "$1" = -Pk ] || exit 2\ncase "$2" in\n  ${work}) used=$(cat "${usage("work")}"); size=8388608 ;;\n  ${scratch}) used=$(cat "${usage("scratch")}"); size=16777216 ;;\n  *) exit 1 ;;\nesac\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x %s %s %s %s%% %s\\n' "$size" "$used" $((size-used)) $((used*100/size)) "$2"\n`,
    );
    await writeFile(usage("work"), String(1 << 20));
    await writeFile(usage("scratch"), String(1 << 20));
    // docker-reset.test.mjs's docker: a new engine is a new ID.
    const socket = join(dockerDir, "docker.sock");
    const engineId = join(directory, "engine-id");
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh\n[ "$1 $2 $3" = "info --format {{.ID}}" ] || exit 2\n[ -e "${socket}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; }\ncat "${engineId}"\n`,
    );
    for (const name of ["df", "docker"]) await chmod(join(bin, name), 0o755);
    const startEngine = async (id) => {
      await rm(socket, { force: true });
      await writeFile(engineId, `${id}\n`);
      await writeFile(socket, "");
    };
    await startEngine("engine-a");

    holder.authority = createServer((request, response) =>
      response.writeHead(404, { "content-type": "application/json" }).end("{}"),
    ).listen(0, "127.0.0.1");
    await once(holder.authority, "listening");
    const lifecycle = (holder.lifecycle = await startPodLifecycle({
      authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
    }));
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      ADM_WORK_VOLUME: work,
      ADM_SCRATCH: scratch,
      DOCKER_HOST: `unix://${socket}`,
    };

    // A Pi coding agent: its prompt sections for the next request.
    holder.pi = await startPodRunner(directory, lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
      env,
    });
    let piSeq = 0;
    const piSections = async (requestId) => {
      await holder.pi.request("/input", "POST", {
        message: "/faux-inspect-system-prompt",
        requestId,
      });
      const event = await holder.pi.event(
        (event) =>
          event.kind === "assistant" && event.data.text.includes('"sections"'),
        piSeq,
      );
      piSeq = event.seq;
      return Object.values(JSON.parse(event.data.text).at(-1).content).join(
        "\n",
      );
    };

    // A Claude Code coding agent: its runner, and Claude driven by adm-claude
    // as the lifecycle and the Pod would.
    const claudeRoot = join(directory, "claude-pod");
    const checkout = join(claudeRoot, "checkout");
    await mkdir(checkout, { recursive: true });
    const claudeState = join(claudeRoot, "state");
    holder.claudeRunner = await startPodRunner(directory, lifecycle, {
      id: "claude",
      name: "claude",
      role: "coding",
      harness: "claude",
      cwd: checkout,
      env: {
        ...env,
        ADM_CLAUDE_STATE: claudeState,
        TMUX_TMPDIR: join(claudeRoot, "tmux"),
      },
    });
    holder.api = startTuiFake();
    await new Promise((resolve) =>
      holder.api.server.listen(0, "127.0.0.1", resolve),
    );
    // Claude's login and connectors; the rest from the Pod lifecycle fixture.
    holder.front = createServer(async (request, response) => {
      for await (const _ of request);
      const send = (status, value) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(value));
      if (request.url === "/v1/runtime/claude/credentials")
        return send(200, {
          accessToken: "sk-ant-oat01-fixture",
          expiresAt: Date.now() + 8 * 3600_000,
          scopes: [
            "user:inference",
            "user:profile",
            "user:sessions:claude_code",
          ],
          subscriptionType: "max",
          oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
        });
      if (request.url === "/v1/runtime/connectors/catalog")
        return send(200, []);
      send(404, { error: { message: `unexpected ${request.url}` } });
    }).listen(0, "127.0.0.1");
    await once(holder.front, "listening");
    holder.claude = await claudePod({
      root: claudeRoot,
      apiPort: holder.api.server.address().port,
      env: {
        ADM_LIFECYCLE_URL: `http://127.0.0.1:${holder.front.address().port}`,
        ADM_LIFECYCLE_TOKEN_FILE: holder.claudeRunner.tokenFile,
        ADM_WORKSPACE_CONFIG: holder.claudeRunner.workspaceConfig,
        ADM_CLAUDE_STATE: claudeState,
        ADM_RUNTIME_PORT: new URL(holder.claudeRunner.url).port,
      },
    });
    const claude = holder.claude;
    const nearlyFull = /This workspace's (volume|scratch disk) is \d+% full/;

    // Below the threshold, first engine: neither harness hears anything.
    assert.doesNotMatch(await piSections("pi-quiet"), nearlyFull);
    assert.doesNotMatch(await piSections("pi-quiet-2"), /Docker was reset/);
    await claude.admClaude(["start", "--task"], "FIRST JOB");
    const first = await claude.requestWith("FIRST JOB", "the first prompt");
    assert.doesNotMatch(first, nearlyFull);
    assert.doesNotMatch(first, /Docker was reset/);
    await claude.idle();

    // The volume at 90%: Claude's next turn has Pi's note, byte for byte.
    await writeFile(usage("work"), String(Math.ceil(8388608 * 0.9)));
    const piFull = (await piSections("pi-full")).match(
      /This workspace's volume is 90% full[^\n]*/,
    )?.[0];
    assert.ok(piFull, "Pi has the note");
    assert.match(piFull, /Largest in ~: promo-video/);
    await claude.prompt("SECOND JOB");
    assert.ok(
      (await claude.requestWith("SECOND JOB", "the second prompt")).includes(
        piFull,
      ),
      "Claude has the same note",
    );
    await claude.idle();

    // Docker reset: the same notice, with the same time, in both.
    await startEngine("engine-b");
    const piReset = (await piSections("pi-reset")).match(
      /Docker was reset at \S+Z: [^\n]*/,
    )?.[0];
    assert.ok(piReset, "Pi has the notice");
    await claude.prompt("THIRD JOB");
    const third = await claude.requestWith("THIRD JOB", "the third prompt");
    assert.ok(third.includes(piReset), "Claude has the same notice");
    await claude.idle();

    // Nothing changed: Claude is not told again (its context keeps them).
    await claude.prompt("FOURTH JOB");
    const fourth = await claude.requestWith("FOURTH JOB", "the fourth prompt");
    assert.equal(
      fourth.split(piReset).length - 1,
      1,
      "the notice is given once",
    );
    assert.equal(fourth.split(piFull).length - 1, 1, "the note is given once");
    await claude.idle();

    // Room again: Pi drops the note; Claude is told it no longer applies.
    await writeFile(usage("work"), String(1 << 20));
    assert.doesNotMatch(await piSections("pi-room"), nearlyFull);
    await claude.prompt("FIFTH JOB");
    assert.match(
      await claude.requestWith("FIFTH JOB", "the fifth prompt"),
      /This workspace's disks are no longer nearly full\./,
    );
    await claude.idle();

    // A Pi agent's runner refuses the route: Pi has the notes in its prompt.
    assert.equal((await holder.pi.request("/notes")).status, 409);
  },
);
