import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord";
import {
  defineDoc,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import type { BotAgentManagement } from "./bot-management.ts";
import { agentMessagesBotNote } from "./manager-messages.ts";
import { admDocCheckpointWhen, type WorkspaceConfig } from "./types.ts";

const MessageReceipts = defineDoc<{ receipts: Record<string, number> }>({
  kind: "adm.bot-messages",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ receipts: {} }),
});

/**
 * What a bot's createAgent asks for when the bot leaves resources out
 * (2026-11-18). A bot that had to choose guessed 16Gi disks, which used up
 * Longhorn's replicated storage after four agents, and 2Gi of memory, which a
 * dev build ran out of. Disk is 8Gi, not adm create's 4Gi: agents install
 * dependencies and build.
 */
const BOT_AGENT_DEFAULTS = {
  storageClass: "adm-replicated",
  storageSize: "8Gi",
  cpu: "2",
  memory: "4Gi",
};

export type BotProfile = {
  state: "needs_setup" | "collecting" | "ready";
  identity: string;
  purpose: string;
};

export const BotProfileDocument = defineDoc<BotProfile>({
  kind: "adm.bot-profile",
  checkpointWhen: admDocCheckpointWhen,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    state: "needs_setup",
    identity: "",
    purpose: "",
  }),
});

