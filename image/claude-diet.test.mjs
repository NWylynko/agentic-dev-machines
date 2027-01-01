// `adm claude` puts Claude Code on a diet: only the tools and context a coding
// agent needs, like Pi. Drives the real `adm-claude run` (the command the
// workspace's tmux session runs) and the real `claude` against a fake
// Anthropic API, and asserts on exactly what Claude sends the model.
// The claude.ai account extras (synced skills, claude.ai connectors) need a
// real subscription login to appear, so they are checked live with `/context`
// (docs/operations.md), not here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeUnderTest } from "./claude-under-test.mjs";
import { startFakeAnthropic } from "./fake-anthropic.mjs";
import { OTHER_BOTS_NOTE, RECEIVED_BOT_MESSAGES_NOTE } from "../packages/runner/src/bot-messages.ts";
import { OWNER_MESSAGES_CLAUDE_NOTE } from "../packages/runner/src/owner-messages.ts";
import { GUIDE_AGENTS_BOT_NOTE, MANAGED_AGENT_NOTE } from "../packages/runner/src/manager-messages.ts";

const admClaude = new URL("./adm-claude", import.meta.url).pathname;
const { skip } = await claudeUnderTest();

// The built-in tools a workspace's Claude keeps (Nick, 2026-11-16).
const kept = ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "ToolSearch", "Skill", "AskUserQuestion"];

// The full sign-in and the read-only one beside it (ADM-297).
const cloudflareConnectors = ["cloudflare", "cloudflare-read"];
const cloudflareSkills = cloudflareConnectors.flatMap((connector) => [`${connector}:wrangler`, `${connector}:durable-objects`]);

/**
 * Skills with the names of claude.ai's synced ones and the Cloudflare
 * connector's. Those need a real login and Claude's feature flags, so files
 * stand in for them: skillOverrides goes by name, and Claude names a command
 * in a folder FOLDER:NAME, as it names a connector's skill (ADM-144).
 */
async function addSkills(config) {
  for (const name of ["android-widget-builder", "iphone-widget-builder"]) {
    await mkdir(join(config, "skills", name), { recursive: true });
    await writeFile(join(config, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture of ${name}.\n---\nBuild it.\n`);
  }
  for (const connector of cloudflareConnectors) {
    await mkdir(join(config, "commands", connector), { recursive: true });
    for (const name of ["wrangler", "durable-objects", "unlisted"])
      await writeFile(join(config, "commands", connector, `${name}.md`), `---\ndescription: Fixture of ${name}.\n---\nDo it.\n`);
  }
}

test(
  "adm claude offers only the kept built-in tools, no bundled skills, and still the repo's own skills",
  { timeout: 120000, skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-diet-"));
    const model = startFakeAnthropic(() => [{ type: "text", text: "done" }]);
    t.after(async () => {
      model.server.closeAllConnections();
      await new Promise((resolve) => model.server.close(resolve));
      await rm(directory, { recursive: true });
    });
    await new Promise((resolve) => model.server.listen(0, "127.0.0.1", resolve));

    const checkout = join(directory, "repo");
    await mkdir(join(checkout, ".claude", "skills", "repo-release"), { recursive: true });
    await writeFile(
      join(checkout, ".claude", "skills", "repo-release", "SKILL.md"),
      "---\nname: repo-release\ndescription: Cut a release of this repository.\n---\nRun the release script.\n",
    );
    const state = join(directory, "state");
    await mkdir(state);
    await addSkills(join(state, "config"));
    await writeFile(join(state, "mcp.json"), '{"mcpServers":{}}\n');
    const workspace = join(directory, "workspace.json");
    await writeFile(workspace, JSON.stringify({ name: "diet", cwd: checkout, repositories: true, manager: "manager-bot" }));

    const child = spawn(admClaude, ["run", "-p", "hello"], {
      cwd: checkout,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        ADM_CLAUDE_STATE: state,
        ADM_WORKSPACE_CONFIG: workspace,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.server.address().port}`,
        ANTHROPIC_API_KEY: "sk-ant-fixture",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);

    const turn = model.requests.find((body) => JSON.stringify(body.messages).includes("hello"));
    assert.ok(turn, `no model request carried the prompt:\n${output}`);
    const tools = turn.tools.map((tool) => tool.name).sort();
    const extra = tools.filter((name) => !kept.includes(name));
    assert.deepEqual(extra, [], `tools beyond the kept set: ${extra.join(", ")}`);
    for (const name of ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "Skill"])
      assert.ok(tools.includes(name), `${name} is offered`);

    const sent = JSON.stringify([turn.system, turn.messages]);
    for (const bundled of ["dataviz", "claude-api", "keybindings-help", "fewer-permission-prompts", "plugin-authoring"])
      assert.ok(!sent.includes(bundled), `bundled skill ${bundled} is not listed`);
    assert.ok(sent.includes("repo-release"), "the repo's own skill is still listed");
    assert.ok(!sent.includes("widget-builder"), "claude.ai's widget skills are not listed");
    for (const name of cloudflareSkills)
      assert.ok(sent.includes(name), `a coding agent keeps ${name}`);
    assert.ok(sent.includes("kept on this machine's local disk"), "the /repos note is in the prompt");
    // An agent with a manager bot, told as Pi's is (ADM-206, ADM-207).
    assert.ok(sent.includes(JSON.stringify(MANAGED_AGENT_NOTE).slice(1, -1)), "the managed-agent note is in the prompt");
    // Agents are told to keep non-repository work under ~, so ~ is a working
    // directory: reading it must not stop an unattended session on a prompt.
    assert.ok(sent.includes("own folder under ~"), "the storage note is in the prompt");
    assert.match(sent, new RegExp(`Additional working directories:[^"]*${directory}`), "~ is a working directory");
  },
);

