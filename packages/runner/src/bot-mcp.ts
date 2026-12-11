// A bot's control tools for its Claude Code (adm claude on a bot): the same
// tools its Pi agent gets from botExtension (listAgents, promptAgent,
// createAgent, ...), served as a stdio MCP server that `adm-claude-mcp bot`
// starts. It acts on the bot Pod's identity, like the runner. sendMessage and
// saveProfile are Pi-only: Claude talks to the user in its own terminal.
// scheduleWakeup arms this Claude's own next check-in on the bot's runner
// (TASK-225). Tests: test/bot-mcp.test.mjs, test/bot-wakeup.test.mjs.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { botAgentManagementFromEnvironment } from "./bot-management.ts";
import { botExtension } from "./bot.ts";
import { claudeCreatedAgentFile } from "./claude-agent.ts";
import {
  maximumWakeupDelaySeconds,
  minimumWakeupDelaySeconds,
  scheduleWakeupDescription,
} from "./schedule.ts";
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
const tokenFile =
  process.env.ADM_LIFECYCLE_TOKEN_FILE ??
  "/var/run/secrets/kubernetes.io/serviceaccount/token";
const runtimePort = process.env.ADM_RUNTIME_PORT ?? "7432";

// Arms (or stops) this bot's wakeup for its Claude Code on the runner beside
// it, in the same Pod: the runner keeps it durable and types it into Claude
// when due. The lifecycle lets a Pod act on its own workspace.
const scheduleClaudeWakeup: BotTool = {
  name: "scheduleWakeup",
  description: scheduleWakeupDescription,
  parameters: {
    type: "object",
    properties: {
      delaySeconds: {
        type: "integer",
        minimum: minimumWakeupDelaySeconds,
        maximum: maximumWakeupDelaySeconds,
      },
      reason: { type: "string", minLength: 1, maxLength: 1000 },
      prompt: { type: "string", minLength: 1, maxLength: 100000 },
      stop: { type: "boolean" },
    },
  },
  execute: async (args) => {
    const input = (args ?? {}) as Record<string, unknown>;
    const value =
      input.stop === true
        ? { stop: true }
        : {
            delaySeconds: input.delaySeconds,
            reason: input.reason,
            prompt: input.prompt,
            target: "claude",
          };
    const response = await fetch(
      `http://127.0.0.1:${runtimePort}/v1/workspaces/${encodeURIComponent(config.id)}/wakeup`,
      {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: {
          authorization: `Bearer ${(await readFile(tokenFile, "utf8")).trim()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ value, requestId: randomUUID() }),
      },
    );
    const text = await response.text();
    if (!response.ok)
      throw new Error(
        `scheduleWakeup failed with HTTP ${response.status}: ${text}`,
      );
    const wakeup = JSON.parse(text);
    return {
      output: [
        {
          type: "text",
          text: wakeup
            ? JSON.stringify({
                ...wakeup,
                scheduledFor: new Date(wakeup.at).toISOString(),
              })
            : "Stopped: no wakeup is pending.",
        },
      ],
    };
  },
};

const tools = new Map(
  [
    ...extension.tools.filter((tool) => !PI_ONLY_BOT_TOOLS.has(tool.name)),
    scheduleClaudeWakeup,
  ].map((tool) => [tool.name, tool]),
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
  if (name === "createAgent" || name === "adoptAgent") {
    // Its reports (messageManager) come to this Claude, not the Pi agent.
    const receipt = JSON.parse(result.output[0]?.text ?? "{}");
    const agentId = name === "createAgent" ? receipt.workspaceId : receipt.id;
    if (typeof agentId !== "string")
      throw new Error(
        `${name} returned no agent workspace ID: ${result.output[0]?.text}`,
      );
    const marker = claudeCreatedAgentFile(config, agentId);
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
