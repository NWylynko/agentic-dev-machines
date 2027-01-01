// ADM-195: a Pod's Claude boot that failed because only provider-auth was away
// runs again once provider-auth is back. The runner's own calls all succeed
// meanwhile, so it can't know: the lifecycle remembers whom it turned away and
// tells them, once. Real lifecycle, provider-auth, runner, adm-after-lease,
// adm-claude and pinned Claude; the cluster and Anthropic are fakes.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { startCluster } from "../../external-mcp/test/fixture.mjs";
import { CLAUDE_RESUME_PROMPT } from "../src/claude-resume.ts";
import {
  claudeLoginPush,
  createProviderAuthAuthority,
  createRearmingProviderAuth,
} from "../src/provider-auth-authority.ts";
import { until } from "./claude-pod.mjs";
import { unusedFixedPort } from "./fixed-port.mjs";
import { startRunner } from "./http-fixture.mjs";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });
const POD_UID = "8b7dcaa0-fb7b-4e43-a668-23a2ae131a0a";
const HOUR = 3600_000;

/** A cluster with one Claude Code agent, whose Pod isn't running yet. */
async function installation(t) {
  const holder = {};
  const directory = await mkdtemp(join(tmpdir(), "adm-boot-provider-auth-"));
  const [authorityPort, lifecyclePort, runtimePort] = await Promise.all([
    unusedFixedPort(),
    unusedFixedPort(),
    unusedFixedPort(),
  ]);
  const env = {
    PATH: `${imageDir}:${process.env.PATH}`,
    HOME: directory,
    TMUX_TMPDIR: join(directory, "tmux"),
  };
  // Before the cluster's own cleanup, which ends the lifecycle.
  t.after(async () => {
    if (!t.passed)
      console.log(
        `runner:\n${holder.runner?.errors}\nlifecycle:\n${holder.cluster?.lifecycleLog.stderr}\nprovider-auth:\n${holder.log?.join("\n")}`,
      );
    await run("tmux", ["kill-server"], { env }).catch(() => {});
    await holder.runner?.stop();
    await holder.authority?.close();
    for (const server of [holder.model?.server, holder.anthropic])
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    await rm(directory, { recursive: true, maxRetries: 10 });
  });
  await mkdir(join(directory, "tmux"));
  const model = (holder.model = startTuiFake());
  const anthropic = (holder.anthropic = createServer((_, response) =>
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        account: { uuid: "account" },
        organization: { uuid: "org", organization_type: "claude_max" },
      }),
    ),
  ));
  for (const server of [model.server, anthropic]) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  const world = {
    authorityPort,
    /** What Anthropic answers to a refresh of the login. */
    refresh: async () => {
      throw new Error("no refresh is due");
    },
    log: (holder.log = []),
  };
  const authPath = join(directory, "provider-auth", "auth.json");
  world.login = async (expiresInMs) => {
    await mkdir(join(directory, "provider-auth"), { recursive: true });
    await writeFile(
      authPath,
      JSON.stringify({
        claude: {
          type: "oauth",
          access: "fake-access-1",
          refresh: "fake-refresh-1",
          expires: Date.now() + expiresInMs,
        },
      }),
      { mode: 0o600 },
    );
  };
  await world.login(8 * HOUR);
  const lifecycleUrl = `http://127.0.0.1:${lifecyclePort}`;
  world.providerAuthStarts = async () => {
    holder.authority = await createRearmingProviderAuth({
      readOwnerEpoch: async () =>
        (await (await fetch(`${lifecycleUrl}/health`)).json()).ownerEpoch,
      createAuthority: (ownerGuard) =>
        createProviderAuthAuthority({
          authPath,
          ownerGuard,
          claudeProfileUrl: `http://127.0.0.1:${anthropic.address().port}/`,
          claudeOAuth: {
            name: "Claude Code",
            login: async () => assert.fail("nobody logs in"),
            refresh: () => world.refresh(),
            toAuth: async (credential) => ({ apiKey: credential.access }),
          },
          pushClaudeLogin: claudeLoginPush(lifecycleUrl),
          log: (line) => world.log.push(line),
        }),
      log: (line) => world.log.push(line),
    });
    holder.authority.server.listen(authorityPort, "127.0.0.1");
    await once(holder.authority.server, "listening");
  };
  world.providerAuthStops = async () => {
    await holder.authority.close();
    holder.authority = undefined;
  };
  await world.providerAuthStarts();

  const cluster = (holder.cluster = await startCluster(t, {
    lifecycleEnv: {
      ADM_PROVIDER_AUTH_URL: `http://127.0.0.1:${authorityPort}`,
    },
    lifecyclePort,
    runtimeStatusPort: runtimePort,
  }));
  world.cluster = cluster;
  const created = await cluster.client(
    [
      ...["create", "agent", "--harness", "claude", "--prompt", "unused"],
      ...["--no-repositories", "--no-attach", "--json"],
    ],
    {},
  );
  assert.equal(created.code, 0, created.stderr);
  const { id, namespace } = JSON.parse(created.stdout);

  const checkout = join(directory, "checkout");
  const state = join(directory, "claude");
  const tokenFile = join(directory, "token");
  const workspaceConfig = join(directory, "workspace.json");
  await mkdir(checkout);
  // Claude ran here before this Pod.
  await mkdir(state);
  await writeFile(join(state, "enabled"), "");
  await writeFile(tokenFile, `pod-of:${namespace}\n`, { mode: 0o600 });
  await writeFile(
    workspaceConfig,
    JSON.stringify({
      id,
      name: "agent",
      role: "coding",
      environment: "pod",
      localRoot: join(directory, "repos"),
      model: { provider: "faux", id: "faux-1" },
      harness: "claude",
      cwd: checkout,
    }),
  );
  const boots = join(directory, "boots");
  const afterLease = join(directory, "after-lease");
  await writeFile(
    afterLease,
    `#!/bin/sh\necho boot >> ${boots}\nexec adm-after-lease\n`,
  );
  await chmod(afterLease, 0o755);
  Object.assign(env, {
    ADM_LIFECYCLE_URL: lifecycleUrl,
    ADM_LIFECYCLE_TOKEN_FILE: tokenFile,
    ADM_WORKSPACE_CONFIG: workspaceConfig,
    ADM_CLAUDE_STATE: state,
    ADM_GIT_IDENTITY_FILE: join(directory, "gitconfig"),
    GH_TOKEN: "fixture",
    ADM_GITHUB_API_URL: lifecycleUrl,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
  const request = async (suffix, method, body) =>
    (
      await holder.runner.request(
        `/v1/workspaces/${id}${suffix}`,
        method,
        body,
        undefined,
        `pod-of:${namespace}`,
      )
    ).body;
  const claudeUp = () =>
    run("tmux", ["has-session", "-t", "=claude"], { env }).then(
      () => true,
      () => false,
    );
  return Object.assign(world, {
    model,
    state,
    request,
    claudeUp,
    podStarts: async () => {
      holder.runner = await startRunner(join(directory, "state"), env, {
        port: runtimePort,
        tokenFile,
        workspaceConfigFile: workspaceConfig,
        lifecycleUrl,
        podUid: POD_UID,
        afterLeaseCommand: afterLease,
      });
    },
    podDies: async () => {
      const { stdout } = await run(
        "tmux",
        ["display-message", "-p", "-t", "=claude:", "#{pane_pid}"],
        { env },
      );
      process.kill(Number(stdout), "SIGKILL");
      await run("tmux", ["kill-server"], { env });
      await holder.runner.stop();
      await rm(boots);
    },
    boots: async () =>
      (await readFile(boots, "utf8").catch(() => "")).split("boot").length - 1,
    bootFailure: async () => {
      await until(
        () => /after_lease_command_failed/.test(holder.runner.errors),
        "the boot to fail",
        45_000,
      );
      return (await request("")).error;
    },
    claudeIdle: () =>
      until(
        async () => (await claudeUp()) && (await request("")).status === "idle",
        "Claude idle",
      ),
    /** The next successful renewals of the runner's lease, 10 s apart. */
    renewals: async (count) => {
      const lease = async () =>
        (
          await run("python3", [
            "-c",
            "import sqlite3,sys;print(sqlite3.connect(sys.argv[1]).execute('SELECT expires_at FROM runtime_leases').fetchone()[0])",
            cluster.database,
          ])
        ).stdout;
      for (let seen = await lease(), left = count; left; left--)
        seen = await until(async () => {
          const now = await lease();
          return now !== seen && now;
        }, "a lease renewal");
    },
    /** The runner itself saw no outage of the lifecycle. */
    sawNoOutage: () =>
      assert.doesNotMatch(holder.runner.errors, /lifecycle_reconnected/),
  });
}

describe(
  "a Claude boot that provider-auth failed",
  { skip, concurrency: 6 },
  () => {
    test("runs again once provider-auth is back, and only once", async (t) => {
      const world = await installation(t);
      await world.providerAuthStops();
      await world.podStarts();
      assert.match(
        await world.bootFailure(),
        /provider authentication authority is unavailable.*it runs again when provider-auth is back/s,
      );
      await world.providerAuthStarts();
      await world.claudeIdle();
      assert.equal(await world.boots(), 2);

      // Away again while nobody boots: nothing runs again after it.
      await world.providerAuthStops();
      await world.providerAuthStarts();
      await world.renewals(1);
      assert.equal(await world.boots(), 2);
      world.sawNoOutage();
    });

    test("doesn't run again before provider-auth is back", async (t) => {
      const world = await installation(t);
      await world.providerAuthStops();
      await world.podStarts();
      await world.bootFailure();
      // The runner's lease goes on being renewed (TASK-94).
      await world.renewals(2);
      assert.equal(await world.boots(), 1);
      assert.equal(await world.claudeUp(), false);
      await world.providerAuthStarts();
      await world.claudeIdle();
      assert.equal(await world.boots(), 2);
      world.sawNoOutage();
    });

    test("doesn't loop on a login that fails, and says why", async (t) => {
      const world = await installation(t);
      await world.providerAuthStops();
      await world.login(60_000);
      world.refresh = async () => {
        throw new Error("HTTP 500: overloaded");
      };
      await world.providerAuthStarts();
      await world.podStarts();
      assert.match(
        await world.bootFailure(),
        /claude: token refresh failed \(HTTP 500: overloaded\)/,
      );
      await world.renewals(1);
      assert.equal(await world.boots(), 1);

      // A refresh that works tells every Claude workspace, as always.
      world.refresh = async () => ({
        type: "oauth",
        access: "fake-access-2",
        refresh: "fake-refresh-2",
        expires: Date.now() + 8 * HOUR,
      });
      const { status } = await fetch(
        `http://127.0.0.1:${world.authorityPort}/v1/runtime/claude/credentials`,
        { method: "POST" },
      );
      assert.equal(status, 200);
      await world.claudeIdle();
      assert.equal(await world.boots(), 2);
    });

    test("doesn't loop on a login that hangs", async (t) => {
      const world = await installation(t);
      await world.providerAuthStops();
      await world.login(60_000);
      let answer;
      const hangs = new Promise((resolve) => (answer = resolve));
      world.refresh = async () => {
        await hangs;
        throw new Error("the test is over");
      };
      t.after(answer);
      await world.providerAuthStarts();
      await world.podStarts();
      // The lifecycle and the boot each wait 30 s for the login.
      await world.bootFailure();
      await world.renewals(1);
      assert.equal(await world.boots(), 1);
      answer();
    });

    test("runs again after a lifecycle restart that the runner never saw", async (t) => {
      const world = await installation(t);
      await world.providerAuthStops();
      await world.podStarts();
      await world.bootFailure();
      await world.cluster.restartLifecycle();
      await world.providerAuthStarts();
      await world.claudeIdle();
      assert.equal(await world.boots(), 2);
      world.sawNoOutage();
    });

    test("carries a cut-off turn on exactly once when it runs again", async (t) => {
      const world = await installation(t);
      await world.podStarts();
      await world.claudeIdle();
      const sent = await world.request("/input", "POST", {
        message: "HOLD this job",
      });
      assert.equal(sent.status, "admitted", JSON.stringify(sent));
      const prompts = async () =>
        (await world.request("/history?last=50")).events
          .filter(({ kind }) => kind === "user")
          .map(({ text }) => text);
      await until(
        async () => (await prompts()).includes("HOLD this job"),
        "the prompt in Claude's transcript",
      );
      await world.podDies();
      await world.providerAuthStops();
      await world.podStarts();
      await world.bootFailure();
      await world.providerAuthStarts();
      await until(async () => (await prompts()).length > 1, "the turn goes on");
      await world.claudeIdle();
      assert.equal(await world.boots(), 2);
      const after = await prompts();
      assert.equal(after.length, 2, JSON.stringify(after));
      assert.equal(after[0], "HOLD this job");
      assert.ok(after[1].startsWith(CLAUDE_RESUME_PROMPT), after[1]);
    });
  },
);