test(
  "a bot's Claude is told about its folder under ~, not a browser or /repos, and gets its control tools",
  { timeout: 120000, skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-diet-bot-"));
    const model = startFakeAnthropic(() => [{ type: "text", text: "done" }]);
    t.after(async () => {
      model.server.closeAllConnections();
      await new Promise((resolve) => model.server.close(resolve));
      await rm(directory, { recursive: true });
    });
    await new Promise((resolve) => model.server.listen(0, "127.0.0.1", resolve));
    const state = join(directory, "state");
    await mkdir(state);
    await addSkills(join(state, "config"));
    // The bot server as adm-claude-mcp config writes it, run from source.
    const botMcp = new URL("../packages/runner/src/bot-mcp.ts", import.meta.url).pathname;
    await writeFile(join(state, "mcp.json"), JSON.stringify({ mcpServers: { bot: { type: "stdio", command: "node", args: [botMcp] } } }));
    const workspace = join(directory, "workspace.json");
    await writeFile(workspace, JSON.stringify({ name: "diet-bot", role: "bot", harness: "claude", cwd: directory, repositories: false }));
    const child = spawn(admClaude, ["run", "-p", "hello"], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        ADM_CLAUDE_STATE: state,
        ADM_WORKSPACE_CONFIG: workspace,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.server.address().port}`,
        ANTHROPIC_API_KEY: "sk-ant-fixture",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // Offer MCP tools directly instead of behind ToolSearch.
        ENABLE_TOOL_SEARCH: "false",
        ADM_LIFECYCLE_URL: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);
    const turn = model.requests.find((body) => JSON.stringify(body.messages).includes("hello"));
    assert.ok(turn, `no model request carried the prompt:\n${output}`);
    const sent = JSON.stringify([turn.system, turn.messages]);
    assert.ok(sent.includes("own folder under ~"), "the storage note is in the prompt");
    assert.ok(!sent.includes("built-in browser"), "a bot has no browser");
    assert.ok(!sent.includes("You have a browser:"), "a bot without browserUrl is not told about a browser");
    assert.ok(!sent.includes("widget-builder"), "claude.ai's widget skills are not listed");
    for (const name of cloudflareSkills)
      assert.ok(!sent.includes(name), `a bot is not offered ${name}`);
    // Only the skills named in adm-claude are off, not everything of the connector's.
    for (const connector of cloudflareConnectors)
      assert.ok(sent.includes(`${connector}:unlisted`), "a skill adm-claude does not name is still listed");
    assert.ok(!sent.includes("kept on this machine's local disk"), "a bot has no /repos");
    // A Claude bot (TASK-255) gets every report, not only its own agents'.
    assert.ok(sent.includes("Every coding agent you manage"), "the bot's Claude is told its agents report to it");
    assert.ok(sent.includes(JSON.stringify(GUIDE_AGENTS_BOT_NOTE).slice(1, -1)), "the bot's Claude is told to guide its agents");
    assert.ok(sent.includes(JSON.stringify(OTHER_BOTS_NOTE).slice(1, -1)), "the bot's Claude is told how to take another bot's message");
    assert.ok(sent.includes(JSON.stringify(OWNER_MESSAGES_CLAUDE_NOTE).slice(1, -1)), "it is told how the owner writes to it (ADM-379)");
    assert.ok(!sent.includes("You work for a bot that manages you"), "a workspace with no manager is not told it has one");
    const tools = turn.tools.map((tool) => tool.name);
    for (const name of ["mcp__bot__listAgents", "mcp__bot__promptAgent", "mcp__bot__createAgent"])
      assert.ok(tools.includes(name), `${name} in ${tools}`);
  },
);

test(
  "a Claude bot without control is told only of its own schedule and chat (ADM-378)",
  { timeout: 120000, skip },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-claude-no-control-"));
    const model = startFakeAnthropic(() => [{ type: "text", text: "done" }]);
    t.after(async () => {
      model.server.closeAllConnections();
      await new Promise((resolve) => model.server.close(resolve));
      await rm(directory, { recursive: true });
    });
    await new Promise((resolve) => model.server.listen(0, "127.0.0.1", resolve));
    const state = join(directory, "state");
    await mkdir(state);
    const botMcp = new URL("../packages/runner/src/bot-mcp.ts", import.meta.url).pathname;
    await writeFile(join(state, "mcp.json"), JSON.stringify({ mcpServers: { bot: { type: "stdio", command: "node", args: [botMcp] } } }));
    const workspace = join(directory, "workspace.json");
    await writeFile(workspace, JSON.stringify({ name: "reader", role: "bot", harness: "claude", cwd: directory, repositories: false, noControl: true }));
    const child = spawn(admClaude, ["run", "-p", "hello"], {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        ADM_CLAUDE_STATE: state,
        ADM_WORKSPACE_CONFIG: workspace,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.server.address().port}`,
        ANTHROPIC_API_KEY: "sk-ant-fixture",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ENABLE_TOOL_SEARCH: "false",
        ADM_LIFECYCLE_URL: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);
    const turn = model.requests.find((body) => JSON.stringify(body.messages).includes("hello"));
    assert.ok(turn, `no model request carried the prompt:\n${output}`);
    const sent = JSON.stringify([turn.system, turn.messages]);
    assert.ok(sent.includes(JSON.stringify(RECEIVED_BOT_MESSAGES_NOTE).slice(1, -1)), "it is told how to take a bot's message");
    assert.ok(sent.includes(JSON.stringify(OWNER_MESSAGES_CLAUDE_NOTE).slice(1, -1)), "it is told how the owner writes to it (ADM-379)");
    const tools = turn.tools.map((tool) => tool.name).filter((name) => name.startsWith("mcp__"));
    assert.deepEqual(tools.sort(), ["mcp__bot__clearChat", "mcp__bot__saveLoop", "mcp__bot__scheduleWakeup"]);
    for (const other of ["coding agents", "mcp__bot__createAgent", "listAgents", "messageBot"])
      assert.ok(!JSON.stringify([sent, turn.tools]).includes(other), `it is not told of ${other}`);
  },
);