export function botExtension(
  config: WorkspaceConfig,
  assertActive: () => Promise<void>,
  agents: BotAgentManagement,
) {
  return defineExtension({
    name: "bot-supervision",
    sections: [
      {
        key: "bot-profile",
        render: async (input, context) => {
          const profile = await input.read.snapshot(
            BotProfileDocument,
            input.conversationId,
            context,
          );
          if (!profile) return undefined;
          if (profile.state !== "ready")
            return `You are a bot being set up. Ask the user for your identity and purpose. Publish setup questions and confirmations only by calling sendMessage. Save a confirmed identity and purpose with saveProfile before acting on them.\n${agentMessagesBotNote}`;
          return `You are ${profile.identity}. Your purpose is: ${profile.purpose}\nPublish user-facing messages only with sendMessage.\n${agentMessagesBotNote}`;
        },
      },
    ],
    tools: [
      defineTool({
        name: "saveProfile",
        description:
          "Save the identity and purpose confirmed by the user during bot setup.",
        parameters: obj({
          identity: str({ minLength: 1, maxLength: 160 }),
          purpose: str({ minLength: 1, maxLength: 2000 }),
        }),
        replay: "safe",
        execute: async ({ identity, purpose }, api, context) => {
          await assertActive();
          if (!identity.trim() || !purpose.trim())
            throw new Error("Bot identity and purpose must not be blank");
          await api.commit(async (tx) => {
            const profile = await tx.doc(
              BotProfileDocument,
              api.conversationId,
            );
            profile.state = "ready";
            profile.identity = identity.trim();
            profile.purpose = purpose.trim();
          }, context);
          return {
            output: [{ type: "text", text: "Bot profile saved." }],
          };
        },
      }),
      defineTool({
        name: "listAgents",
        description:
          "List live coding agents in this ADM installation, with immutable IDs, names, runtime phase, and agent activity.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, _api, context) => {
          await assertActive();
          const directory = await agents.list(context.abortSignal);
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  agents: directory.map((agent) => ({
                    id: agent.id,
                    name: agent.name,
                    harness: agent.harness ?? "pi",
                    status:
                      agent.runtime_status?.activity?.status ?? agent.phase,
                    phase: agent.phase,
                    ready: agent.runtime_status?.ready ?? false,
                    ...(agent.runtime_status?.activity?.error
                      ? { error: agent.runtime_status.activity.error }
                      : {}),
                  })),
                  unavailable: directory
                    .filter((agent) => !agent.runtime_status?.podIP)
                    .map((agent) => agent.id),
                }),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "sendMessage",
        description:
          "Publish an explicit message to the user in this bot conversation. Ordinary model output stays private.",
        parameters: obj({
          text: str({ minLength: 1, maxLength: 100000 }),
        }),
        replay: "safe",
        execute: async (args, api, context) => {
          await assertActive();
          const messageId = `${config.id}:${api.taskId}`;
          await api.commit(async (tx) => {
            const document = await tx.doc(MessageReceipts, api.conversationId);
            if (document.receipts[messageId] !== undefined) return;
            const entry = await tx.appendEntry(api.conversationId, {
              kind: "adm.message",
              data: { text: args.text, messageId, timestamp: Date.now() },
            });
            document.receipts[messageId] = Number(entry.id);
          }, context);
          return {
            output: [{ type: "text", text: `Published message ${messageId}` }],
          };
        },
      }),
      defineTool({
        name: "monitorAgent",
        description:
          "Inspect a coding agent's status and one cursor page of full history, including tool activity (a Claude Code agent's history holds only prompts and final replies; status waiting means it asks a question). Continue with after=nextAfter while hasMore is true.",
        parameters: obj({
          agentId: str(),
          after: opt(int({ minimum: 0 })),
          limit: opt(int({ minimum: 1, maximum: 1000 })),
        }),
        replay: "safe",
        execute: async ({ agentId, after, limit }, _api, context) => {
          await assertActive();
          const [status, history] = await Promise.all([
            agents.status(agentId, context.abortSignal),
            agents.history(
              agentId,
              after ?? 0,
              limit ?? 200,
              context.abortSignal,
            ),
          ]);
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({ id: agentId, status, history }),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "promptAgent",
        description:
          "Prompt a coding agent, steering its current turn or queuing a follow-up. Delivery is deduplicated after a lost acknowledgement. A Claude Code agent takes steer and followUp alike (Claude decides when it reads the text) and refuses any prompt while it waits on its own question: abort first.",
        parameters: obj({
          agentId: str(),
          message: str({ minLength: 1, maxLength: 100000 }),
          whenBusy: opt(oneOf(["steer", "followUp", "reject"])),
        }),
        replay: "safe",
        execute: async ({ agentId, message, whenBusy }, api, context) => {
          await assertActive();
          const result = await agents.prompt(
            agentId,
            message,
            `bot:${config.id}:${api.taskId}`,
            whenBusy ?? "steer",
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "resumeAgent",
        description: "Resume a coding agent after a provider failure.",
        parameters: obj({ agentId: str() }),
        replay: "safe",
        execute: async ({ agentId }, _api, context) => {
          await assertActive();
          const result = await agents.resume(agentId, context.abortSignal);
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "abortAgent",
        description: "Abort a coding agent's current turn or background task.",
        parameters: obj({
          agentId: str(),
          background: opt(bool()),
        }),
        replay: "safe",
        execute: async ({ agentId, background }, _api, context) => {
          await assertActive();
          const result = await agents.abort(
            agentId,
            background ?? false,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "saveAgentGoal",
        description:
          "Create or update a coding agent's durable goal. Pass an id and status to update or complete an existing goal.",
        parameters: obj({
          agentId: str(),
          goal: obj({
            description: opt(str({ minLength: 1, maxLength: 100000 })),
            id: opt(str()),
            status: opt(oneOf(["active", "completed", "cancelled"])),
          }),
        }),
        replay: "safe",
        execute: async ({ agentId, goal }, api, context) => {
          await assertActive();
          const result = await agents.saveGoal(
            agentId,
            goal,
            `bot:${config.id}:${api.taskId}`,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "saveAgentLoop",
        description:
          "Create or update recurring work for a coding agent. Loop creation is durable and deduplicated after a lost acknowledgement.",
        parameters: obj({
          agentId: str(),
          loop: obj({
            prompt: opt(str({ minLength: 1, maxLength: 100000 })),
            intervalMs: opt(int({ minimum: 1000 })),
            nextAt: opt(int()),
            id: opt(str()),
            status: opt(oneOf(["active", "cancelled"])),
          }),
        }),
        replay: "safe",
        execute: async ({ agentId, loop }, api, context) => {
          await assertActive();
          const result = await agents.saveLoop(
            agentId,
            loop,
            `bot:${config.id}:${api.taskId}`,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "configureAgentModel",
        description: "Change the selected model for a coding agent.",
        parameters: obj({
          agentId: str(),
          provider: str({ minLength: 1 }),
          modelId: str({ minLength: 1 }),
        }),
        replay: "safe",
        execute: async ({ agentId, provider, modelId }, _api, context) => {
          await assertActive();
          const result = await agents.changeModel(
            agentId,
            provider,
            modelId,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "createAgent",
        description:
          "Create a coding-agent workspace through the durable lifecycle service. Creation choices are explicit and the operation receipt can be replayed after a lost acknowledgement.",
        parameters: obj({
          name: str({ minLength: 1, maxLength: 63 }),
          harness: opt(
            oneOf(["pi", "claude"], {
              description:
                "Agent to run: pi (default) or claude, Claude Code on the installation's adm login claude. A claude agent starts on prompt at once and reports back with messageManager; it has no goals, loops or model changes, and model.id picks its Claude model (opus, sonnet or a full ID).",
            }),
          ),
          prompt: opt(
            str({
              minLength: 1,
              maxLength: 100000,
              description:
                "The initial task; required for harness claude, not taken for pi (use promptAgent).",
            }),
          ),
          image: opt(
            str({
              minLength: 1,
              description:
                "Coding image. Omit it to run the cluster release's coding image.",
            }),
          ),
          storageClass: opt(
            str({
              minLength: 1,
              description: `Omit it for ${BOT_AGENT_DEFAULTS.storageClass}.`,
            }),
          ),
          storageSize: opt(
            str({
              minLength: 1,
              description: `Disk for the checkout, dependencies and builds. Omit it for ${BOT_AGENT_DEFAULTS.storageSize}, which fits a typical repository; every Gi is reserved three times in replicated storage, so only ask for more for a reason.`,
            }),
          ),
          cpu: opt(
            str({
              minLength: 1,
              description: `Omit it for ${BOT_AGENT_DEFAULTS.cpu}.`,
            }),
          ),
          memory: opt(
            str({
              minLength: 1,
              description: `Omit it for ${BOT_AGENT_DEFAULTS.memory}. Less can run out during installs and builds.`,
            }),
          ),
          model: opt(
            obj({
              provider: str({ minLength: 1 }),
              id: str({ minLength: 1 }),
            }),
          ),
          repository: opt(
            str({
              minLength: 1,
              description:
                "OWNER/REPO to check out as the agent's working directory, alone. Omit it to give the agent every repository registered with `adm repos clone` in /repos (opened lazily with `cd /repos/OWNER/REPO`), for work across several repositories.",
            }),
          ),
          branch: opt(
            str({
              minLength: 1,
              description:
                "Existing remote branch or new local branch; requires repository.",
            }),
          ),
          base: opt(
            str({
              minLength: 1,
              description:
                "Git ref for a new branch, such as origin/release; requires repository and branch. Existing remote branches take precedence.",
            }),
          ),
        }),
        replay: "safe",
        execute: async (args, api, context: Context) => {
          await assertActive();
          const operationId = await api.memo(
            "create-agent-operation-id",
            randomUUID(),
            context,
          );
          const spec = {
            name: args.name,
            role: "coding",
            image: args.image,
            storage_class: args.storageClass ?? BOT_AGENT_DEFAULTS.storageClass,
            storage_size: args.storageSize ?? BOT_AGENT_DEFAULTS.storageSize,
            cpu: args.cpu ?? BOT_AGENT_DEFAULTS.cpu,
            memory: args.memory ?? BOT_AGENT_DEFAULTS.memory,
            agent_enabled: true,
            allow_node_local_storage: false,
            // Like `adm create`: one --repo checkout, or else the lazy /repos
            // catalog of every registered repository.
            repositories: args.repository === undefined,
            repository: args.repository,
            branch: args.branch,
            base: args.base,
            cwd: args.repository ? `/repos/${args.repository}` : "/repos",
            model: args.model,
            ...(args.harness === "claude"
              ? { harness: "claude", prompt: args.prompt }
              : args.prompt === undefined
                ? {}
                : { prompt: args.prompt }),
            credential_env: [],
            herdr_space: null,
          };
          const result = await agents.createAgent(
            operationId,
            spec,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "destroyAgent",
        description:
          "Durably admit destruction of a coding agent by immutable workspace ID. The receipt remains inspectable and replayable if the acknowledgement is lost.",
        parameters: obj({ agentId: str() }),
        replay: "safe",
        execute: async ({ agentId }, api, context: Context) => {
          await assertActive();
          const operationId = await api.memo(
            "destroy-agent-operation-id",
            randomUUID(),
            context,
          );
          const result = await agents.destroyAgent(
            operationId,
            agentId,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "monitorAgentOperation",
        description:
          "Read the durable status, completion, or failure of a coding-agent create or destroy operation by its operation ID.",
        parameters: obj({ operationId: str() }),
        replay: "safe",
        execute: async ({ operationId }, _api, context) => {
          await assertActive();
          const result = await agents.operationStatus(
            operationId,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
    ],
  });
}
