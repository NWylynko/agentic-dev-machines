import {
  arr,
  bool,
  int,
  obj,
  oneOf,
  opt,
  str,
} from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { randomUUID } from "node:crypto";
import { agentNeedsStart, type BotAgentManagement } from "./bot-management.ts";
import { botMessageTools, RECEIVED_BOT_MESSAGES_NOTE } from "./bot-messages.ts";
import { agentMessagesBotNote } from "./manager-messages.ts";
import { OWNER_MESSAGES_PI_NOTE } from "./owner-messages.ts";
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

/** monitorAgent with no cursor: the newest events, enough to catch up. */
const MONITOR_DEFAULT_LAST = 20;
/** monitorAgent's default cap on the history it writes into the bot's context. */
const MONITOR_DEFAULT_MAX_CHARS = 20_000;

/**
 * Keeps the newest events whose JSON fits in `maxChars` and leaves out older
 * ones, saying how many. When even the newest event is bigger, its strings
 * are cut so it fits: the bot always sees the latest state.
 */
export function withinCharacterBudget<T extends { events: unknown[] }>(
  history: T,
  maxChars: number,
) {
  const kept: unknown[] = [];
  let used = 2; // []
  for (let index = history.events.length - 1; index >= 0; index--) {
    const size =
      JSON.stringify(history.events[index]).length + (kept.length ? 1 : 0);
    if (used + size > maxChars) break;
    kept.unshift(history.events[index]);
    used += size;
  }
  let cut = false;
  if (!kept.length && history.events.length) {
    kept.push(cutToFit(history.events.at(-1), maxChars - 2));
    cut = true;
  }
  const omittedEvents = history.events.length - kept.length;
  return {
    ...history,
    events: kept,
    ...(omittedEvents || cut
      ? {
          omittedEvents,
          note: `${omittedEvents ? `${omittedEvents} older events left out` : "The newest event was cut"} to stay within maxChars ${maxChars}; ask for fewer events or a larger maxChars if you need them.`,
        }
      : {}),
  };
}

/**
 * An event too big for the budget: its seq and kind, and the start of its
 * JSON as `cut`.
 */
function cutToFit(event: unknown, maxChars: number): unknown {
  const { seq, kind } = (event ?? {}) as { seq?: unknown; kind?: unknown };
  const json = JSON.stringify(event);
  const skeleton = { seq, kind, cut: "" };
  const room = maxChars - JSON.stringify(skeleton).length - 1;
  // JSON escaping can grow the cut text: shrink until it fits.
  for (let length = Math.max(0, room); length >= 0; length -= 16) {
    const value = { seq, kind, cut: `${json.slice(0, length)}…` };
    if (JSON.stringify(value).length <= maxChars) return value;
  }
  return { seq, kind };
}

/** How long a tool call waits for an agent it started before saying so. */
const AGENT_START_WAIT_MS = 240_000;

type OperationReceipt = {
  operationId: string;
  status: string;
  lastError?: string | null;
};

/**
 * Before an action that needs the agent's Pod: starts a stopped agent and
 * waits until it is ready (ADM-68). A full queue is no reason to hang: that
 * is an error saying so, and the agent still starts by itself.
 */
async function awakeAgent(
  agents: BotAgentManagement,
  api: { memo<T>(key: string, value: T, context: Context): Promise<T> },
  agentId: string,
  context: Context,
) {
  const agent = (await agents.list(context.abortSignal)).find(
    (entry) => entry.id === agentId,
  );
  if (!agentNeedsStart(agent)) return;
  const operationId = await api.memo(
    "start-agent-operation-id",
    randomUUID(),
    context,
  );
  let receipt = (await agents.startAgent(
    operationId,
    agentId,
    undefined,
    context.abortSignal,
  )) as OperationReceipt;
  const deadline = Date.now() + AGENT_START_WAIT_MS;
  while (receipt.status !== "completed") {
    if (receipt.status === "queued")
      throw new Error(
        `${agent?.name} was stopped and now waits in the queue for a slot; it starts by itself when one is free. Try this again then (listAgents shows estimatedPlaceInLine)`,
      );
    if (receipt.status === "failed" || receipt.status === "superseded")
      throw new Error(
        `${agent?.name} was stopped and could not be started: ${receipt.lastError ?? receipt.status}`,
      );
    if (Date.now() > deadline)
      throw new Error(
        `${agent?.name} is still starting; check operation ${operationId} with monitorAgentOperation`,
      );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    context.abortSignal?.throwIfAborted();
    receipt = (await agents.operationStatus(
      operationId,
      context.abortSignal,
    )) as OperationReceipt;
  }
}

