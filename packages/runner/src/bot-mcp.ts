// A bot's control tools for its Claude Code (adm claude on a bot): the same
// tools its Pi agent gets from botExtension (listAgents, promptAgent,
// createAgent, ...), served as a stdio MCP server that `adm-claude-mcp bot`
// starts. It acts on the bot Pod's identity, like the runner. sendMessage and
// saveProfile are Pi-only: Claude talks to the user in its own terminal.
// Test: test/bot-mcp.test.mjs.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { botAgentManagementFromEnvironment } from "./bot-management.ts";
import { botExtension } from "./bot.ts";
import { claudeCreatedAgentFile } from "./claude-agent.ts";
import type { WorkspaceConfig } from "./types.ts";

const PI_ONLY_BOT_TOOLS = new Set(["sendMessage", "saveProfile"]);

type BotTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    args: unknown,
    api: unknown,
    context: unknown,
  ) => Promise<{ output: { type: string; text?: string }[] }>;
};

const configFile =
  process.env.ADM_WORKSPACE_CONFIG ?? "/run/adm/workspace.json";
const config = JSON.parse(readFileSync(configFile, "utf8")) as WorkspaceConfig;
if (config.role !== "bot")
  throw new Error(
    `bot-mcp serves bots only; ${configFile} is a ${config.role}`,
  );
const agents = botAgentManagementFromEnvironment({
  lifecycleUrl: process.env.ADM_LIFECYCLE_URL,
  tokenFile:
    process.env.ADM_LIFECYCLE_TOKEN_FILE ??
    "/var/run/secrets/kubernetes.io/serviceaccount/token",
  runtimePort: process.env.ADM_RUNTIME_PORT,
});
const extension = botExtension(config, async () => {}, agents) as unknown as {
  tools: BotTool[];
};
const tools = new Map(
  extension.tools
    .filter((tool) => !PI_ONLY_BOT_TOOLS.has(tool.name))
    .map((tool) => [tool.name, tool]),
);

const reply = (message: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function callBotTool(name: string, args: unknown) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`unknown tool ${name}`);
  // One call is one task: requestIds and create/destroy operation IDs are
  // fresh per call, as for a Pi tool call that is not replayed.
  const api = {
    taskId: randomUUID(),
    memo: async (_key: string, value: unknown) => value,
  };
  const result = await tool.execute(args ?? {}, api, {
    abortSignal: new AbortController().signal,
  });
  if (name === "createAgent") {
    // Its reports (messageManager) come to this Claude, not the Pi agent.
    const receipt = JSON.parse(result.output[0]?.text ?? "{}");
    if (typeof receipt.workspaceId !== "string")
      throw new Error(
        `createAgent returned no workspaceId: ${result.output[0]?.text}`,
      );
    const marker = claudeCreatedAgentFile(config, receipt.workspaceId);
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, "");
  }
  return result.output
    .filter((part) => part.type === "text")
    .map((part) => ({ type: "text", text: part.text ?? "" }));
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize")
    return reply({
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "adm-bot", version: "1" },
      },
    });
  if (method === "tools/list")
    return reply({
      id,
      result: {
        tools: [...tools.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.parameters,
        })),
      },
    });
  if (method === "tools/call") {
    try {
      const content = await callBotTool(params?.name, params?.arguments);
      return reply({ id, result: { content, isError: false } });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return reply({
        id,
        result: { content: [{ type: "text", text }], isError: true },
      });
    }
  }
  if (method === "ping") return reply({ id, result: {} });
  reply({ id, error: { code: -32601, message: `unknown method ${method}` } });
});
