// ADM-195: a Pod's after-lease boot that fails while the lifecycle is
// unreachable runs again, once, when the runner sees the lifecycle come back
// (a lease renewal succeeding after one failed), and Claude Code comes up. A
// boot that succeeded never runs again. No timer: the rerun rides the
// runner's own "lifecycle reachable again" event. Real runner, the image's
// adm-after-lease, adm-claude, pinned claude and tmux; the lifecycle is faked
// with an outage switch.
import "./host-environment.ts";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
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
import test from "node:test";
import { promisify } from "node:util";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { until } from "./claude-pod.mjs";
import { startRunner } from "./http-fixture.mjs";

const run = promisify(execFile);
const imageDir = new URL("../../../image/", import.meta.url).pathname;
const { skip } = await claudeUnderTest({ tmux: true });

test(
  "a failed after-lease boot runs again once when the lifecycle comes back and Claude Code starts; a successful one never reruns",
  { skip, timeout: 180_000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      // A runner that stops waits for its after-lease command.
      if (holder.held) await rm(holder.held, { force: true });
      await holder.runner?.stop();
      if (holder.env)
        await run("tmux", ["kill-server"], { env: holder.env }).catch(() => {});
      for (const server of [holder.lifecycle, holder.api?.server])
        if (server) {
          server.closeAllConnections();
          await new Promise((resolve) => server.close(resolve));
        }
      if (holder.directory)
        await rm(holder.directory, { recursive: true, maxRetries: 10 });
    });
    const directory = (holder.directory = await mkdtemp(
      join(tmpdir(), "adm-after-lease-rerun-"),
    ));
    const id = "workspace-claude-boot";
    const checkout = join(directory, "checkout");
    const state = join(directory, "claude");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(directory, "tmux"), { recursive: true });
    const tokenFile = join(directory, "token");
    await writeFile(tokenFile, "pod-identity\n", { mode: 0o600 });
    const workspaceConfig = join(directory, "workspace.json");
    await writeFile(
      workspaceConfig,
      JSON.stringify({
        id,
        name: "claude-boot",
        role: "coding",
        environment: "pod",
        localRoot: join(directory, "repos"),
        model: { provider: "faux", id: "faux-1" },
        harness: "claude",
        cwd: checkout,
      }),
    );

    // The lifecycle: down answers 503 to everything but request
    // authorization (so the test can read the runner's status meanwhile).
    const lifecycle = { down: false, renewed: 0, renewFailed: 0 };
    const holderId = "a1b2c3d4-e5f6-47a8-9012-123456789abc";
    holder.lifecycle = createServer(async (request, response) => {
      for await (const _chunk of request);
      const send = (status, body) =>
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      const url = request.url ?? "/";
      if (url === "/fixture/outage") {
        lifecycle.down = true;
        return send(200, {});
      }
      if (url.endsWith("/runtime/authorize"))
        return send(200, { allowed: true });
      if (lifecycle.down) {
        if (url.endsWith("/runtime/lease/renew")) lifecycle.renewFailed += 1;
        return send(503, {
          error: {
            code: "LIFECYCLE_UNAVAILABLE",
            message: "lifecycle is restarting",
          },
        });
      }
      if (/\/runtime\/(lease|lease\/renew|check)$/.test(url)) {
        if (url.endsWith("/lease/renew")) lifecycle.renewed += 1;
        return send(200, {
          workspaceId: id,
          holder: holderId,
          fencingToken: 1,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
          valid: true,
        });
      }
      if (url === "/v1/runtime/claude/credentials")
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
      if (url === "/v1/runtime/connectors/catalog") return send(200, []);
      send(404, { error: { message: `unexpected ${url}` } });
    }).listen(0, "127.0.0.1");
    await once(holder.lifecycle, "listening");
    const lifecycleUrl = `http://127.0.0.1:${holder.lifecycle.address().port}`;
    holder.api = startTuiFake();
    await new Promise((resolve) =>
      holder.api.server.listen(0, "127.0.0.1", resolve),
    );

    // The Pod's after-lease command, counted. Its first run starts the outage
    // as it begins: the lease was granted, then the lifecycle went away.
    const runs = join(directory, "after-lease-runs");
    const afterLease = join(directory, "after-lease");
    const held = (holder.held = join(directory, "after-lease-held"));
    await writeFile(held, "");
    await writeFile(
      afterLease,
      `#!/bin/sh\necho run >> ${runs}\nwhile [ -e ${held} ]; do sleep 0.1; done\n[ "$(wc -l < ${runs})" -eq 1 ] && curl -s -o /dev/null ${lifecycleUrl}/fixture/outage\nexec adm-after-lease\n`,
    );
    await chmod(afterLease, 0o755);
    const runCount = async () =>
      (await readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean)
        .length;
    const env = (holder.env = {
      PATH: `${imageDir}:${process.env.PATH}`,
      HOME: directory,
      TMUX_TMPDIR: join(directory, "tmux"),
      ADM_LIFECYCLE_URL: lifecycleUrl,
      ADM_LIFECYCLE_TOKEN_FILE: tokenFile,
      ADM_WORKSPACE_CONFIG: workspaceConfig,
      ADM_CLAUDE_STATE: state,
      ADM_GIT_IDENTITY_FILE: join(directory, "gitconfig"),
      GH_TOKEN: "fixture",
      ADM_GITHUB_API_URL: lifecycleUrl,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${holder.api.server.address().port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    // Claude was running here before the Pod restarted.
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "enabled"), "");
    const claudeUp = () =>
      run("tmux", ["has-session", "-t", "=claude"], { env }).then(
        () => true,
        () => false,
      );

    holder.runner = await startRunner(join(directory, "state"), env, {
      tokenFile,
      workspaceConfigFile: workspaceConfig,
      lifecycleUrl,
      podUid: holderId,
      afterLeaseCommand: afterLease,
    });
    const runner = holder.runner;
    const status = async () =>
      (
        await runner.request(
          `/v1/workspaces/${id}`,
          "GET",
          undefined,
          undefined,
          "pod-identity",
        )
      ).body;

    // Until the boot has run, Claude is starting, not gone (ADM-299).
    assert.equal((await status()).status, "starting");
    await rm(held);

    // The boot fails during the outage, and status says what happens next.
    const failed = await until(
      () => readFile(join(state, "boot-failed.json"), "utf8").catch(() => ""),
      "the boot to fail",
    );
    assert.match(
      JSON.parse(failed).reason,
      /adm-claude-mcp: lifecycle is restarting/,
    );
    await until(
      () => /after_lease_command_failed/.test(runner.errors),
      "the failure logged",
    );
    const shown = JSON.stringify(await status());
    assert.match(shown, /adm-claude boot failed/);
    assert.match(
      shown,
      /it runs again when the lifecycle reconnects, or start it with adm claude-boot/,
    );
    assert.equal(await claudeUp(), false);
    // The runner notices the outage (a renewal fails), and nothing reruns
    // while it lasts.
    await until(() => lifecycle.renewFailed > 0, "a failed renewal", 30_000);
    assert.equal(await runCount(), 1);

    // The lifecycle comes back: the next renewal restores it and the boot
    // runs again, once, and Claude Code comes up.
    lifecycle.down = false;
    await until(claudeUp, "Claude Code's tmux session", 60_000);
    assert.equal(await runCount(), 2);
    await until(
      async () =>
        !(await readFile(join(state, "boot-failed.json")).catch(() => false)),
      "the boot failure cleared",
    );

    // Another outage and reconnect: the boot succeeded, so it never reruns.
    const renewedBefore = lifecycle.renewed;
    lifecycle.down = true;
    const failedBefore = lifecycle.renewFailed;
    await until(
      () => lifecycle.renewFailed > failedBefore,
      "a failed renewal",
      30_000,
    );
    lifecycle.down = false;
    await until(
      () => lifecycle.renewed > renewedBefore,
      "a renewal after the outage",
      30_000,
    );
    // The runner logs each reconnect and whether it reran the command.
    const reconnects = await until(() => {
      const lines =
        runner.errors.match(/.*"event":"lifecycle_reconnected".*/g) ?? [];
      return lines.length >= 2 && lines;
    }, "the second reconnect logged");
    assert.match(reconnects[0], /"afterLeaseRerun":true/);
    assert.match(reconnects[1], /"afterLeaseRerun":false/);
    assert.equal(await runCount(), 2);
    assert.equal(await claudeUp(), true);
  },
);