/**
 * What a bot without control keeps of the tools below (ADM-378): a tool added
 * later isn't shown to it until it is named here.
 */
const TOOLS_WITHOUT_CONTROL = new Set(["saveProfile", "sendMessage"]);

export function botExtension(
  config: WorkspaceConfig,
  assertActive: () => Promise<void>,
  agents: BotAgentManagement,
) {
  const messagesNote = `${
    config.noControl ? RECEIVED_BOT_MESSAGES_NOTE : agentMessagesBotNote
  }\n${OWNER_MESSAGES_PI_NOTE}`;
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
            return `You are a bot being set up. Ask the user for your identity and purpose. Publish setup questions and confirmations only by calling sendMessage. Save a confirmed identity and purpose with saveProfile before acting on them.\n${messagesNote}`;
          return `You are ${profile.identity}. Your purpose is: ${profile.purpose}\nPublish user-facing messages only with sendMessage.\n${messagesNote}`;
        },
      },
    ],
    tools: [
      ...botMessageTools(config, assertActive, agents),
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
          "List live coding agents in this ADM installation, with immutable IDs, names, runtime phase, agent activity, the bot that manages each (manager, an ID; yours is " +
          config.id +
          "), waitsFor when a Claude Code agent's turn is over and it only waits, for how many seconds, and for what (kind command: a command it left running in the background, although its status is running; kind answer: an answer to its own question, in pendingQuestions), for a stopped agent (status stopped, or stopped (idle) when ADM stopped it because it was idle; a prompt starts either again) stoppedSince, for an idle one idleSeconds, or notIdleBecause when something such as a background process keeps it from being stopped, and for an agent queued for a slot (status queued), estimatedPlaceInLine (1 is next) of waiting; it is an estimate, because a smaller agent can start ahead of a larger one.",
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
                      agent.phase === "stopped" && agent.idle_stop
                        ? "stopped (idle)"
                        : (agent.runtime_status?.activity?.status ??
                          agent.phase),
                    phase: agent.phase,
                    ready: agent.runtime_status?.ready ?? false,
                    manager: agent.manager ?? null,
                    ...(agent.phase === "stopped" && agent.stopped_at
                      ? {
                          stoppedSince: new Date(
                            agent.stopped_at * 1000,
                          ).toISOString(),
                        }
                      : {}),
                    // Not only status idle: needs_model and error do nothing
                    // either (ADM-198).
                    ...(agent.runtime_status?.idle &&
                    !["running", "waiting"].includes(
                      agent.runtime_status.activity?.status ?? "running",
                    )
                      ? agent.runtime_status.idle.blockedBy
                        ? {
                            notIdleBecause: agent.runtime_status.idle.blockedBy,
                          }
                        : { idleSeconds: agent.runtime_status.idle.forSeconds }
                      : {}),
                    // Its status stays running or waiting (ADM-307).
                    ...(agent.runtime_status?.waitsFor
                      ? { waitsFor: agent.runtime_status.waitsFor }
                      : {}),
                    ...(agent.runtime_status?.activity?.error
                      ? { error: agent.runtime_status.activity.error }
                      : {}),
                    // Waiting for a coding-agent slot (ADM-184): 1 is next.
                    ...(agent.runtime_status?.activity?.place
                      ? {
                          estimatedPlaceInLine:
                            agent.runtime_status.activity.place,
                          waiting: agent.runtime_status.activity.waiting,
                        }
                      : {}),
                    ...(agent.runtime_status?.activity?.pendingQuestions
                      ? {
                          pendingQuestions:
                            agent.runtime_status.activity.pendingQuestions,
                        }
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
          "Inspect a coding agent's status and its history, including tool activity (a Claude Code agent's history holds only prompts and final replies; status waiting means it asks its own question, shown as pendingQuestions: it is not a message to you, and a prompt is refused until a person answers it with adm NAME or it is aborted). A Claude Code agent's status has promptCache: warm or cold, contextTokens, expiresAt. By default returns the newest 20 events; last picks how many newest events. To read from the start, pass after (0 for the beginning) and limit, then continue with after=nextAfter while hasMore is true. maxChars (default 20000) caps the events' size: older events past it are left out (omittedEvents) and an event bigger than it is cut to its start, so ask only for what you need. A stopped agent is not started: you get status stopped and since when; pass wake true to start it and read its history (it takes an agent slot again).",
        parameters: obj({
          agentId: str(),
          after: opt(int({ minimum: 0 })),
          limit: opt(int({ minimum: 1, maximum: 1000 })),
          last: opt(int({ minimum: 1, maximum: 1000 })),
          maxChars: opt(int({ minimum: 200, maximum: 1000000 })),
          wake: opt(bool()),
        }),
        replay: "safe",
        execute: async (
          { agentId, after, limit, last, maxChars, wake },
          api,
          context,
        ) => {
          await assertActive();
          if (wake) await awakeAgent(agents, api, agentId, context);
          else {
            const agent = (await agents.list(context.abortSignal)).find(
              (entry) => entry.id === agentId,
            );
            if (agentNeedsStart(agent))
              return {
                output: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      id: agentId,
                      status: agent!.phase,
                      // Not yet, while an idle agent is being stopped.
                      ...(agent!.stopped_at
                        ? {
                            stoppedSince: new Date(
                              agent!.stopped_at * 1000,
                            ).toISOString(),
                          }
                        : {}),
                      waitingPrompts: agent!.waiting_prompts ?? 0,
                      note: "Its history needs the agent running: promptAgent or startAgent starts it, or monitorAgent with wake true.",
                    }),
                  },
                ],
              };
          }
          if (
            last !== undefined &&
            (after !== undefined || limit !== undefined)
          )
            throw new Error(
              "monitorAgent takes last, or after and limit, not both",
            );
          const page =
            after === undefined && limit === undefined
              ? { last: last ?? MONITOR_DEFAULT_LAST }
              : { after: after ?? 0, limit: limit ?? 200 };
          const [status, history] = await Promise.all([
            agents.status(agentId, context.abortSignal),
            agents.history(agentId, page, context.abortSignal),
          ]);
          return {
            output: [
              {
                type: "text",
                text: JSON.stringify({
                  id: agentId,
                  status,
                  history: withinCharacterBudget(
                    history as { events: unknown[] },
                    maxChars ?? MONITOR_DEFAULT_MAX_CHARS,
                  ),
                }),
              },
            ],
          };
        },
      }),
      defineTool({
        name: "promptAgent",
        description:
          'Prompt a coding agent, steering its current turn or queuing a follow-up. Delivery is deduplicated after a lost acknowledgement. A Claude Code agent takes steer and followUp alike (Claude decides when it reads the text) and refuses any prompt while it waits on its own question: abort first. conversation "clear" starts the agent on a new, empty conversation with this prompt as its first (only while it is idle): its code, commits and files stay, so brief it on the task, its Linear ticket and what its last messages said. A Claude Code agent whose prompt cache went cold refuses a prompt that would reload a big conversation, saying what it costs: then choose conversation "clear" (usually: cheap) or "continue" (reload the whole history at full cost, only when the agent truly needs it). A stopped agent is started: the prompt is kept and delivered once when it is ready, in order with others that wait, also if it must queue for a slot first (the answer says so); a stopped Claude Code agent needs conversation chosen.',
        parameters: obj({
          agentId: str(),
          message: str({ minLength: 1, maxLength: 100000 }),
          whenBusy: opt(oneOf(["steer", "followUp", "reject"])),
          conversation: opt(oneOf(["continue", "clear"])),
        }),
        replay: "safe",
        execute: async (
          { agentId, message, whenBusy, conversation },
          api,
          context,
        ) => {
          await assertActive();
          const requestId = `bot:${config.id}:${api.taskId}`;
          const agent = (await agents.list(context.abortSignal)).find(
            (entry) => entry.id === agentId,
          );
          if (agentNeedsStart(agent)) {
            const operationId = await api.memo(
              "start-agent-operation-id",
              randomUUID(),
              context,
            );
            const receipt = (await agents.startAgent(
              operationId,
              agentId,
              {
                message,
                requestId,
                whenBusy: whenBusy ?? "steer",
                ...(conversation ? { conversation } : {}),
              },
              context.abortSignal,
            )) as OperationReceipt;
            return {
              output: [
                {
                  type: "text",
                  text: JSON.stringify({
                    status: agent!.phase === "queued" ? "queued" : "starting",
                    operationId: receipt.operationId,
                    note: "The agent was not running. Your prompt is kept and delivered once when it is ready, also if it has to wait for a slot; don't send it again. monitorAgentOperation shows when it was delivered, or why not.",
                  }),
                },
              ],
            };
          }
          const result = await agents.prompt(
            agentId,
            message,
            requestId,
            whenBusy ?? "steer",
            conversation,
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
        execute: async ({ agentId }, api, context) => {
          await assertActive();
          await awakeAgent(agents, api, agentId, context);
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
        execute: async ({ agentId, background }, api, context) => {
          await assertActive();
          await awakeAgent(agents, api, agentId, context);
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
          await awakeAgent(agents, api, agentId, context);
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
          "Create or update recurring work for a coding agent: every intervalMs, or daily at a time of day (HH:MM). Loop creation is durable and deduplicated after a lost acknowledgement.",
        parameters: obj({
          agentId: str(),
          loop: obj({
            prompt: opt(str({ minLength: 1, maxLength: 100000 })),
            intervalMs: opt(int({ minimum: 1000 })),
            daily: opt(str({ minLength: 5, maxLength: 5 })),
            nextAt: opt(int()),
            id: opt(str()),
            status: opt(oneOf(["active", "cancelled"])),
          }),
        }),
        replay: "safe",
        execute: async ({ agentId, loop }, api, context) => {
          await assertActive();
          await awakeAgent(agents, api, agentId, context);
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
        execute: async ({ agentId, provider, modelId }, api, context) => {
          await assertActive();
          await awakeAgent(agents, api, agentId, context);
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
          template: opt(
            str({
              minLength: 1,
              description:
                "Create the agent from this installation template (adm template list), a saved set of these options: harness, image, cpu, memory, model, effort, mcp or withMcp. Prefer it to copying settings. An option you also pass here wins; leave out the ones the template should decide. A template can hide MCP tools from the agent, and nothing here brings those back.",
            }),
          ),
          harness: opt(
            oneOf(["pi", "claude", "agy"], {
              description:
                "Agent to run: pi, claude (Claude Code on the installation's adm login claude), or agy (Antigravity CLI over ACP on adm login agy). Omitted, the installation's default-harness setting (adm settings) picks it; when that is none (a shell with no agent) createAgent is refused, so name pi, claude or agy. A claude or agy agent starts on prompt at once and reports back with messageManager; it has no goals, loops or model changes, and model.id picks its model (for claude: opus, sonnet, haiku or a claude-* id; for agy: a gemini-* or claude-* id with provider agy).",
            }),
          ),
          prompt: opt(
            str({
              minLength: 1,
              maxLength: 100000,
              description:
                "The initial task; required for a claude or agy agent (named, or from default-harness), not taken for pi (use promptAgent).",
            }),
          ),
          effort: opt(
            str({
              minLength: 1,
              description:
                "A claude agent's Claude Code effort level: low, medium, high, xhigh or max. Omit it for the installation's default-claude-effort (adm settings, medium unless set). Refused for pi and agy agents.",
            }),
          ),
          image: opt(
            str({
              minLength: 1,
              description:
                "Coding image. Leave it out: the agent then starts from the image its repository names in .dev-image, the one its CI uses, if an operator allowed that, else from the cluster release's coding image. Name one only for a reason.",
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
            obj(
              {
                provider: str({ minLength: 1 }),
                id: str({ minLength: 1 }),
              },
              {
                description:
                  "Omit it for the installation's default model of the agent's harness (adm settings default-model-pi, default-model-claude or default-model-agy). A model the harness can't run is refused: Pi takes a logged-in provider's model, Claude takes opus, sonnet, haiku or a claude-* id (provider claude or anthropic), and agy takes a gemini-* or claude-* id (provider agy).",
              },
            ),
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
          mcp: opt(
            arr(str({ minLength: 1 }), {
              description:
                "Exactly the installation MCP connectors the agent gets, by name (adm mcp list), opt-in ones included; an empty list gives it none. Omit it for the default ones. The list can't change after create.",
            }),
          ),
          withMcp: opt(
            arr(str({ minLength: 1 }), {
              description:
                "MCP connectors to give the agent on top of the default ones, for connectors that are opt-in. Not together with mcp.",
            }),
          ),
          ticket: opt(
            str({
              minLength: 1,
              description:
                "The Tracker ticket the agent works on, e.g. ADM-184. When the cluster limits how many coding agents run at once, its project and priority decide its place in line; the agent may then come back queued (phase queued) and starts by itself when a slot frees up, so check on it again later rather than treating that as a failure.",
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
          // Admission fills in what the template sets, and the same default
          // size when it sets none.
          const size: { cpu?: string; memory?: string } =
            args.template === undefined ? BOT_AGENT_DEFAULTS : {};
          const spec = {
            name: args.name,
            role: "coding",
            template: args.template,
            image: args.image,
            storage_class: args.storageClass ?? BOT_AGENT_DEFAULTS.storageClass,
            storage_size: args.storageSize ?? BOT_AGENT_DEFAULTS.storageSize,
            cpu: args.cpu ?? size.cpu,
            memory: args.memory ?? size.memory,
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
            // No harness: the lifecycle applies the installation's
            // default-harness setting (TASK-255).
            ...(args.harness === undefined ? {} : { harness: args.harness }),
            ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
            ...(args.effort === undefined ? {} : { effort: args.effort }),
            ...(args.ticket === undefined ? {} : { ticket: args.ticket }),
            // Neither: the lifecycle gives the default connectors (ADM-218).
            ...(args.mcp === undefined ? {} : { connectors: args.mcp }),
            ...(args.withMcp === undefined
              ? {}
              : { with_connectors: args.withMcp }),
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
        name: "stopAgent",
        description:
          "Stop a coding agent and free its CPU, memory and slot, keeping its files, repositories, commits and history. A busy agent finishes first (its turn, running loop iteration and active goals) and takes no new work meanwhile: the receipt stays running, and monitorAgentOperation's stage says what it waits for. force true aborts its work and stops now. Lost either way: running processes and dev servers, caches, git-ignored files (node_modules, .env) and its containers, images, volumes and any database in them. promptAgent or startAgent starts it again; startAgent also cancels a stop that still waits.",
        parameters: obj({ agentId: str(), force: opt(bool()) }),
        replay: "safe",
        execute: async ({ agentId, force }, api, context: Context) => {
          await assertActive();
          const operationId = await api.memo(
            "stop-agent-operation-id",
            randomUUID(),
            context,
          );
          const result = await agents.stopAgent(
            operationId,
            agentId,
            force ?? false,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "startAgent",
        description:
          "Start a stopped coding agent without prompting it (promptAgent starts one by itself). When no slot is free it queues and starts by itself later: the operation's status is then queued.",
        parameters: obj({ agentId: str() }),
        replay: "safe",
        execute: async ({ agentId }, api, context: Context) => {
          await assertActive();
          const operationId = await api.memo(
            "start-agent-operation-id",
            randomUUID(),
            context,
          );
          const result = await agents.startAgent(
            operationId,
            agentId,
            undefined,
            context.abortSignal,
          );
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "adoptAgent",
        description:
          "Become the manager of a coding agent whose manager bot was deleted: from then on its messageManager reports come to you instead of failing. Refused while its manager bot still exists.",
        parameters: obj({ agentId: str() }),
        replay: "safe",
        execute: async ({ agentId }, _api, context) => {
          await assertActive();
          const result = await agents.adopt(agentId, context.abortSignal);
          return { output: [{ type: "text", text: JSON.stringify(result) }] };
        },
      }),
      defineTool({
        name: "monitorAgentOperation",
        description:
          "Read the durable status, completion, or failure of a coding-agent create, destroy, stop or start operation by its operation ID.",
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
    ].filter(
      (tool) => !config.noControl || TOOLS_WITHOUT_CONTROL.has(tool.name),
    ),
  });
}
