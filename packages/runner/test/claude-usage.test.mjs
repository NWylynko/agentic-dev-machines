// ADM-320: how much of the Claude limits is used, from Claude Code's status
// line to the runner's runtime-status. Real adm-claude, claude and runner; the
// fake Anthropic API answers with a subscription's rate limit headers. What
// `adm usage` makes of it is in tests/cli.rs.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { claudePod, until } from "./claude-pod.mjs";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

test(
  "a Claude agent reports its limits with the time of Claude's last answer, and a person's status line still runs",
  { skip, timeout: 120_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-usage-"));
    const stops = [() => rm(directory, { recursive: true, maxRetries: 10 })];
    t.after(async () => {
      for (const stop of stops.reverse()) await stop();
    });
    const listen = async (server) => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      stops.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });
      return `http://127.0.0.1:${server.address().port}`;
    };
    const authorityUrl = await listen(
      createServer((request, response) => {
        const json = { "content-type": "application/json" };
        if (request.url === "/v1/runtime/claude/credentials")
          return response.writeHead(200, json).end(
            JSON.stringify({
              accessToken: "sk-ant-oat01-fixture",
              expiresAt: Date.now() + 8 * 3600_000,
              scopes: [
                "user:inference",
                "user:profile",
                "user:sessions:claude_code",
              ],
              subscriptionType: "max",
              oauthAccount: { accountUuid: "acct", organizationUuid: "org" },
            }),
          );
        if (request.url === "/v1/runtime/connectors/catalog")
          return response.writeHead(200, json).end("[]");
        response.writeHead(404, json).end("{}");
      }),
    );
    const now = Math.floor(Date.now() / 1000);
    const limits = { fiveHour: 0.42, sevenDay: 0.07 };
    const resets = { fiveHour: now + 7_200, sevenDay: now + 200_000 };
    const api = startTuiFake();
    const apiUrl = await listen(
      createServer((request, response) => {
        for (const [header, window] of [
          ["5h", "fiveHour"],
          ["7d", "sevenDay"],
        ]) {
          const name = `anthropic-ratelimit-unified-${header}`;
          response.setHeader(`${name}-utilization`, String(limits[window]));
          response.setHeader(`${name}-reset`, String(resets[window]));
          response.setHeader(`${name}-status`, "allowed");
        }
        response.setHeader("anthropic-ratelimit-unified-status", "allowed");
        api.server.emit("request", request, response);
      }),
    );
    const lifecycle = await startPodLifecycle({ authorityUrl });
    stops.push(() => lifecycle.close());
    const root = join(directory, "claude-pod");
    const checkout = join(root, "checkout");
    const state = join(root, "state");
    await mkdir(checkout, { recursive: true });
    await mkdir(join(root, "tmux"));
    // As /statusline writes it.
    const seen = join(root, "seen.json");
    await mkdir(join(state, "config"), { recursive: true });
    await writeFile(
      join(state, "config", "settings.json"),
      JSON.stringify({
        statusLine: {
          type: "command",
          command: `cat > ${seen}; echo A-PERSONS-LINE`,
        },
      }),
    );
    const runner = await startPodRunner(directory, lifecycle, {
      id: "claude",
      name: "claude",
      role: "coding",
      harness: "claude",
      cwd: checkout,
      env: { ADM_CLAUDE_STATE: state, TMUX_TMPDIR: join(root, "tmux") },
    });
    stops.push(() => runner.stop());
    const claude = await claudePod({
      root,
      apiPort: new URL(apiUrl).port,
      env: {
        ADM_LIFECYCLE_URL: authorityUrl,
        ADM_LIFECYCLE_TOKEN_FILE: runner.tokenFile,
        ADM_WORKSPACE_CONFIG: runner.workspaceConfig,
        ADM_CLAUDE_STATE: state,
      },
    });
    stops.push(() => claude.stop());
    const usage = async () =>
      (await runner.request("/runtime-status")).body.claudeUsage;
    assert.equal(await usage(), undefined, "none before Claude's first answer");

    await claude.admClaude(["start", "--task"], "FIRST JOB");
    await claude.requestWith("FIRST JOB", "the first prompt");
    await claude.idle();
    const first = await until(usage, "the limits reported");
    assert.ok(first.ageSeconds < 30, JSON.stringify(first));
    assert.deepEqual(first, {
      ageSeconds: first.ageSeconds,
      fiveHour: { usedPercentage: 42, resetsAt: resets.fiveHour },
      sevenDay: { usedPercentage: 7, resetsAt: resets.sevenDay },
    });
    await until(
      async () =>
        (await claude.tmux("capture-pane", "-p", "-t", "=claude:")).includes(
          "A-PERSONS-LINE",
        ),
      "the person's status line on the screen",
    );
    assert.ok(JSON.parse(await readFile(seen, "utf8")).model, "its own input");
    // Claude's input also has paths and the session's name.
    assert.deepEqual(
      Object.keys(JSON.parse(await readFile(join(state, "usage.json")))).sort(),
      ["apiMs", "at", "fiveHour", "sevenDay"],
    );

    // The status line runs again without an answer: the numbers get older.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    let again = await usage();
    const rerun = {
      "another permission mode": () =>
        claude.tmux("send-keys", "-t", "=claude:", "BTab"),
      "/clear": () => claude.prompt("/clear"),
    };
    for (const [what, act] of Object.entries(rerun)) {
      const before = again;
      await rm(seen);
      await act();
      await until(
        () => readFile(seen, "utf8").catch(() => ""),
        `the status line run again after ${what}`,
      );
      again = await usage();
      assert.ok(
        again.ageSeconds >= Math.max(4, before.ageSeconds),
        `${what}: ${JSON.stringify({ before, again })}`,
      );
    }

    // The next answer is new.
    limits.fiveHour = 0.43;
    await claude.prompt("carry on");
    const next = await until(async () => {
      const value = await usage();
      return value.fiveHour.usedPercentage === 43 && value;
    }, "the next numbers");
    assert.ok(next.ageSeconds < again.ageSeconds, JSON.stringify(next));
  },
);
