// ADM-84: an MCP tool the workspace's template hides reaches neither Pi's nor
// Claude Code's model, and a call to it anyway is refused before the MCP
// server sees it. Real connector authority, runners, adm-claude and claude;
// the fake lifecycle, OAuth MCP server and Anthropic API.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTuiFake } from "../../../image/claude-tui-fake-api.mjs";
import { claudeUnderTest } from "../../../image/claude-under-test.mjs";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { claudePod, until } from "./claude-pod.mjs";
import { signInConnector, startMcpOAuthServer } from "./mcp-oauth-fixture.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const { skip } = await claudeUnderTest({ tmux: true });

test(
  "a hidden MCP tool is offered to neither Pi nor Claude, and a forced call to it is refused",
  { skip, timeout: 180000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-hidden-tools-"));
    const stops = [];
    t.after(async () => {
      for (const stop of stops.reverse()) await stop();
      await rm(directory, { recursive: true, maxRetries: 10 });
    });
    const listen = async (server) => {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      stops.push(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      });
      return `http://127.0.0.1:${server.address().port}`;
    };

    const tracker = await startMcpOAuthServer({
      extraTools: ["ask_questions", "other_tool"],
    });
    stops.push(() => tracker.close());
    const authority = await createProviderAuthAuthority({
      authPath: join(directory, "authority", "auth.json"),
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    stops.push(() => authority.close());
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const added = await fetch(`${authorityUrl}/v1/connectors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "tracker", url: tracker.url }),
    });
    assert.ok(added.ok, await added.text());
    await signInConnector(authorityUrl, tracker, "tracker");
    const lifecycle = await startPodLifecycle({ authorityUrl });
    stops.push(() => lifecycle.close());
    const calls = () =>
      tracker.events
        .filter((event) => event.type === "call")
        .map((event) => event.tool);

    // One template, two harnesses.
    const hiddenTools = ["tracker:ask_questions"];
    const pi = await startPodRunner(directory, lifecycle, {
      id: "pi",
      name: "pi",
      role: "coding",
      hiddenTools,
    });
    stops.push(() => pi.stop());
    const root = join(directory, "claude-pod");
    const checkout = join(root, "checkout");
    await mkdir(checkout, { recursive: true });
    const state = join(root, "state");
    const claudeRunner = await startPodRunner(directory, lifecycle, {
      id: "claude",
      name: "claude",
      role: "coding",
      harness: "claude",
      cwd: checkout,
      env: { ADM_CLAUDE_STATE: state, TMUX_TMPDIR: join(root, "tmux") },
      hiddenTools,
    });
    stops.push(() => claudeRunner.stop());
    const api = startTuiFake();
    const apiUrl = await listen(api.server);
    // Claude's login; everything else is the Pod lifecycle fixture's.
    const frontUrl = await listen(
      createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) body += chunk;
        const headers = { "content-type": "application/json" };
        if (request.url === "/v1/runtime/claude/credentials")
          return response.writeHead(200, headers).end(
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
        const upstream = await fetch(lifecycle.url + request.url, {
          method: request.method,
          headers: { ...headers, authorization: request.headers.authorization },
          ...(body ? { body } : {}),
        });
        response.writeHead(upstream.status, headers).end(await upstream.text());
      }),
    );
    const claude = await claudePod({
      root,
      apiPort: new URL(apiUrl).port,
      env: {
        ADM_LIFECYCLE_URL: frontUrl,
        ADM_LIFECYCLE_TOKEN_FILE: claudeRunner.tokenFile,
        ADM_WORKSPACE_CONFIG: claudeRunner.workspaceConfig,
        ADM_CLAUDE_STATE: state,
        ADM_RUNTIME_PORT: new URL(claudeRunner.url).port,
      },
    });
    stops.push(() => claude.stop());

    // Pi's model request.
    let turns = 0;
    let seen = 0;
    const piTurn = async (message, predicate) => {
      const accepted = await pi.request("/input", "POST", {
        message,
        requestId: `turn-${++turns}`,
      });
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      const event = await pi.event(predicate, seen);
      seen = event.seq;
      return event.data;
    };
    const inspected = await piTurn(
      "/faux-inspect-system-prompt",
      (event) =>
        event.kind === "assistant" && event.data.text.includes('"sections"'),
    );
    const offered = JSON.parse(inspected.text).at(-1).tools;
    assert.ok(offered.includes("mcp_tracker_other_tool"), offered.join());
    assert.doesNotMatch(inspected.text, /ask_questions/);

    // Pi's model calls it anyway, directly and from a script.
    const piCall = (tool, args) =>
      piTurn(
        `/faux ${JSON.stringify({ calls: [{ tool, args }] })}`,
        (event) => event.kind === "tool" && event.data.name === tool,
      );
    const other = await piCall("mcp_tracker_other_tool", {});
    assert.match(other.text, /other_tool answered/);
    const forced = await piCall("mcp_tracker_ask_questions", {});
    assert.equal(forced.isError, true, forced.text);
    const scripted = await piCall("codemode", {
      code: "return await tools.mcp_tracker_ask_questions({})",
    });
    assert.equal(scripted.isError, true, scripted.text);
    assert.deepEqual(calls(), ["other_tool"]);

    // Claude's model requests, tools and all. It connects its MCP servers
    // while its first turns run, so a later one offers their tools: listed
    // whole, or by name for ToolSearch to load.
    await claude.admClaude(["start", "--task"], "FIRST JOB");
    await claude.requestWith("FIRST JOB", "the first prompt");
    await claude.idle();
    const offers = () =>
      claude.bodies.some((raw) => raw.includes("mcp__tracker__other_tool"));
    for (let job = 2; job < 12 && !offers(); job++) {
      await claude.prompt(`JOB ${job}`);
      await claude.requestWith(`JOB ${job}`, `prompt ${job}`);
      await claude.idle();
    }
    assert.ok(offers(), "Claude is offered the connector's other tool");
    const claudeCall = async (tool, input) => {
      const from = claude.bodies.length;
      await claude.prompt(`CALL:${tool} ${JSON.stringify(input)}`);
      const raw = await until(
        () =>
          claude.bodies
            .slice(from)
            .find((body) => toolResults(body, tool).length > 0),
        `the result of ${tool}`,
      );
      await claude.idle();
      return toolResults(raw, tool).at(-1);
    };
    await claudeCall("ToolSearch", { query: "tracker", max_results: 20 });
    for (const raw of claude.bodies) assert.doesNotMatch(raw, /ask_questions/);

    // Claude's model calls it anyway.
    const refused = await claudeCall("mcp__tracker__ask_questions", {});
    assert.equal(refused.is_error, true, JSON.stringify(refused));
    const answered = await claudeCall("mcp__tracker__other_tool", {});
    assert.match(JSON.stringify(answered), /other_tool answered/);
    assert.deepEqual(calls(), ["other_tool", "other_tool"]);
  },
);

/** The results in one Claude request of the calls it made to `tool`. */
function toolResults(raw, tool) {
  const blocks = JSON.parse(raw).messages.flatMap(({ content }) =>
    Array.isArray(content) ? content : [],
  );
  const ids = blocks
    .filter((block) => block.type === "tool_use" && block.name === tool)
    .map((block) => block.id);
  return blocks.filter(
    (block) =>
      block.type === "tool_result" && ids.includes(block.tool_use_id),
  );
}
