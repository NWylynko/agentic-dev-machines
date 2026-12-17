// ADM-195: a Claude Code agent comes back by itself after a Pod restart even
// when its first boot fails. The runner runs image/adm-after-lease once it
// holds its lease, and that runs `adm-claude boot`, whose first lifecycle
// calls go through provider-auth. Right after a lifecycle restart,
// provider-auth is often still restarting, so the lifecycle answers 503 and
// boot fails. Live 2026-12-16 and 2026-12-17: every Claude agent stayed dead
// until someone ran `adm-claude boot` by hand. The runner now re-runs the
// after-lease command with backoff until it succeeds. Real runner,
// adm-after-lease, adm-claude, claude and tmux; only the lifecycle and
// Anthropic are fakes.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { claudePod, until } from "./claude-pod.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });
const imageDir = new URL("../../../image/", import.meta.url).pathname;

/**
 * A Claude Code workspace whose runner runs the real adm-after-lease. Its
 * Pod-helper routes (Claude's login, the connector catalog) answer 503 as the
 * lifecycle does while provider-auth is down, until `front.failing` is false.
 */
async function claudeWorkspace(t, { enabled }) {
  const holder = {};
  t.after(async () => {
    await holder.claude?.stop();
    await holder.runner?.stop();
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
    join(tmpdir(), "adm-claude-boot-retry-"),
  ));
  const root = join(directory, "pod");
  const checkout = join(root, "checkout");
  const state = join(root, "state");
  await mkdir(checkout, { recursive: true });
  // Started here before the Pod restarted (adm-claude's marker).
  if (enabled) {
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "enabled"), "");
  }
  const front = {
    failing: true,
    requests: [],
  };
  holder.front = createServer(async (request, response) => {
    for await (const _ of request);
    front.requests.push(request.url);
    const send = (status, value) =>
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(value));
    if (front.failing)
      return send(503, {
        error: {
          code: "PROVIDER_AUTH_UNAVAILABLE",
          message: "provider authentication authority is unavailable",
        },
      });
    if (request.url === "/v1/runtime/claude/credentials")
      return send(200, {
        accessToken: "sk-ant-oat01-fixture",
        expiresAt: Date.now() + 8 * 3600_000,
        scopes: ["user:inference", "user:profile", "user:sessions:claude_code"],
        subscriptionType: "max",
        oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
      });
    if (request.url === "/v1/runtime/connectors/catalog") return send(200, []);
    send(404, { error: { message: `unexpected ${request.url}` } });
  }).listen(0, "127.0.0.1");
  await once(holder.front, "listening");
  const frontUrl = `http://127.0.0.1:${holder.front.address().port}`;
  holder.api = startTuiFake();
  await new Promise((resolve) =>
    holder.api.server.listen(0, "127.0.0.1", resolve),
  );
  // The runner's own connector requests, which the lifecycle fixture proxies;
  // the front sees only what the Pod's helpers ask.
  holder.authority = createServer((request, response) =>
    response.writeHead(404, { "content-type": "application/json" }).end("{}"),
  ).listen(0, "127.0.0.1");
  await once(holder.authority, "listening");
  const lifecycle = (holder.lifecycle = await startPodLifecycle({
    authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
  }));
  const id = "claude-boot";
  // startPodRunner writes the Pod's token and workspace.json here.
  const runnerDirectory = join(directory, id);
  const env = {
    PATH: `${imageDir}:${process.env.PATH}`,
    HOME: root,
    TMUX_TMPDIR: join(root, "tmux"),
    ADM_CLAUDE_STATE: state,
    ADM_LIFECYCLE_URL: frontUrl,
    ADM_LIFECYCLE_TOKEN_FILE: join(runnerDirectory, "projected-token"),
    ADM_WORKSPACE_CONFIG: join(runnerDirectory, "workspace.json"),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${holder.api.server.address().port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    // adm-git-identity runs too: never at the real GitHub or /workspace.
    GH_TOKEN: "",
    ADM_GITHUB_API_URL: frontUrl,
    ADM_GIT_IDENTITY_FILE: join(directory, "gitconfig"),
  };
  await mkdir(env.TMUX_TMPDIR, { recursive: true });
  // The same tmux server and state, for reading Claude and stopping it.
  holder.claude = await claudePod({
    root,
    apiPort: holder.api.server.address().port,
    env: {
      ADM_CLAUDE_STATE: state,
      ADM_WORKSPACE_CONFIG: env.ADM_WORKSPACE_CONFIG,
    },
  });
  holder.runner = await startPodRunner(directory, lifecycle, {
    id,
    name: "claude-boot",
    role: "coding",
    harness: "claude",
    model: false,
    cwd: checkout,
    env,
    afterLeaseCommand: join(imageDir, "adm-after-lease"),
  });
  const runner = holder.runner;
  return {
    front,
    state,
    runner,
    claude: holder.claude,
    activity: async () =>
      (await runner.request("/runtime-status")).body.activity,
    claudeLog: () =>
      readFile(join(state, "claude.log"), "utf8").catch(() => ""),
  };
}

test(
  "an enabled Claude Code agent whose boot fails while provider-auth is down comes back by itself",
  { skip, timeout: 180000 },
  async (t) => {
    const w = await claudeWorkspace(t, { enabled: true });
    // Every failed boot is logged with its reason, and status says it is
    // starting and being retried, not a bare "tmux session claude ended".
    await until(
      async () =>
        ((await w.claudeLog()).match(/boot attempt \d+ failed/g) ?? [])
          .length >= 2,
      "two failed boots in claude.log",
    );
    const log = await w.claudeLog();
    assert.match(
      log,
      /boot attempt 1 failed: adm-claude-mcp: provider authentication authority is unavailable; the runner retries it/,
    );
    assert.match(log, /boot attempt 2 failed/);
    const retrying = await w.activity();
    assert.equal(retrying.status, "error");
    assert.match(
      retrying.error,
      /^Claude Code is starting: boot attempt \d+ failed at \S+ \(adm-claude-mcp: provider authentication authority is unavailable\); the runner retries it/,
    );
    assert.match(w.runner.errors, /after_lease_command_failed.*"retryInMs"/);

    // provider-auth is back: the next attempt starts Claude, with no one
    // running anything by hand.
    w.front.failing = false;
    await w.claude.idle();
    assert.equal((await until(w.activity, "status")).status, "idle");
    assert.match(
      await w.claudeLog(),
      /boot attempt \d+ started Claude Code after \d+ failed attempts/,
    );
    assert.match(w.runner.errors, /after_lease_command_succeeded/);
  },
);

test(
  "a Claude Code agent that was never enabled is never booted",
  { skip, timeout: 60000 },
  async (t) => {
    const w = await claudeWorkspace(t, { enabled: false });
    w.front.failing = false;
    await until(
      () => /after_lease_command_succeeded/.test(w.runner.errors),
      "the after-lease command finished",
    );
    assert.doesNotMatch(w.runner.errors, /after_lease_command_failed/);
    // Boot stopped at its enabled check: no Claude login, no connectors.
    assert.deepEqual(
      w.front.requests.filter((url) => url.startsWith("/v1/runtime/claude/")),
      [],
    );
    assert.deepEqual(
      w.front.requests.filter((url) =>
        url.startsWith("/v1/runtime/connectors/"),
      ),
      [],
    );
    assert.equal((await w.activity()).status, "unavailable");
    assert.equal(await w.claudeLog(), "");
  },
);
