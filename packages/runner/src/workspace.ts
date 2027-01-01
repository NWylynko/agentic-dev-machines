import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  BACKGROUND_CONTEXT as context,
  withAbortSignal,
} from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  GenerationTask,
  hook,
  Harness,
  ToolTask,
  type EntryRecord,
  type Conversation,
  type ConversationId,
  type ConversationInit,
  type SubmissionDraft,
  type TaskInspection,
  type UserInput,
  type Cursor,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { defaultRemoteEnv, KubernetesExecutionEnv } from "./kubernetes-env.ts";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { AgentActivity } from "./activity.ts";
import { WorkspaceAgentsFile } from "./agents-file.ts";
import {
  messagesWithSharedAgentsFile,
  WorkspaceResources,
} from "./resources.ts";
import { UserBashTask, type BashInput, type BashResult } from "./bash.ts";
import { WorkspaceCacheWarming } from "./cache-warming.ts";
import {
  createDurableExtensionBridge,
  createCommandOperation,
  createShortcutOperation,
  ExtensionCommandOperation,
  ExtensionOperationsDocument,
  type ExtensionCommandState,
  type ExtensionCommandEvent,
  type ExtensionOperationReceipt,
} from "./extensions.ts";
import {
  sharedProviderCatalogErrors,
  workspaceModels,
  workspaceProviderMetadata,
  type LifecycleAuthorityAvailability,
} from "./models.ts";
import {
  activeWorkspaceConversation,
  createWorkspaceConversation,
  createWorkspaceImportedTree,
  forkWorkspaceBranch,
  initializeNavigation,
  nameWorkspaceConversation,
  selectWorkspaceBranch,
  workspaceBranchList,
  workspaceBranches,
} from "./navigation.ts";
import {
  countCompactions,
  readPiTokenUse,
  recordPiCommit,
} from "./pi-token-use.ts";
import { clearWorkspaceInputQueue, workspaceInputQueue } from "./queue.ts";
import type { TokenUse } from "./token-use.ts";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type {
  ExtensionContext,
  ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { BotProfileDocument, botExtension } from "./bot.ts";
import type { BotAgentManagement } from "./bot-management.ts";
import { WorkspaceBrowser } from "./browser.ts";
import { ignoredFilesExtension } from "./ignored-files.ts";
import { workspaceStorageExtension } from "./workspace-storage.ts";
import { dockerResetExtension } from "./docker-reset.ts";
import { clockExtension } from "./clock.ts";
import { diskFullExtension } from "./disk-full.ts";
import { managerMessageExtension } from "./manager-messages.ts";
import { AgySession, agyAgentUnsupported } from "./agy-agent.ts";
import {
  CLAUDE_INPUT_BOX_IN_USE,
  ClaudeCodeSession,
  isUnsentTextError,
} from "./claude-agent.ts";
import { WorkspaceConnectors, type ConnectorLifecycle } from "./connectors.ts";
import {
  applyGoal,
  applyLoop,
  type LoopRecord,
  createScheduleExtension,
  publicSchedule,
  pendingWakeupNote,
  scheduleDocument,
  applyWakeup,
  askNewChat,
  carrySchedule,
  checkClearChat,
  CLEAR_CHAT_LOOP,
  clearChatAnswer,
  dropLoop,
  loopRunOver,
  type WakeupRecord,
} from "./schedule.ts";
import {
  FreshConversationDocument,
  promptCacheDecision,
  withFreshConversationNotice,
  withNotes,
} from "./fresh-conversation.ts";
import { coalesced } from "./coalesce.ts";
import { shortReason } from "./drain.ts";
import { changeOwnerSchedule, ownerSchedule } from "./owner-schedule.ts";
import {
  isOwnerRequest,
  OWNER_MESSAGES_KEPT,
  OWNER_REQUEST_PREFIX,
  OwnerMessagesDocument,
  ownerRequestId,
  type OwnerTurn,
  type OwnerTurnAnswer,
} from "./owner-messages.ts";
import {
  type ChatClear,
  cameFirst,
  chatClears,
  clearedChatNote,
  firstMessageError,
  messageWithFileError,
  rememberChatClear,
} from "./chat-clear.ts";
import { IdleWatch } from "./idle.ts";
import {
  ApiError,
  type RunnerEvent,
  type TurnOutcome,
  type WorkspaceConfig,
} from "./types.ts";
import {
  parseWorkspaceSettingsPatch,
  WorkspaceBehaviorSettings,
} from "./workspace-settings.ts";

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

type BashHistoryData = {
  operationId: string;
  requestId: string;
  message: BashResult;
  timestamp: number;
};

export function entryEvent(
  config: WorkspaceConfig,
  entry: EntryRecord,
): RunnerEvent | undefined {
  const custom = entry.data as Record<string, unknown> | undefined;
  const message = entry.model?.[0];
  const timestamp = new Date(
    typeof custom?.timestamp === "number"
      ? custom.timestamp
      : typeof message?.timestamp === "number"
        ? message.timestamp
        : 0,
  ).toISOString();
  const base = { seq: Number(entry.id), workspaceId: config.id, timestamp };
  if (entry.kind === "adm.message")
    return { ...base, kind: "message", data: custom ?? {} };
  if (entry.kind === "adm.status")
    return { ...base, kind: "status", data: custom ?? {} };
  if (entry.kind === "admbash")
    return { ...base, kind: "message", data: custom ?? {} };
  if (message?.role === "user")
    return {
      ...base,
      kind: "user",
      data: { text: textContent(message.content), message },
    };
  if (message?.role === "assistant")
    return {
      ...base,
      kind: "assistant",
      data: {
        text: textContent(message.content),
        message,
        stopReason: message.stopReason,
        usage: message.usage,
        ...(message.errorMessage ? { error: message.errorMessage } : {}),
      },
    };
  if (message?.role === "toolResult")
    return {
      ...base,
      kind: "tool",
      data: {
        name: message.toolName,
        text: textContent(message.content),
        isError: message.isError,
        message,
        toolCallId: message.toolCallId,
        details: message.details,
        durationMs: message.durationMs,
      },
    };
  return undefined;
}

/** `resume()`'s prompt, which goes on with the turn whose model call failed. */
const RESUMED_REQUEST =
  /^Continue the unanswered request from assistant error entry (\d+)\.$/;

/**
 * The last turn in `entries`, or the last one that read `requestId`. A prompt
 * begins a turn when nothing was left to do after the model's last answer;
 * else it goes on with the one before. Without the chat's start (`whole`), the
 * first turn of the list may have begun earlier, so it is not told.
 */
function ownerTurnIn(
  entries: EntryRecord[],
  requestId: string | undefined,
  whole: boolean,
): OwnerTurn | undefined {
  let turn: (OwnerTurn & { sent: string[] }) | undefined;
  let found: typeof turn;
  let ended = whole;
  for (const entry of entries) {
    if (entry.kind === "adm.message")
      turn?.sent.push(String((entry.data as { text?: unknown })?.text ?? ""));
    const message = entry.model?.[0];
    if (message?.role === "user") {
      const text = textContent(message.content);
      if (ended && !(turn && RESUMED_REQUEST.test(text))) {
        turn = {
          id: String(Number(entry.id)),
          requestIds: [],
          state: "working",
          text: null,
          sent: [],
        };
        if (!requestId) found = turn;
      }
      ended = false;
      const id = ownerRequestId(text);
      if (id) turn?.requestIds.push(id);
      if (id && id === requestId) found = turn;
    } else if (message?.role === "assistant") {
      const { stopReason } = message;
      ended = stopReason !== "toolUse";
      if (turn)
        turn.state = !ended
          ? "working"
          : stopReason === "error" || stopReason === "aborted"
            ? "failed"
            : "finished";
    }
  }
  if (!found) return undefined;
  const { sent, ...told } = found;
  return { ...told, text: sent.length ? sent.join("\n\n") : null };
}

/** What a loop's run waits for, by the code its delivery was refused with. */
const LOOP_WAITS_FOR: Record<string, string> = {
  WORKSPACE_BUSY: "the bot's current work",
  AGENT_BUSY: "the bot's current work",
  CLAUDE_CODE_WAITING: "an answer to the bot's question",
};

// A sleeping background task (a loop waiting for its next occurrence) holds no
// work. A sleeping turn does: it waits to try its model call again.
function agentIsBusy(task: TaskInspection) {
  const status = task.record.state.status;
  return (
    status !== "terminal" && !(status === "sleeping" && task.record.background)
  );
}

const isScheduleTask = (task: TaskInspection) =>
  task.record.kind === "adm.loop" || task.record.kind === "adm.wakeup";

/** Whose clear a run in a new chat is. */
const clearedBy = ({
  once,
  prompt,
}: LoopRecord): Omit<ChatClear, "at" | "chat"> =>
  once
    ? {
        by: "bot",
        reason: once.reason,
        ...(prompt ? { continued: true } : {}),
      }
    : { by: "schedule" };

export class Workspace {
  config: WorkspaceConfig;
  resources?: WorkspaceResources;
  agentsFile?: WorkspaceAgentsFile;
  harness: Awaited<ReturnType<typeof Harness.open>>;
  conversation: Awaited<
    ReturnType<Awaited<ReturnType<typeof Harness.open>>["root"]>
  >;
  events = new EventEmitter();
  private bashStreams = new Map<
    string,
    {
      next: number;
      bytes: number;
      chunks: {
        operationId: string;
        sequence: number;
        text: string;
        stream: "stdout" | "stderr";
      }[];
    }
  >();
  closed = false;
  passive = false;
  private readonly openedAt = Date.now();
  /** Since when the agent has been idle (ADM-198). */
  readonly idle = new IdleWatch(this);
  /** Open attach streams, and when work last began: what `idle` looks at. */
  attached = 0;
  lastWorkAt = 0;
  /**
   * Requests that may bring work, from before the lifecycle authorizes them
   * until they are answered: `open` now, `seen` ever.
   */
  readonly workRequests = { open: 0, seen: 0 };
  lastError?: string;
  localEnv?: NodeExecutionEnv;
  kubeEnv?: KubernetesExecutionEnv;
  private execution?: ExecutionEnv;
  private accepting = true;
  private extensionOperations = new Map<string, ExtensionCommandOperation>();
  private extensionRequests = new Map<
    string,
    { fingerprint: string; operationId: string }
  >();
  private extensionIdle = true;
  private extensionUsage?: { tokens: number; contextWindow: number };
  private admissions = Promise.resolve();
  private models: Models;
  private behaviorSettings: WorkspaceBehaviorSettings;
  private cacheWarming: WorkspaceCacheWarming;
  private registry: ReturnType<typeof createRegistry>;
  private readonly assertActive: (signal?: AbortSignal) => Promise<void>;
  private readonly loopTask: ReturnType<
    typeof createScheduleExtension
  >["loopTask"];
  private readonly wakeupTask: ReturnType<
    typeof createScheduleExtension
  >["wakeupTask"];
  private commitObservation: { detach(): void };
  private tokenUse?: TokenUse;
  private sandbox?: CodemodeSandbox;
  private connectors?: WorkspaceConnectors;
  browser?: WorkspaceBrowser;
  /** Claude Code in tmux, for harness claude: Pi takes no turns (TASK-141). */
  claudeCode?: ClaudeCodeSession;
  /** Antigravity CLI over ACP, for harness agy: Pi takes no turns (ADM-393). */
  agy?: AgySession;
  /** Non-Pi agent driving this workspace (Claude Code or agy), if any. */
  get externalAgent(): ClaudeCodeSession | AgySession | undefined {
    return this.claudeCode ?? this.agy;
  }
  private constructor(
    config: WorkspaceConfig,
    harness: Workspace["harness"],
    conversation: Workspace["conversation"],
    models: Models,
    behaviorSettings: WorkspaceBehaviorSettings,
    cacheWarming: WorkspaceCacheWarming,
    registry: ReturnType<typeof createRegistry>,
    assertActive: (signal?: AbortSignal) => Promise<void>,
    loopTask: Workspace["loopTask"],
    wakeupTask: Workspace["wakeupTask"],
    connectors?: WorkspaceConnectors,
    agentsFile?: WorkspaceAgentsFile,
    connectorLifecycle?: ConnectorLifecycle,
    runnerStateDirectory?: string,
  ) {
    this.config = config;
    if (config.harness === "claude") {
      this.claudeCode = new ClaudeCodeSession(config, connectors);
      this.claudeCode.newConversationNote = async (requestId) => {
        const schedule = await this.harness.snapshot(
          scheduleDocument,
          this.conversation.id,
          context,
        );
        const wakeup = pendingWakeupNote(schedule?.wakeup, requestId);
        const once = schedule?.loops.find(
          (loop) => loop.once && loop.pendingRequestId === requestId,
        )?.once;
        return once
          ? clearedChatNote({ at: Date.now(), by: "bot", ...once }, wakeup)
          : wakeup;
      };
      this.claudeCode.clearedChatNote = async () => {
        const clear = (await chatClears(config)).at(-1);
        // The prompt that came along says all of it (newConversationNote).
        if (
          !clear ||
          clear.by === "schedule" ||
          clear.continued ||
          !(await this.claudeCode!.isEmptyChat(clear.chat))
        )
          return undefined;
        const wakeup = (
          await this.harness.snapshot(
            scheduleDocument,
            this.conversation.id,
            context,
          )
        )?.wakeup;
        return clearedChatNote(
          clear,
          // Not the wakeup being delivered: it is this prompt.
          pendingWakeupNote(wakeup, wakeup?.pendingRequestId || undefined),
        );
      };
    } else if (config.harness === "agy") {
      this.agy = new AgySession(config, {
        runnerStateDirectory,
        connectors,
        agentsFile,
        connectorLifecycle,
        assertActive,
      });
    }
    this.harness = harness;
    this.conversation = conversation;
    this.models = models;
    this.behaviorSettings = behaviorSettings;
    this.cacheWarming = cacheWarming;
    this.registry = registry;
    this.assertActive = assertActive;
    this.loopTask = loopTask;
    this.wakeupTask = wakeupTask;
    this.connectors = connectors;
    // Every Durable commit: `waitForTurn` re-checks on it (TASK-244).
    this.events.setMaxListeners(0);
    this.commitObservation = harness.observeCommits({
      advance: (publication) => {
        this.events.emit("commit");
        if (this.tokenUse) recordPiCommit(this.tokenUse, publication);
        return this.cacheWarming.observeCommit(publication);
      },
      // The Session ended: close() is already under way or the storage failed,
      // which closes the Harness and fails every later call loudly.
      end: () => {},
    });
  }

  async extensionContext(
    signal?: AbortSignal,
    generationBusy = false,
  ): Promise<ExtensionContext> {
    signal?.throwIfAborted();
    const selected = (await this.conversation.agent(context)).model;
    const model = selected
      ? this.models.getModel(selected.provider, selected.modelId)
      : undefined;
    if (model && this.extensionUsage)
      this.extensionUsage.contextWindow = model.contextWindow;
    const registry = new Proxy(
      {
        getAll: () => this.models.getModels(),
        find: (provider: string, modelId: string) =>
          this.models.getModel(provider, modelId),
        getProvider: (provider: string) => this.models.getProvider(provider),
        getProviderDisplayName: (provider: string) =>
          this.models.getProvider(provider)?.name ?? provider,
      },
      {
        get(target, property, receiver) {
          if (Reflect.has(target, property))
            return Reflect.get(target, property, receiver);
          throw new Error(
            `Pi extension operation modelRegistry.${String(property)} is not supported by the Durable bridge`,
          );
        },
      },
    );
    const ui = new Proxy(
      {},
      {
        get: (_target, property) => {
          throw new Error(
            `Pi extension operation ui.${String(property)} is not available in this Durable context`,
          );
        },
      },
    ) as ExtensionUIContext;
    return {
      ui,
      mode: "rpc",
      hasUI: false,
      cwd: this.config.cwd ?? this.config.localRoot ?? "/workspace",
      sessionManager: new Proxy(
        {},
        {
          get: (_target, property) => {
            throw new Error(
              `Pi sessionManager.${String(property)} is unavailable because this workspace uses Durable history`,
            );
          },
        },
      ) as ExtensionContext["sessionManager"],
      modelRegistry: registry as unknown as ExtensionContext["modelRegistry"],
      model,
      scopedModels: [],
      signal,
      isIdle: () => (generationBusy ? false : this.extensionIdle),
      isProjectTrusted: () => this.resources?.trust().trusted ?? false,
      hasPendingMessages: () => {
        throw new Error(
          "Pi pending-message state is not available through Durable conversations",
        );
      },
      abort: () => {
        void this.conversation.abort(context, { background: true });
      },
      shutdown: () => {
        throw new Error(
          "Pi extension shutdown is not available in a Durable workspace",
        );
      },
      getContextUsage: () => {
        if (!this.extensionUsage) return undefined;
        const percent = this.extensionUsage.contextWindow
          ? (this.extensionUsage.tokens / this.extensionUsage.contextWindow) *
            100
          : null;
        return {
          tokens: this.extensionUsage.tokens,
          contextWindow: this.extensionUsage.contextWindow,
          percent,
        };
      },
      compact: (options) => {
        void this.conversation.compact(options?.customInstructions, context);
      },
      getSystemPrompt: () => {
        throw new Error(
          "Pi getSystemPrompt is unavailable outside a provider request",
        );
      },
    };
  }

  static async open(
    config: WorkspaceConfig,
    directory: string,
    assertActive: (signal?: AbortSignal) => Promise<void>,
    authPath?: string,
    botAgents?: BotAgentManagement,
    passive = false,
    deferActivation = false,
    runtimeProvider?: string,
    availability?: LifecycleAuthorityAvailability,
    connectorLifecycle?: ConnectorLifecycle,
    tokenUse?: TokenUse,
  ): Promise<Workspace> {
    if (config.harness === "agy" && config.role !== "coding")
      throw new ApiError(
        400,
        "INVALID_HARNESS",
        "harness agy is only for coding workspaces; agy bots are not supported yet",
      );
    if (!passive) await assertActive();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    const behaviorSettings = await WorkspaceBehaviorSettings.open(
      directory,
      () => assertActive(),
    );
    let openedWorkspace: Workspace | undefined;
    let reportedError: string | undefined;
    const recordError = (error: unknown) => {
      reportedError = (
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error)
      ).slice(0, 2000);
      if (openedWorkspace) openedWorkspace.lastError = reportedError;
    };
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: "workspace-user-bash",
        tasks: [UserBashTask],
        hooks: [
          hook(UserBashTask, {
            assertActive: (signal) => assertActive(signal),
            output: (operationId, text, stream) => {
              const workspace = openedWorkspace;
              if (!workspace) return;
              const state = workspace.bashStreams.get(operationId) ?? {
                next: 1,
                bytes: 0,
                chunks: [],
              };
              const chunk = {
                operationId,
                sequence: state.next++,
                text,
                stream,
              };
              state.chunks.push(chunk);
              state.bytes += Buffer.byteLength(text);
              while (state.bytes > 256 * 1024 && state.chunks.length) {
                const dropped = state.chunks.shift()!;
                state.bytes -= Buffer.byteLength(dropped.text);
              }
              workspace.bashStreams.set(operationId, state);
              workspace.events.emit("bash", chunk);
            },
          }),
        ],
      }),
    );
    const schedule = createScheduleExtension(
      config.role === "bot",
      config.noControl === true,
      (loopId, requestId, generation, conversationId, call) => {
        if (!openedWorkspace)
          throw new Error("Workspace is not ready to admit scheduled input");
        return openedWorkspace.admitLoopInput(
          loopId,
          requestId,
          generation,
          conversationId,
          call,
        );
      },
      (wakeup, conversationId, call) => {
        if (!openedWorkspace)
          throw new Error("Workspace is not ready to admit a wakeup");
        return openedWorkspace.admitWakeupInput(wakeup, conversationId, call);
      },
      () => openedWorkspace!.newestMessage(),
    );
    registry.install(schedule.extension);
    let localEnv: NodeExecutionEnv | undefined;
    let kubeEnv: KubernetesExecutionEnv | undefined;
    let sandbox: CodemodeSandbox | undefined;
    let connectors: WorkspaceConnectors | undefined;
    let browser: WorkspaceBrowser | undefined;
    let closeOpenedState: (() => Promise<void>) | undefined;
    try {
      // Bots get the same shell and file tools, working in their own folder
      // (~ in a Pod): they have no repository, but keep notes and run scripts.
      {
        registry.install(CodingTools);
        if (config.environment === "local" || config.environment === "pod") {
          await mkdir(config.localRoot!, { recursive: true });
          localEnv = new NodeExecutionEnv({
            cwd: config.cwd ?? config.localRoot!,
          });
        } else if (!passive) {
          kubeEnv = new KubernetesExecutionEnv({
            kubectl: config.kubectl ?? "kubectl",
            kubeconfig: config.kubeconfig,
            namespace: config.namespace!,
            container: config.container ?? "dev",
            cwd: config.cwd ?? "/repos",
            script: config.remoteEnv ?? defaultRemoteEnv,
          });
        }
      }
      if (connectorLifecycle && !passive) {
        // Coding agents and bots alike; the lifecycle's catalog has only this
        // workspace's connectors.
        connectors = new WorkspaceConnectors(
          connectorLifecycle,
          // Claude Code and agy do not use Pi's connector tools.
          config.harness === "claude" || config.harness === "agy"
            ? undefined
            : registry,
          assertActive,
          config.hiddenTools,
        );
        await connectors.reconcile();
      }
      if (
        config.environment === "pod" &&
        !passive &&
        (config.role === "coding" ||
          (config.role === "bot" && Boolean(config.browserUrl)))
      ) {
        browser = new WorkspaceBrowser(
          config.role === "bot"
            ? { url: config.browserUrl! }
            : { workspaceRoot: config.localRoot! },
          registry,
          assertActive,
        );
        browser.open();
      }
      if (
        config.role === "coding" &&
        config.environment === "pod" &&
        !passive &&
        config.repositories
      )
        registry.install(ignoredFilesExtension);
      if (config.environment === "pod" && !passive)
        registry.install(workspaceStorageExtension(config.role));
      if (config.environment === "pod" && !passive)
        registry.install(diskFullExtension());
      if (
        config.environment === "pod" &&
        !passive &&
        config.role === "coding" &&
        process.env.DOCKER_HOST
      )
        registry.install(dockerResetExtension(process.env.DOCKER_HOST));
      if (config.role === "coding" && config.manager && !passive) {
        if (!connectorLifecycle)
          throw new Error(
            `Coding workspace ${config.id} has manager ${config.manager} but no lifecycle to deliver messageManager through`,
          );
        registry.install(
          managerMessageExtension(config, connectorLifecycle, assertActive),
        );
      }
      if (config.role === "bot") {
        sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
        if (!botAgents)
          throw new Error("Bot agent management transport is not configured");
        registry.install(botExtension(config, assertActive, botAgents));
        registry.install(clockExtension);
        registry.install(createCodemodeExtension({ sandbox, models: false }));
      }
      const resources =
        config.role === "coding" && config.environment !== "kubernetes"
          ? new WorkspaceResources(config, directory, () => assertActive())
          : undefined;
      const agentsFile =
        config.role === "coding" && connectorLifecycle && !passive
          ? new WorkspaceAgentsFile(connectorLifecycle)
          : undefined;
      if (resources && !passive) {
        await resources.reload();
        registry.install(
          createDurableExtensionBridge(resources.extensions(), assertActive),
        );
      }
      registry.install(
        defineExtension({
          name: "workspace-lifecycle",
          hooks: [
            hook(ToolTask, {
              beforeTool: async (_call, _api, context) => {
                await assertActive(context.abortSignal);
                return undefined;
              },
            }),
            hook(GenerationTask, {
              beforeRequest: async (request, _api, context) => {
                await assertActive(context.abortSignal);
                openedWorkspace?.setExtensionGenerationBusy(true);
                // The read happens at the start of this request. A save during
                // an in-flight turn is included on the next one.
                const shared = agentsFile
                  ? await agentsFile.refresh()
                  : undefined;
                if (resources)
                  return {
                    messages: await resources.requestMessages(
                      request.messages,
                      shared,
                    ),
                  };
                const messages = messagesWithSharedAgentsFile(
                  request.messages,
                  shared,
                );
                return messages === request.messages ? undefined : { messages };
              },
              afterResponse: async (message, api) => {
                openedWorkspace?.setExtensionGenerationBusy(false);
                openedWorkspace?.setExtensionUsage(message.usage.totalTokens);
                reportedError =
                  message.stopReason === "error"
                    ? (message.errorMessage ?? "The provider request failed")
                    : undefined;
                if (openedWorkspace) openedWorkspace.lastError = reportedError;
                await openedWorkspace?.cacheWarming.afterResponse(
                  message,
                  Number(api.conversationId),
                );
              },
            }),
          ],
        }),
      );
      const execution: ExecutionEnv | undefined = localEnv ?? kubeEnv;
      const databasePath = join(directory, "session.sqlite");
      const storage = await openNodeSqliteStorage(databasePath);
      closeOpenedState = () => storage.close(context);
      await chmod(databasePath, 0o600);
      const models = await workspaceModels(
        config.model?.provider ?? runtimeProvider,
        authPath,
        config.localRoot ?? "/workspace",
        availability,
      );
      const cacheWarming = WorkspaceCacheWarming.open(
        models,
        () => behaviorSettings.current.cacheWarmingMode,
        assertActive,
        recordError,
        () =>
          openedWorkspace?.config.model
            ? `${openedWorkspace.config.model.provider}/${openedWorkspace.config.model.id}`
            : undefined,
        () =>
          openedWorkspace?.conversation
            ? Number(openedWorkspace.conversation.id)
            : undefined,
      );
      const warmingModels = cacheWarming.wrapModels();
      const harnessModels = tokenUse
        ? countCompactions(tokenUse, warmingModels)
        : warmingModels;
      const fencedStorage = new Proxy(storage, {
        get(target, property) {
          if (property === "commit")
            return async (...args: Parameters<typeof target.commit>) => {
              if (config.environment === "pod") await assertActive();
              return target.commit(...args);
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const harness = await Harness.open(
        fencedStorage,
        {
          models: harnessModels,
          registry,
          settings: behaviorSettings.harness,
          ...(execution ? { env: () => openedWorkspace!.execution! } : {}),
          onReport: recordError,
        },
        context,
      );
      closeOpenedState = () => harness.close(context);
      const conversation = await harness.root(context, {
        agent: config.model
          ? {
              model: {
                provider: config.model.provider,
                modelId: config.model.id,
              },
            }
          : {},
        init:
          config.role === "bot" && config.onboardingRequired
            ? async (tx, conversationId) => {
                const profile = await tx.doc(
                  BotProfileDocument,
                  conversationId,
                );
                profile.state = "collecting";
              }
            : undefined,
      });
      await initializeNavigation(harness, Number(conversation.id));
      const activeConversation = await activeWorkspaceConversation(harness);
      await cacheWarming.attachConversation(activeConversation);
      const selectedModel = (await activeConversation.agent(context)).model;
      const effectiveConfig: WorkspaceConfig = {
        ...config,
        ...(selectedModel
          ? {
              model: {
                provider: selectedModel.provider,
                id: selectedModel.modelId,
              },
            }
          : { model: undefined }),
      };
      const workspace = new Workspace(
        effectiveConfig,
        harness,
        activeConversation,
        models,
        behaviorSettings,
        cacheWarming,
        registry,
        assertActive,
        schedule.loopTask,
        schedule.wakeupTask,
        connectors,
        agentsFile,
        connectorLifecycle,
        directory,
      );
      openedWorkspace = workspace;
      if (tokenUse) {
        workspace.tokenUse = tokenUse;
        // Not awaited: an agent never waits for its old counts.
        void readPiTokenUse(tokenUse, storage);
      }
      workspace.resources = resources;
      workspace.agentsFile = agentsFile;
      workspace.browser = browser;
      if (!passive) workspace.refreshExtensionRegistry();
      workspace.lastError = reportedError;
      workspace.localEnv = localEnv;
      workspace.kubeEnv = kubeEnv;
      workspace.execution = localEnv ?? kubeEnv;
      workspace.sandbox = sandbox;
      workspace.passive = passive;
      if (passive) workspace.accepting = false;
      if (!passive) await workspace.recoverExtensionOperations();
      if (!passive && !deferActivation) await workspace.activate();
      return workspace;
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      for (const cleanup of [
        openedWorkspace ? () => openedWorkspace!.close(true) : closeOpenedState,
        openedWorkspace ? undefined : connectors?.close.bind(connectors),
        openedWorkspace ? undefined : browser?.close.bind(browser),
        openedWorkspace ? undefined : sandbox?.close.bind(sandbox),
        openedWorkspace ? undefined : kubeEnv?.cleanup.bind(kubeEnv, context),
        openedWorkspace ? undefined : localEnv?.cleanup.bind(localEnv, context),
      ]) {
        if (!cleanup) continue;
        try {
          await cleanup();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length)
        throw new AggregateError(
          [error, ...cleanupErrors],
          "Workspace open failed and cleanup was incomplete",
        );
      throw error;
    }
  }

  /** Goals, loops and wakeup, and what those that are due wait for. */
  async schedule(conversation: Conversation = this.conversation) {
    const { goals, loops, wakeup } = publicSchedule(
      await this.harness.snapshot(scheduleDocument, conversation.id, context),
    );
    const waiting = (id: string) => {
      const waitingFor = this.putOff.get(id);
      return waitingFor ? { waitingFor } : {};
    };
    return {
      goals,
      loops: loops.map((loop) => ({ ...loop, ...waiting(loop.id) })),
      wakeup: wakeup && { ...wakeup, ...waiting(wakeup.id) },
    };
  }

  async status() {
    for (;;) {
      const { conversation } = this;
      const status = await this.statusOf(conversation);
      // The chat may have changed meanwhile, and its loops moved with it.
      if (this.conversation === conversation) return status;
    }
  }

  private async statusOf(conversation: Conversation) {
    const inspection = await this.harness.inspect(context);
    const schedule = await this.schedule(conversation);
    const busy = inspection.tasks.some((task) => agentIsBusy(task));
    const activeBash = inspection.tasks.flatMap((task) => {
      if (
        task.record.kind !== "adm.user-bash" ||
        Number(task.record.conversationId) !== Number(conversation.id)
      )
        return [];
      const input = task.record.input as BashInput;
      return [
        {
          operationId: input.operationId,
          requestId: input.requestId,
          command: input.command,
          excludeFromContext: input.excludeFromContext === true,
        },
      ];
    });
    const recent = await conversation.entries(
      { order: "descending" },
      1000,
      undefined,
      context,
    );
    const latestAssistant = recent.items.find(
      (entry) => entry.model?.[0]?.role === "assistant",
    )?.model?.[0];
    const error =
      latestAssistant?.role === "assistant" &&
      latestAssistant.stopReason === "error"
        ? (latestAssistant.errorMessage ?? "The provider request failed")
        : this.lastError;
    const profile =
      this.config.role === "bot"
        ? await this.harness.snapshot(
            BotProfileDocument,
            conversation.id,
            context,
          )
        : undefined;
    const status =
      this.passive || this.closed
        ? "deleted"
        : !this.config.model
          ? "needs_model"
          : busy
            ? "running"
            : error
              ? "error"
              : "idle";
    const { tools } = await conversation.agent(context);
    return {
      ...this.config,
      conversationId: Number(conversation.id),
      ...(profile ? { profile } : {}),
      activeBash,
      cacheWarming: this.cacheWarming.status,
      status,
      goals: schedule.goals,
      loops: schedule.loops,
      wakeup: schedule.wakeup,
      tasks: inspection.tasks,
      error,
      connectors: this.connectors?.status() ?? [],
      ...(this.browser ? { browser: this.browser.status() } : {}),
      ...(this.agentsFile?.status()
        ? { agentsFile: this.agentsFile.status() }
        : {}),
      tools: tools.map((tool) => tool.name),
    };
  }

  async input(
    message: UserInput,
    requestId?: string,
    whenBusy: "steer" | "followUp" | "reject" = "steer",
  ): Promise<{ submissionId?: number; status: string }> {
    // Before the connector refresh, so a prompt that can't run fails at once,
    // but admitted, so a runner that lost the workspace says that instead.
    if (!this.config.model)
      await this.withAdmission(async () => this.requireModel());
    // Connector changes reach running agents as a turn starts.
    await this.connectors?.refresh();
    return this.withAdmission(async () => {
      this.requireModel();
      // Pi knows a request ID only in its own conversation.
      const owners = isOwnerRequest(requestId);
      if (owners && (await this.chatOfOwnerMessage(requestId!)))
        return { status: "admitted" };
      await this.freshConversationIfCacheExpired(this.conversation.id);
      const submissionId = await this.submitTurn(
        this.conversation,
        {
          type: "input",
          content: message,
          ...(requestId ? { requestId } : {}),
          whenBusy,
        },
        context,
        owners
          ? async (tx) => {
              const { messages } = await tx.doc(OwnerMessagesDocument);
              messages.push({
                requestId: requestId!,
                conversationId: Number(this.conversation.id),
              });
              if (messages.length > OWNER_MESSAGES_KEPT) messages.shift();
            }
          : undefined,
      );
      return { submissionId: Number(submissionId), status: "admitted" };
    });
  }

  /** The conversation that took one of the owner's messages (ADM-379). */
  private async chatOfOwnerMessage(requestId: string) {
    const taken = await this.harness.snapshot(OwnerMessagesDocument, context);
    return taken?.messages.find((message) => message.requestId === requestId)
      ?.conversationId;
  }

  /**
   * What the owner's website sees (ADM-379): what the bot does now, and its
   * last turn, or the one that read the message `requestId`. Of a turn only
   * what the bot sent the user, since its other output is private.
   */
  async ownerTurn(requestId?: string): Promise<OwnerTurnAnswer> {
    let conversation = this.conversation;
    let known = true;
    if (requestId) {
      const id = await this.chatOfOwnerMessage(
        `${OWNER_REQUEST_PREFIX}${requestId}`,
      );
      const chat =
        id !== undefined &&
        (await this.harness.conversation(
          id as unknown as ConversationId,
          context,
        ));
      if (chat) conversation = chat;
      else known = false;
    }
    for (;;) {
      const turn = known
        ? await this.readOwnerTurn(conversation, requestId)
        : undefined;
      const { status } = await this.status();
      const answer = {
        status:
          status === "running"
            ? ("working" as const)
            : status === "idle"
              ? ("idle" as const)
              : ("error" as const),
        known,
      };
      if (!turn) return { ...answer, turn: null };
      const { newest, ...told } = turn;
      if (told.state === "working" && status !== "running") {
        // It ended since it was read, unless nothing was written.
        const now = await this.readOwnerTurn(conversation, requestId);
        if (now?.newest !== newest) continue;
        told.state = "failed";
      }
      if (told.state === "working") told.text = null;
      return { ...answer, turn: told };
    }
  }

  /** From the newest entry back to the prompt that began the turn. */
  private async readOwnerTurn(conversation: Conversation, requestId?: string) {
    const entries: EntryRecord[] = [];
    let cursor: Parameters<typeof conversation.entries>[2];
    for (;;) {
      const page = await conversation.entries(
        { order: "descending" },
        1000,
        cursor,
        context,
      );
      entries.unshift(...page.items.toReversed());
      cursor = page.next;
      const found = ownerTurnIn(entries, requestId, cursor === undefined);
      if (found || cursor === undefined)
        return (
          found && {
            ...found,
            id: `${Number(conversation.id)}:${found.id}`,
            newest: Number(entries.at(-1)!.id),
          }
        );
    }
  }

  /**
   * `adm rename` (ADM-86), heard of at the next lease renewal: what the agent
   * and its errors say from now on (`adm NAME`) has to name it as it is.
   */
  renamed(name: string) {
    if (this.config.name === name) return;
    this.config = { ...this.config, name };
    if (this.externalAgent) this.externalAgent.config.name = name;
  }

  private requireModel() {
    if (!this.config.model)
      throw new ApiError(
        409,
        "MODEL_REQUIRED",
        "This agent has no model. Send the prompt with adm prompt NAME MESSAGE --model PROVIDER/MODEL_ID, or pick one with /model in adm attach NAME",
      );
  }

  /**
   * A Pi bot about to start a turn after its prompt cache expired starts a
   * new conversation instead (TASK-149), taking its goals, loops and wakeup
   * along. Only from the active conversation while no run is going; the
   * last model call (an answer or a cache warm) is what the cache lives
   * from. Returns whether it switched. Runs while admitted.
   */
  private async freshConversationIfCacheExpired(from: ConversationId) {
    if (this.config.role !== "bot" || this.externalAgent) return false;
    if (Number(from) !== Number(this.conversation.id)) return false;
    const inspection = await this.harness.inspect(context);
    if (
      inspection.tasks.some(
        (task) => agentIsBusy(task) && !isScheduleTask(task),
      )
    )
      return false;
    const lastCall = await this.lastModelCall();
    if (!lastCall) return false;
    const decision = promptCacheDecision(
      lastCall.provider,
      lastCall.at,
      Date.now(),
    );
    const idle = Math.round(decision.idleMs / 60_000);
    const bot = this.config.name ?? this.config.id;
    if (decision.lifetimeMs === undefined) {
      if (!this.unknownCacheProviders.has(lastCall.provider)) {
        this.unknownCacheProviders.add(lastCall.provider);
        console.error(
          `adm runner: bot ${bot} keeps its conversation after ${idle} min idle: no prompt-cache lifetime known for ${lastCall.provider}`,
        );
      }
      return false;
    }
    if (!decision.fresh) return false;
    await this.startConversation(async (tx, conversationId) => {
      const fresh = await tx.doc(FreshConversationDocument, conversationId);
      fresh.noticePending = true;
    });
    console.error(
      `adm runner: bot ${bot} started a new conversation after ${idle} min idle (cache lifetime ${Math.round(decision.lifetimeMs / 60_000)} min for ${lastCall.provider})`,
    );
    return true;
  }

  private unknownCacheProviders = new Set<string>();

  /**
   * When the agent last worked (ADM-263): its newest answer, which a Pod
   * restart keeps. A cleared chat has none, so then the newest of the chats
   * before it. Before any, when this runner started.
   */
  async lastWorkedAt() {
    if (this.externalAgent)
      return (await this.externalAgent.lastWorkedAt()) ?? this.openedAt;
    const at = await this.lastAnswerAt(this.conversation);
    if (at !== undefined) return at;
    const { branches } = await workspaceBranches(this.harness);
    for (const { conversationId } of branches.toReversed()) {
      const conversation = await this.harness.conversation(
        conversationId as unknown as ConversationId,
        context,
      );
      const before = conversation && (await this.lastAnswerAt(conversation));
      if (before !== undefined) return before;
    }
    return this.openedAt;
  }

  private async lastAnswerAt(conversation: Conversation) {
    const page = await conversation.entries(
      { order: "descending" },
      1000,
      undefined,
      context,
    );
    for (const entry of page.items) {
      const message = entry.model?.find((item) => item.role === "assistant");
      if (message?.role === "assistant") return message.timestamp;
    }
    return undefined;
  }

  /** The active conversation's newest model call: an answer or a cache warm. */
  private async lastModelCall() {
    const page = await this.conversation.entries(
      { order: "descending" },
      1000,
      undefined,
      context,
    );
    for (const entry of page.items) {
      if (entry.kind === "adm.cache_warm") {
        const data = entry.data as { provider?: unknown; timestamp?: unknown };
        if (
          typeof data?.provider === "string" &&
          typeof data.timestamp === "string"
        )
          return { provider: data.provider, at: Date.parse(data.timestamp) };
      }
      const message = entry.model?.find((item) => item.role === "assistant");
      if (message?.role === "assistant")
        return { provider: message.provider, at: message.timestamp };
    }
    return undefined;
  }

  /**
   * Submits a turn's input, with the fresh-conversation notice in front of
   * the first one in a conversation started for an expired cache.
   */
  private async submitTurn(
    owner: Conversation,
    draft: SubmissionDraft,
    call: Context,
    also?: (tx: Tx) => Promise<void>,
  ) {
    this.lastWorkAt = Date.now();
    const fresh = await this.harness.snapshot(
      FreshConversationDocument,
      owner.id,
      call,
    );
    if (!fresh?.noticePending && !also)
      return (await owner.submit(draft, call)).id;
    return owner.commit(async (tx) => {
      await also?.(tx);
      const doc = await tx.doc(FreshConversationDocument, owner.id);
      const notice = doc.noticePending;
      const cleared = doc.cleared;
      doc.noticePending = false;
      if (!notice) return owner.admit(tx, draft);
      const { wakeup } = await tx.doc(scheduleDocument, owner.id);
      const requestId = "requestId" in draft ? draft.requestId : undefined;
      const wakeupNote = pendingWakeupNote(wakeup, requestId);
      return owner.admit(
        tx,
        cleared
          ? withNotes(draft, undefined, clearedChatNote(cleared, wakeupNote))
          : withFreshConversationNotice(draft, wakeupNote),
      );
    }, call);
  }

  /**
   * Empties the bot's chat (ADM-201), or says that it was empty already.
   * Refuses while the bot has unfinished work.
   */
  async clearChat(by: ChatClear["by"]) {
    this.requireBotChat();
    if (this.agy) throw agyAgentUnsupported("clear");
    const cleared = this.claudeCode
      ? // Admitted, so no wakeup is typed into the clear.
        await this.withAdmission(() => this.claudeCode!.clearChat(by))
      : await this.clearPiChat(by);
    if (!cleared) return { cleared: false };
    const { chat, lastMessage } = cleared;
    await this.chatCleared({
      by,
      chat,
      ...(by === "idle" && lastMessage ? { lastMessage } : {}),
    });
    return { cleared: true };
  }

  private requireBotChat() {
    if (this.config.role !== "bot")
      throw new ApiError(
        409,
        "NOT_A_BOT",
        `${this.config.name ?? this.config.id} is a coding agent: only a bot's chat can be cleared. Start its next task in a new chat with adm prompt ${this.config.name ?? "NAME"} TEXT --clear`,
      );
  }

  private async chatCleared(clear: Omit<ChatClear, "at">) {
    await rememberChatClear(this.config, { at: Date.now(), ...clear });
    process.stderr.write(
      `${JSON.stringify({ level: "info", event: "bot_chat_cleared", workspace: this.config.id, by: clear.by, reason: clear.reason, chat: clear.chat })}\n`,
    );
  }

  private async clearPiChat(by: ChatClear["by"]) {
    return this.withAdmission(async () => {
      await this.assertIdleForNavigation();
      if (!(await this.lastModelCall())) return undefined;
      return this.startClearedChat(by);
    });
  }

  /**
   * The bot asks for a new chat (ADM-211), which starts with the message that
   * it is working on, or empty. Done by `admitLoopInput` once the turn is over.
   */
  async askNewChat(input: unknown) {
    this.requireBotChat();
    const { reason, withMessage } = checkClearChat(input);
    const message = withMessage ? await this.newestMessage() : "";
    await this.withAdmission(() =>
      this.conversation.commit(
        (tx) =>
          askNewChat(tx, this.conversation.id, reason, message, this.loopTask),
        context,
      ),
    );
    return { answer: clearChatAnswer(withMessage) };
  }

  /** The newest message the bot has read, unless its chat began with it. */
  async newestMessage() {
    if (this.claudeCode) return this.claudeCode.newestMessage();
    if (this.agy) throw agyAgentUnsupported("clear");
    const { items } = await this.conversation.entries(
      { order: "descending" },
      1000,
      undefined,
      context,
    );
    const messages = items.flatMap((entry) => entry.model ?? []);
    const at = messages.findIndex((message) => message.role === "user");
    const newest = messages[at];
    if (newest?.role !== "user") throw firstMessageError();
    const parts =
      typeof newest.content === "string"
        ? [{ type: "text" as const, text: newest.content }]
        : newest.content;
    const text = parts
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("");
    const answeredBefore = messages
      .slice(at)
      .some((message) => message.role === "assistant");
    if (cameFirst(text, answeredBefore)) throw firstMessageError();
    if (parts.some((part) => part.type !== "text"))
      throw messageWithFileError();
    return text;
  }

  /** A Pi bot's new chat for a clear. Runs while admitted. */
  private async startClearedChat(by: ChatClear["by"], reason?: string) {
    const lastMessage = await this.lastPublishedMessage();
    await this.startConversation(async (tx, conversationId) => {
      const fresh = await tx.doc(FreshConversationDocument, conversationId);
      fresh.noticePending = true;
      fresh.cleared = {
        at: Date.now(),
        by,
        ...(reason ? { reason } : {}),
        ...(by === "idle" && lastMessage ? { lastMessage } : {}),
      };
      // A message may come in before the one that goes along: no second clear.
      const { loops } = await tx.doc(scheduleDocument, conversationId);
      const asked = loops.find((loop) => loop.once);
      if (by === "bot" && asked) asked.once = { ...asked.once!, cleared: true };
    });
    return { chat: String(this.conversation.id), lastMessage };
  }

  /** The newest sendMessage: a Pi bot's other output is private. */
  private async lastPublishedMessage() {
    const page = await this.conversation.entries(
      { order: "descending" },
      1000,
      undefined,
      context,
    );
    const entry = page.items.find((item) => item.kind === "adm.message");
    return (entry?.data as { text?: string } | undefined)?.text;
  }

  /** The newest entry of the active conversation, 0 when it has none. */
  async latestEntryId() {
    const page = await this.conversation.entries(
      { order: "descending" },
      1,
      undefined,
      context,
    );
    return Number(page.items[0]?.id ?? 0);
  }

  /**
   * How the turn after entry `after` ended, or undefined while it has not:
   * the agent is busy, or no assistant message came after `after` yet.
   */
  private async turnOutcome(after: number): Promise<TurnOutcome | undefined> {
    const inspection = await this.harness.inspect(context);
    if (inspection.tasks.some((task) => agentIsBusy(task))) return undefined;
    const recent = await this.conversation.entries(
      { order: "descending" },
      100,
      undefined,
      context,
    );
    const entry = recent.items.find(
      (item) => item.model?.[0]?.role === "assistant",
    );
    const message = entry?.model?.[0];
    if (!entry || Number(entry.id) <= after || message?.role !== "assistant")
      return undefined;
    const seq = Number(entry.id);
    if (message.stopReason === "error")
      return {
        status: "failed",
        seq,
        error: message.errorMessage ?? "The provider request failed",
      };
    if (message.stopReason === "aborted")
      return { status: "failed", seq, error: "The turn was aborted" };
    if (message.stopReason === "toolUse") return undefined;
    return { status: "completed", seq, reply: textContent(message.content) };
  }

  /**
   * Waits for the turn after entry `after` to end (`adm prompt --wait`,
   * TASK-244), re-checking on every Durable commit rather than on a timer.
   * `waitMs` only bounds the wait: the turn keeps running past it.
   */
  waitForTurn(
    after: number,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<TurnOutcome> {
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (settle: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.events.off("commit", recheck);
        this.events.off("close", closed);
        signal?.removeEventListener("abort", aborted);
        settle();
      };
      // Commits can outpace a check: coalesce, never queue one per commit.
      const recheck = coalesced(
        async () => {
          if (done) return;
          const outcome = await this.turnOutcome(after);
          if (outcome) finish(() => resolve(outcome));
        },
        (error) => finish(() => reject(error)),
      );
      const closed = () =>
        finish(() =>
          reject(
            new ApiError(
              503,
              "WORKSPACE_CLOSED",
              "The workspace closed before the turn ended",
            ),
          ),
        );
      const aborted = () => finish(() => reject(signal?.reason));
      const timer = setTimeout(
        () => finish(() => resolve({ status: "running" })),
        waitMs,
      );
      this.events.on("commit", recheck);
      this.events.once("close", closed);
      signal?.addEventListener("abort", aborted, { once: true });
      recheck();
    });
  }

  /**
   * A bot's promptAgent with conversation "clear": the agent starts a new
   * conversation (only while idle, like /new) and this prompt is its first.
   * A retried request ID is not cleared and sent again (in memory only, like
   * Claude Code agents' receipts).
   */
  async inputInNewConversation(
    message: UserInput,
    requestId: string | undefined,
    whenBusy: "steer" | "followUp" | "reject",
  ) {
    const delivered = requestId ? this.clearedInputs.get(requestId) : undefined;
    if (delivered) return delivered;
    await this.newSession();
    const result = await this.input(message, requestId, whenBusy);
    if (requestId) {
      this.clearedInputs.set(requestId, result);
      if (this.clearedInputs.size > 256)
        this.clearedInputs.delete(this.clearedInputs.keys().next().value!);
    }
    return result;
  }

  private clearedInputs = new Map<
    string,
    { submissionId?: number; status: string }
  >();

  // The conversation's own model; reads no catalogue and makes no provider
  // requests, so runtime status stays fast while the catalogue is slow.
  async conversationSelectedModel() {
    const selected = (await this.conversation.agent(context)).model;
    return selected
      ? { provider: selected.provider, id: selected.modelId }
      : undefined;
  }

  async modelCatalog(signal?: AbortSignal, refresh = false) {
    if (signal?.aborted) throw signal.reason;
    const refreshResult = refresh
      ? await this.models.refresh({ signal })
      : undefined;
    const available = await this.models.getAvailable(undefined, { signal });
    const providers = await workspaceProviderMetadata(this.models, signal);
    const providerErrors = sharedProviderCatalogErrors(this.models);
    const refreshErrors = refreshResult?.errors.size
      ? [...refreshResult.errors.values()].map((error) => error.message)
      : [];
    const errorMessages = [
      ...refreshErrors,
      ...providerErrors.map((entry) => entry.message),
    ];
    return {
      selected: await this.conversationSelectedModel(),
      providers,
      models: available.map((model) => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
        api: model.api,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning,
        input: model.input,
      })),
      error:
        errorMessages.length > 0
          ? errorMessages.join("; ")
          : providers.length > 0 && available.length === 0
            ? "Set workspace credentials before selecting a model."
            : undefined,
      providerErrors,
      refresh: refreshResult
        ? {
            aborted: refreshResult.aborted,
            errors: [...refreshResult.errors].map(([provider, error]) => ({
              provider,
              message: error.message,
            })),
          }
        : undefined,
    };
  }

  async toolMetadata() {
    if (this.config.role !== "coding")
      throw new ApiError(
        403,
        "CODING_RESOURCES_REQUIRED",
        "Tool definitions are available only to the owning coding workspace",
      );
    const agent = await this.conversation.agent(context);
    return {
      tools: agent.tools.map((tool) => ({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })),
      activeToolNames: agent.tools.map((tool) => tool.name),
    };
  }

  async changeModel(provider: string, modelId: string) {
    return this.withAdmission(async () => {
      const inspection = await this.harness.inspect(context);
      if (inspection.tasks.some((task) => agentIsBusy(task)))
        throw new ApiError(
          409,
          "WORKSPACE_BUSY",
          "Model changes apply to the next request; wait for active work to finish",
        );
      const available = await this.models.getAvailable(provider);
      const model = available.find((entry) => entry.id === modelId);
      if (!model) {
        const exists = this.models.getModel(provider, modelId);
        if (!exists)
          throw new ApiError(
            400,
            "MODEL_NOT_FOUND",
            "That model is not in the configured catalog",
          );
        throw new ApiError(
          409,
          "MODEL_AUTH_REQUIRED",
          `Provider ${provider} is not authenticated for model ${modelId}`,
        );
      }
      await this.conversation.configure(
        { model: { provider, modelId } },
        context,
      );
      await this.cacheWarming.cancel();
      const effective = (await this.conversation.agent(context)).model;
      this.config = {
        ...this.config,
        model: effective
          ? { provider: effective.provider, id: effective.modelId }
          : undefined,
      };
      await this.activateWhileAdmitted();
      return { selected: this.config.model };
    });
  }

  private async queueOnboarding() {
    await this.assertActive();
    const profile = await this.harness.snapshot(
      BotProfileDocument,
      this.conversation.id,
      context,
    );
    if (!profile || profile.state === "ready") return;
    await this.conversation.submit(
      {
        type: "input",
        content:
          "ADM bot onboarding: ask the user to choose your identity and purpose. Use sendMessage to publish the setup question, then wait for the user's answer. Save confirmed details with saveProfile.",
        requestId: `onboarding:${this.config.id}`,
        whenBusy: "followUp",
      },
      context,
    );
  }

  private async admitOnboarding() {
    await this.withAdmission(() => this.queueOnboarding());
  }

  /**
   * Whether Durable work starts. Pi needs a model, but a Claude Code
   * workspace has none (spec model null, or one only Claude runs), and its
   * scheduler must still run the bot's wakeups (ADM-192).
   */
  private startsDurableWork() {
    return (
      !this.passive &&
      !this.closed &&
      !this.agy &&
      (!!this.config.model || !!this.claudeCode)
    );
  }

  /** Pi onboards a new bot; a non-Pi bot takes its own first turn. */
  private onboardsPi() {
    return (
      this.config.role === "bot" &&
      !!this.config.onboardingRequired &&
      !this.externalAgent
    );
  }

  private async activateWhileAdmitted() {
    if (!this.startsDurableWork()) return;
    if (this.onboardsPi()) await this.queueOnboarding();
    this.harness.resume();
  }

  async activate() {
    if (this.agy && !this.passive && !this.closed) {
      await this.agy.startSavedConversation();
      return;
    }
    if (!this.startsDurableWork()) return;
    if (this.onboardsPi()) await this.admitOnboarding();
    this.harness.resume();
  }

  async rebindKubernetesConnection(
    kubectl: string,
    kubeconfig: string,
    persist: (config: WorkspaceConfig) => Promise<void>,
  ) {
    return this.withAdmission(async () => {
      if (
        this.config.role !== "coding" ||
        this.config.environment !== "kubernetes"
      )
        throw new ApiError(
          409,
          "CONNECTION_NOT_SUPPORTED",
          "Only Kubernetes coding workspaces have a host connection to rebind",
        );
      const inspection = await this.harness.inspect(context);
      if (inspection.tasks.some((task) => agentIsBusy(task)))
        throw new ApiError(
          409,
          "WORKSPACE_BUSY",
          "Workspace work is active; stop it with adm abort NAME, then retry the reconnect",
        );
      const config = { ...this.config, kubectl, kubeconfig };
      const execution = new KubernetesExecutionEnv({
        kubectl,
        kubeconfig,
        namespace: config.namespace!,
        container: config.container ?? "dev",
        cwd: config.cwd ?? "/repos",
        script: config.remoteEnv ?? defaultRemoteEnv,
      });
      await persist(config);
      await this.kubeEnv?.cleanup(context);
      this.config = config;
      this.kubeEnv = execution;
      this.execution = execution;
      return this.status();
    });
  }

  saveGoal(input: unknown, requestId?: string) {
    return this.withAdmission(() =>
      applyGoal(this.conversation, input, requestId),
    );
  }

  saveLoop(input: unknown, requestId?: string) {
    return this.withAdmission(() =>
      applyLoop(
        this.conversation,
        input,
        this.loopTask,
        this.config.role === "bot",
        requestId,
      ),
    );
  }

  /** `adm loops delete` (ADM-387). */
  deleteLoop(id: unknown) {
    return this.withAdmission(() =>
      this.conversation.commit(async (tx) => {
        const doc = await tx.doc(scheduleDocument, this.conversation.id);
        if (typeof id !== "string" || !dropLoop(doc, id))
          throw new ApiError(404, "LOOP_NOT_FOUND", "Loop not found");
        return { deleted: true };
      }, context),
    );
  }

  /** What a service with the bot's key sees of its schedule (ADM-387). */
  async ownerSchedule() {
    for (;;) {
      const { conversation } = this;
      const schedule = ownerSchedule(
        await this.harness.snapshot(scheduleDocument, conversation.id, context),
      );
      // The chat may have changed meanwhile, and its loops moved with it.
      if (this.conversation === conversation) return schedule;
    }
  }

  changeOwnerSchedule(input: Record<string, unknown>) {
    return this.withAdmission(() =>
      changeOwnerSchedule(this.conversation, input, this.loopTask),
    );
  }

  saveWakeup(input: unknown, requestId?: string) {
    return this.withAdmission(() =>
      applyWakeup(this.conversation, input, this.wakeupTask, requestId),
    );
  }

  /** A Claude bot's Claude Code (harness claude, TASK-255), for wakeups. */
  botClaude() {
    if (this.config.role !== "bot" || !this.claudeCode)
      throw new ApiError(
        409,
        "NOT_A_CLAUDE_BOT",
        `${this.config.id} is not a Claude Code bot (harness claude)`,
      );
    return this.claudeCode;
  }

  /**
   * Delivers a due wakeup (TASK-225) once: typed into the bot's Claude Code,
   * or a Pi follow-up turn. Throws when it cannot, which the wakeup task
   * records as failed; logged here so it is never only in the status.
   */
  async admitWakeupInput(
    wakeup: WakeupRecord,
    conversationId: ConversationId,
    call: Context,
  ) {
    const requestId = wakeup.pendingRequestId;
    try {
      if (wakeup.target === "claude") {
        const claude = this.botClaude();
        await this.deliverScheduled(
          "wakeup",
          wakeup.id,
          call,
          async () => {
            if (await this.isWakeupDue(wakeup, conversationId, call))
              await claude.input(
                wakeup.prompt,
                requestId,
                "followUp",
                await claude.wakeupConversation(),
              );
          },
          (error) =>
            isUnsentTextError(error) ? CLAUDE_INPUT_BOX_IN_USE : undefined,
        );
        return;
      }
      await this.connectors?.refresh();
      await this.admitScheduled(call, async () => {
        if (!(await this.isWakeupDue(wakeup, conversationId, call))) return;
        // The wakeup moves to the new conversation, whose task delivers it.
        if (await this.freshConversationIfCacheExpired(conversationId)) return;
        const owner = await this.harness.conversation(conversationId, call);
        if (!owner)
          throw new Error(`conversation ${conversationId} no longer exists`);
        await this.submitTurn(
          owner,
          {
            type: "input",
            content: wakeup.prompt,
            requestId,
            whenBusy: "followUp",
          },
          call,
        );
      });
    } catch (error) {
      console.error(
        `workspace ${this.config.id}: wakeup ${wakeup.id} for ${wakeup.target} could not be delivered: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }

  /** Not replaced or stopped since it came due. */
  private async isWakeupDue(
    wakeup: WakeupRecord,
    conversationId: ConversationId,
    call: Context,
  ) {
    const now = (
      await this.harness.snapshot(scheduleDocument, conversationId, call)
    )?.wakeup;
    return (
      now?.id === wakeup.id && now.pendingRequestId === wakeup.pendingRequestId
    );
  }

  /**
   * Delivers a loop's run (ADM-202). It waits while the agent can't take it:
   * a run is put off, never dropped.
   */
  async admitLoopInput(
    loopId: string,
    requestId: string,
    generation: number,
    conversationId: ConversationId,
    call: Context,
  ) {
    await this.connectors?.refresh();
    await this.deliverScheduled(
      "loop",
      loopId,
      call,
      async () => {
        const schedule = await this.harness.snapshot(
          scheduleDocument,
          conversationId,
          call,
        );
        const loop = schedule?.loops.find((entry) => entry.id === loopId);
        // Stopped, changed or moved to another chat meanwhile.
        if (
          loop?.status !== "active" ||
          (loop.generation ?? 1) !== generation ||
          loop.pendingRequestId !== requestId
        )
          return;
        if (this.claudeCode) return this.typeLoop(loop);
        // A loop that moves to a new chat has a task there, which delivers
        // this run: its pendingRequestId moved along.
        if (loop.newChat) {
          if (!loop.once?.cleared) {
            await this.assertIdleForNavigation({ exceptSchedule: true });
            if (await this.lastModelCall()) {
              const cleared = clearedBy(loop);
              const { chat } = await this.startClearedChat(
                cleared.by,
                cleared.reason,
              );
              return this.chatCleared({ ...cleared, chat });
            }
          }
          // The bot wanted an empty chat, and this is it.
          if (!loop.prompt) return;
        } else if (await this.freshConversationIfCacheExpired(conversationId))
          return;
        const owner = await this.harness.conversation(conversationId, call);
        if (!owner)
          throw new Error(`conversation ${conversationId} no longer exists`);
        await this.submitTurn(
          owner,
          {
            type: "input",
            content: loop.prompt,
            requestId,
            whenBusy: "followUp",
          },
          call,
          async (tx) =>
            loopRunOver(
              await tx.doc(scheduleDocument, owner.id),
              loopId,
              requestId,
              Date.now(),
            ),
        );
      },
      (error) =>
        isUnsentTextError(error)
          ? CLAUDE_INPUT_BOX_IN_USE
          : // 503: the lease is lost. The next runner delivers it.
            error instanceof ApiError && [409, 503].includes(error.status)
            ? (LOOP_WAITS_FOR[error.code] ?? error.message)
            : undefined,
      loopId === CLEAR_CHAT_LOOP,
    );
  }

  /** Types a loop's run into the bot's Claude, in a new chat if it wants one. */
  private async typeLoop(loop: LoopRecord) {
    const claude = this.botClaude();
    const cleared = clearedBy(loop);
    if (!loop.prompt) {
      const done = await claude.clearChat("bot");
      if (done) await this.chatCleared({ ...cleared, chat: done.chat });
      return;
    }
    const empty = async () =>
      (await claude.status()).status === "idle" && (await claude.isEmptyChat());
    const { clearedSession } = await claude.input(
      loop.prompt,
      loop.pendingRequestId,
      "followUp",
      !loop.newChat
        ? await claude.wakeupConversation()
        : (await empty())
          ? "continue"
          : "clear",
    );
    if (loop.newChat && clearedSession)
      await this.chatCleared({ ...cleared, chat: clearedSession });
  }

  async resume() {
    return this.withAdmission(async () => {
      const page = await this.conversation.entries(
        { order: "descending" },
        1000,
        undefined,
        context,
      );
      const entries = page.items;
      const latestTurnIndex = entries.findIndex((entry) => {
        const role = entry.model?.[0]?.role;
        return role === "assistant" || role === "user";
      });
      const latestTurn = entries[latestTurnIndex];
      const message = latestTurn?.model?.[0];
      if (message?.role === "user" && typeof message.content === "string") {
        const match = RESUMED_REQUEST.exec(message.content);
        if (match) {
          const sourceEntryId = match[1]!;
          const submission = await this.conversation.submit(
            {
              type: "input",
              content: message.content,
              requestId: `resume:${sourceEntryId}`,
            },
            context,
          );
          return { submissionId: Number(submission.id), status: "admitted" };
        }
      }
      const inspection = await this.harness.inspect(context);
      if (inspection.tasks.some((task) => agentIsBusy(task)))
        throw new ApiError(
          409,
          "WORKSPACE_BUSY",
          "The workspace already has active work",
        );
      if (message?.role !== "assistant" || message.stopReason !== "error")
        throw new ApiError(
          409,
          "NO_RESUMABLE_FAILURE",
          "The latest turn has no provider failure to resume",
        );
      const userIndex = entries.findIndex(
        (entry, index) =>
          index > latestTurnIndex && entry.model?.[0]?.role === "user",
      );
      if (userIndex < 0)
        throw new ApiError(
          409,
          "NO_RESUMABLE_INPUT",
          "The failed provider request has no retained user input",
        );
      const toolEffect = entries
        .slice(latestTurnIndex + 1, userIndex)
        .some((entry) => {
          const earlier = entry.model?.[0];
          return (
            earlier?.role === "toolResult" ||
            (earlier?.role === "assistant" &&
              earlier.content.some((part) => part.type === "toolCall"))
          );
        });
      if (toolEffect)
        throw new ApiError(
          409,
          "RESUME_AFTER_TOOL_EFFECT",
          "A tool ran before the provider failed. Submit an explicit follow-up to avoid repeating completed actions.",
        );
      const errorEntryId = String(latestTurn.id);
      const content = `Continue the unanswered request from assistant error entry ${errorEntryId}.`;
      const submission = await this.conversation.submit(
        { type: "input", content, requestId: `resume:${errorEntryId}` },
        context,
      );
      return { submissionId: Number(submission.id), status: "admitted" };
    });
  }

  async branches() {
    return workspaceBranchList(this.harness, {
      id: this.config.id,
      cwd: this.config.cwd ?? this.config.localRoot ?? "/workspace",
      role: this.config.role,
    });
  }

  async newSession() {
    return this.withAdmission(async () => {
      await this.assertIdleForNavigation();
      return this.startConversation();
    });
  }

  /**
   * Starts a new active conversation with the current model, thinking level
   * and bot profile; `initialize` runs in the same commit. Runs while
   * admitted.
   */
  private async startConversation(initialize?: ConversationInit) {
    const active = this.conversation;
    const agent = await active.agent(context);
    const botProfile =
      this.config.role === "bot"
        ? await this.harness.snapshot(BotProfileDocument, active.id, context)
        : undefined;
    const result = await createWorkspaceConversation(
      this.harness,
      Number(active.id),
      {
        ...(agent.model
          ? {
              model: {
                provider: agent.model.provider,
                modelId: agent.model.modelId,
              },
            }
          : {}),
        thinkingLevel: agent.thinkingLevel,
      },
      async (tx, conversationId) => {
        if (botProfile) {
          const profile = await tx.doc(BotProfileDocument, conversationId);
          profile.state = botProfile.state;
          profile.identity = botProfile.identity;
          profile.purpose = botProfile.purpose;
        }
        await this.moveSchedule(tx, active.id, conversationId);
        await initialize?.(tx, conversationId);
      },
    );
    this.conversation = await activeWorkspaceConversation(this.harness);
    await this.cacheWarming.attachConversation(this.conversation);
    const selected = (await this.conversation.agent(context)).model;
    this.config = {
      ...this.config,
      model: selected
        ? { provider: selected.provider, id: selected.modelId }
        : undefined,
    };
    this.events.emit("branch");
    return { ...result, model: this.config.model };
  }

  async importMessages(
    branches: readonly {
      leafId: string;
      entries: readonly {
        id: string;
        parentId: string | null;
        message: Message;
      }[];
    }[],
    selectedLeafId: string,
    sourceSession?: { id?: string; cwd?: string },
  ) {
    if (this.config.role !== "coding")
      throw new ApiError(
        403,
        "BOT_IMPORT_FORBIDDEN",
        "Bots cannot import coding-agent transcripts",
      );
    return this.withAdmission(async () => {
      await this.assertIdleForNavigation();
      const active = this.conversation;
      const agent = await active.agent(context);
      const result = await createWorkspaceImportedTree(
        this.harness,
        Number(active.id),
        {
          ...(agent.model
            ? {
                model: {
                  provider: agent.model.provider,
                  modelId: agent.model.modelId,
                },
              }
            : {}),
          thinkingLevel: agent.thinkingLevel,
        },
        selectedLeafId,
        branches,
        sourceSession,
      );
      this.conversation = await activeWorkspaceConversation(this.harness);
      await this.cacheWarming.attachConversation(this.conversation);
      const selected = (await this.conversation.agent(context)).model;
      this.config = {
        ...this.config,
        model: selected
          ? { provider: selected.provider, id: selected.modelId }
          : undefined,
      };
      this.events.emit("branch");
      return {
        ...result,
        model: this.config.model,
        importedMessages:
          branches.find((branch) => branch.leafId === selectedLeafId)?.entries
            .length ?? 0,
      };
    });
  }

  /** A bot's schedule is the bot's: it follows the active chat (ADM-202). */
  private async moveSchedule(tx: Tx, from: ConversationId, to: ConversationId) {
    if (this.config.role === "bot" && Number(from) !== Number(to))
      await carrySchedule(tx, from, to, this.loopTask, this.wakeupTask);
  }

  async selectBranch(conversationId: number) {
    return this.withAdmission(async () => {
      await this.assertIdleForNavigation();
      const from = this.conversation;
      const navigation = await workspaceBranches(this.harness);
      if (
        !navigation.branches.some(
          (branch) => branch.conversationId === conversationId,
        )
      )
        throw new ApiError(
          404,
          "BRANCH_NOT_FOUND",
          "Unknown workspace conversation",
        );
      await selectWorkspaceBranch(this.harness, conversationId);
      const conversation = await activeWorkspaceConversation(this.harness);
      await from.commit(
        (tx) => this.moveSchedule(tx, from.id, conversation.id),
        context,
      );
      this.conversation = conversation;
      await this.cacheWarming.attachConversation(conversation);
      const selected = (await conversation.agent(context)).model;
      this.config = {
        ...this.config,
        model: selected
          ? { provider: selected.provider, id: selected.modelId }
          : undefined,
      };
      this.events.emit("branch");
      return {
        activeConversationId: Number(conversation.id),
        model: this.config.model,
      };
    });
  }

  async forkBranch(entryId: number) {
    return this.withAdmission(async () => {
      await this.assertIdleForNavigation();
      const entry = await this.conversation.entries(
        { order: "ascending", minEntryId: entryId as never },
        1,
        undefined,
        context,
      );
      if (Number(entry.items[0]?.id) !== entryId)
        throw new ApiError(
          404,
          "ENTRY_NOT_FOUND",
          "Entry is not part of the selected workspace conversation",
        );
      const fork = await forkWorkspaceBranch(
        this.harness,
        Number(this.conversation.id),
        entryId,
      );
      const from = this.conversation;
      this.conversation = await activeWorkspaceConversation(this.harness);
      await from.commit(
        (tx) => this.moveSchedule(tx, from.id, this.conversation.id),
        context,
      );
      await this.cacheWarming.attachConversation(this.conversation);
      const selected = (await this.conversation.agent(context)).model;
      this.config = {
        ...this.config,
        model: selected
          ? { provider: selected.provider, id: selected.modelId }
          : undefined,
      };
      this.events.emit("branch");
      return fork;
    });
  }

  async tree(after = 0, limit = 200, diagnostics = false) {
    const page = await this.conversation.entries(
      { order: "ascending", minEntryId: (after + 1) as never },
      limit,
      undefined,
      context,
    );
    return {
      activeConversationId: Number(this.conversation.id),
      events: page.items
        .map((entry) => entryEvent(this.config, entry))
        .filter(
          (event): event is RunnerEvent =>
            !!event &&
            (diagnostics ||
              this.config.role !== "bot" ||
              ["user", "message", "status"].includes(event.kind)),
        ),
      nextAfter: Number(page.items.at(-1)?.id ?? after),
      hasMore: page.next !== undefined,
    };
  }

  async compact(instructions?: string) {
    return this.withAdmission(async () => ({
      taskId: Number(await this.conversation.compact(instructions, context)),
    }));
  }

  async reset(handoff?: string) {
    return this.withAdmission(async () => {
      await this.conversation.reset(handoff, context);
      return {
        activeConversationId: Number(this.conversation.id),
        status: "accepted",
      };
    });
  }

  async settings() {
    const agent = await this.conversation.agent(context);
    const navigation = await workspaceBranches(this.harness);
    const name = navigation.branches.find(
      (branch) => branch.conversationId === Number(this.conversation.id),
    )?.name;
    return {
      thinkingLevel: agent.thinkingLevel,
      ...this.behaviorSettings.current,
      ...(name ? { sessionName: name } : {}),
    };
  }

  async reloadResources() {
    if (!this.resources)
      throw new ApiError(
        403,
        "CODING_RESOURCES_REQUIRED",
        "Extensions are available only in coding workspaces",
      );
    await this.cacheWarming.cancel();
    await this.clearExtensionRegistry();
    const snapshot = await this.resources.reload();
    this.refreshExtensionRegistry();
    return snapshot;
  }

  async clearExtensionRegistry() {
    for (const operation of this.extensionOperations.values())
      operation.cancel();
    await Promise.all(
      [...this.extensionOperations.values()].map(
        (operation) =>
          new Promise<void>((resolve) =>
            operation.done ? resolve() : operation.once("finish", resolve),
          ),
      ),
    );
    this.registry.install(createDurableExtensionBridge([], this.assertActive));
  }

  refreshExtensionRegistry() {
    if (!this.resources) return;
    this.registry.install(
      createDurableExtensionBridge(
        this.resources.extensions(),
        this.assertActive,
        (signal, generationBusy) =>
          this.extensionContext(signal, generationBusy),
      ),
    );
  }

  setExtensionGenerationBusy(busy: boolean) {
    this.extensionIdle = !busy;
  }

  setExtensionUsage(tokens: number) {
    this.extensionUsage = {
      tokens,
      contextWindow: this.extensionUsage?.contextWindow ?? 0,
    };
  }

  private extensionCommandState(): ExtensionCommandState {
    return {
      isIdle: () => this.extensionIdle,
      isProjectTrusted: () => this.resources?.trust().trusted ?? false,
      getContextUsage: () => {
        if (!this.extensionUsage) return undefined;
        const tokens = this.extensionUsage.tokens;
        const contextWindow = this.extensionUsage.contextWindow;
        return {
          tokens,
          contextWindow,
          percent: contextWindow ? (tokens / contextWindow) * 100 : null,
        };
      },
    };
  }

  private async startExtensionOperation(
    operation: ExtensionCommandOperation | undefined,
    label: string,
    requestId?: string,
    fingerprint = label,
  ) {
    if (!operation)
      throw new ApiError(404, "EXTENSION_OPERATION_NOT_FOUND", label);
    const requestedOperation = operation;
    if (!requestId?.trim() || requestId.length > 128)
      throw new ApiError(
        400,
        "INVALID_REQUEST_ID",
        "requestId must be a nonempty string up to 128 characters",
      );
    let operationId = requestedOperation.id;
    await this.withAdmission(async () => {
      await this.assertActive(requestedOperation.signal);
      const receipts = await this.harness.snapshot(
        ExtensionOperationsDocument,
        this.conversation.id,
        context,
      );
      const previous = receipts?.requests.find(
        (item) => item.requestId === requestId,
      );
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new ApiError(
            409,
            "EXTENSION_REQUEST_ID_REUSED",
            "requestId was already used for another extension operation",
          );
        const stored = receipts?.operations.find(
          (item) => item.id === previous.operationId,
        );
        if (stored) {
          const existing =
            this.extensionOperations.get(stored.id) ??
            this.restoreExtensionOperation(stored);
          this.extensionOperations.set(existing.id, existing);
        }
        operationId = previous.operationId;
        return;
      }
      const acceptedOperation = requestedOperation;
      await this.harness.commit(async (tx) => {
        const document = await tx.doc(
          ExtensionOperationsDocument,
          this.conversation.id,
        );
        const terminal = new Set([
          "completed",
          "failed",
          "cancelled",
          "interrupted",
        ]);
        while (document.operations.length >= 128) {
          const oldestTerminal = document.operations.findIndex((item) =>
            terminal.has(item.status),
          );
          if (oldestTerminal < 0)
            throw new ApiError(
              503,
              "EXTENSION_RECEIPTS_FULL",
              "Extension operation receipts are full; no accepted operation was discarded",
            );
          document.operations.splice(oldestTerminal, 1);
        }
        document.operations.push({
          id: acceptedOperation.id,
          requestId,
          fingerprint,
          command: acceptedOperation.command,
          status: "accepted",
          events: [],
        });
        document.requests.push({
          requestId,
          fingerprint,
          operationId: acceptedOperation.id,
          command: acceptedOperation.command,
          status: "accepted",
        });
      }, context);
      acceptedOperation.setPersistence(
        (event) => this.persistExtensionEvent(acceptedOperation.id, event),
        async (status) => {
          await this.finishExtensionReceipt(acceptedOperation.id, status);
          if (
            this.extensionOperations.get(acceptedOperation.id) ===
            acceptedOperation
          )
            this.extensionOperations.delete(acceptedOperation.id);
        },
      );
      this.extensionOperations.set(acceptedOperation.id, acceptedOperation);
      acceptedOperation.start();
    });
    return { operationId };
  }

  async extensionCommand(name: string, args: string, requestId?: string) {
    if (!this.resources || this.config.role !== "coding")
      throw new ApiError(
        403,
        "CODING_RESOURCES_REQUIRED",
        "Extensions are available only in coding workspaces",
      );
    return this.startExtensionOperation(
      createCommandOperation(
        this.resources.extensions(),
        name,
        args,
        this.config.cwd ?? this.config.localRoot!,
        (signal) => this.assertActive(signal),
        this.extensionCommandState(),
      ),
      `Unknown Pi extension command: ${name}`,
      requestId,
      JSON.stringify(["command", name, args]),
    );
  }

  async extensionShortcut(shortcut: string, requestId?: string) {
    if (!this.resources || this.config.role !== "coding")
      throw new ApiError(
        403,
        "CODING_RESOURCES_REQUIRED",
        "Extensions are available only in coding workspaces",
      );
    return this.startExtensionOperation(
      createShortcutOperation(
        this.resources.extensions(),
        shortcut,
        this.config.cwd ?? this.config.localRoot!,
        (signal) => this.assertActive(signal),
        this.extensionCommandState(),
      ),
      `Unknown Pi extension shortcut: ${shortcut}`,
      requestId,
      JSON.stringify(["shortcut", shortcut]),
    );
  }

  private restoreExtensionOperation(receipt: ExtensionOperationReceipt) {
    const operation = new ExtensionCommandOperation(
      receipt.command,
      undefined,
      this.config.cwd ?? this.config.localRoot ?? "/workspace",
      this.assertActive,
      { id: receipt.id, history: receipt.events, status: receipt.status },
    );
    return operation;
  }

  private async recoverExtensionOperations() {
    await this.harness.commit(async (tx) => {
      const document = await tx.doc(
        ExtensionOperationsDocument,
        this.conversation.id,
      );
      for (const receipt of document.operations) {
        if (receipt.status !== "accepted") continue;
        receipt.status = "interrupted";
        const request = document.requests.find(
          (item) => item.operationId === receipt.id,
        );
        if (request) request.status = "interrupted";
        receipt.events.push({
          type: "error",
          seq: (receipt.events.at(-1)?.seq ?? 0) + 1,
          code: "EXTENSION_COMMAND_INTERRUPTED",
          message:
            "The workspace restarted while this command was running; it was not repeated.",
        });
        receipt.events = receipt.events.slice(-256);
      }
    }, context);
  }

  private async persistExtensionEvent(
    id: string,
    event: ExtensionCommandEvent,
  ) {
    await this.harness.commit(async (tx) => {
      const document = await tx.doc(
        ExtensionOperationsDocument,
        this.conversation.id,
      );
      const receipt = document.operations.find((item) => item.id === id);
      if (!receipt) throw new Error(`Missing durable extension receipt ${id}`);
      receipt.events.push(event);
      receipt.events = receipt.events.slice(-256);
    }, context);
  }

  private async finishExtensionReceipt(
    id: string,
    status: ExtensionOperationReceipt["status"],
  ) {
    await this.harness.commit(async (tx) => {
      const document = await tx.doc(
        ExtensionOperationsDocument,
        this.conversation.id,
      );
      const receipt = document.operations.find((item) => item.id === id);
      if (!receipt) throw new Error(`Missing durable extension receipt ${id}`);
      receipt.status = status;
      const request = document.requests.find((item) => item.operationId === id);
      if (request) request.status = status;
    }, context);
  }

  async extensionOperation(id: string) {
    const active = this.extensionOperations.get(id);
    if (active) return active;
    const document = await this.harness.snapshot(
      ExtensionOperationsDocument,
      this.conversation.id,
      context,
    );
    const receipt = document?.operations.find((item) => item.id === id);
    if (!receipt) return undefined;
    const restored = this.restoreExtensionOperation(receipt);
    this.extensionOperations.set(id, restored);
    return restored;
  }

  async extensionRequestByOperation(id: string) {
    const document = await this.harness.snapshot(
      ExtensionOperationsDocument,
      this.conversation.id,
      context,
    );
    return document?.requests.find((item) => item.operationId === id);
  }

  async startBash(
    command: string,
    requestId: string,
    excludeFromContext = false,
  ) {
    if (this.config.role !== "coding")
      throw new ApiError(
        403,
        "BASH_FORBIDDEN",
        "Bash is available only to coding workspaces",
      );
    if (
      typeof command !== "string" ||
      !command.trim() ||
      command.length > 100_000
    )
      throw new ApiError(
        400,
        "INVALID_BASH",
        "Bash requires a nonempty command up to 100000 characters",
      );
    if (typeof requestId !== "string" || !requestId || requestId.length > 200)
      throw new ApiError(
        400,
        "INVALID_REQUEST_ID",
        "Bash requires a requestId up to 200 characters",
      );
    return this.withAdmission(async () => {
      const completed = await this.findBashEntry(
        (data) => data.requestId === requestId,
      );
      if (completed) return { operationId: completed.operationId };
      const inspection = await this.harness.inspect(context);
      const active = inspection.tasks.find(
        (item) =>
          item.record.kind === "adm.user-bash" &&
          (item.record.input as BashInput).requestId === requestId,
      );
      if (active)
        return { operationId: (active.record.input as BashInput).operationId };
      const operationId = randomUUID();
      const input: BashInput = {
        operationId,
        requestId,
        command,
        ...(excludeFromContext ? { excludeFromContext: true } : {}),
      };
      await this.conversation.commit(
        (tx) =>
          tx.createTask(UserBashTask, input, {
            ownership: { kind: "conversation" },
            background: true,
          }),
        context,
      );
      return { operationId };
    });
  }

  async abortBash(operationId: string) {
    const inspection = await this.harness.inspect(context);
    const task = inspection.tasks.find(
      (item) =>
        item.record.kind === "adm.user-bash" &&
        (item.record.input as BashInput).operationId === operationId,
    );
    if (!task) return { status: "completed" as const };
    await this.harness.abortTask(task.record.id, context);
    return { status: "aborted" as const };
  }

  /** Resolve once bash operation `operationId` has a result, or at once when it has no running task. */
  async waitForBash(operationId: string, signal: AbortSignal) {
    const inspection = await this.harness.inspect(context);
    const task = inspection.tasks.find(
      (item) =>
        item.record.kind === "adm.user-bash" &&
        (item.record.input as BashInput).operationId === operationId,
    );
    if (task)
      await this.harness.waitForTask(
        task.record.id,
        withAbortSignal(signal, context),
      );
    this.bashStreams.delete(operationId);
    return this.bashResult(operationId);
  }

  async bashResult(operationId: string): Promise<BashResult | undefined> {
    return (
      await this.findBashEntry((data) => data.operationId === operationId)
    )?.message;
  }

  private async findBashEntry(
    predicate: (data: BashHistoryData) => boolean,
  ): Promise<BashHistoryData | undefined> {
    let cursor: Cursor | undefined;
    do {
      const page = await this.conversation.entries(
        { order: "descending" },
        1000,
        cursor,
        context,
      );
      const entry = page.items.find(
        (item) =>
          item.kind === "admbash" && predicate(item.data as BashHistoryData),
      );
      if (entry) return entry.data as BashHistoryData;
      cursor = page.next;
    } while (cursor);
    return undefined;
  }

  async bashReplay(operationId: string, after = 0) {
    const result = await this.bashResult(operationId);
    if (result)
      return {
        result,
        chunks: [] as {
          operationId: string;
          sequence: number;
          text: string;
          stream: "stdout" | "stderr";
        }[],
      };
    return {
      chunks: (this.bashStreams.get(operationId)?.chunks ?? []).filter(
        (chunk) => chunk.sequence > after,
      ),
    };
  }

  async changeSettings(value: unknown) {
    const patch = parseWorkspaceSettingsPatch(value);
    return this.withAdmission(async () => {
      if (patch.scopedModels?.length) {
        const available = new Set(
          (await this.models.getAvailable()).map(
            (model) => `${model.provider}/${model.id}`,
          ),
        );
        if (patch.scopedModels.some((id) => !available.has(id)))
          throw new ApiError(
            400,
            "INVALID_MODEL_SCOPE",
            "Model scope must contain only authenticated models in this workspace catalogue",
          );
      }
      if (patch.thinkingLevel !== undefined) {
        await this.assertIdleForNavigation();
        await this.conversation.configure(
          { thinkingLevel: patch.thinkingLevel as never },
          context,
        );
      }
      await this.behaviorSettings.update(patch);
      if (patch.cacheWarmingMode !== undefined)
        await this.cacheWarming.modeChanged();
      if (patch.sessionName !== undefined)
        await nameWorkspaceConversation(this.harness, patch.sessionName);
      return this.settings();
    });
  }

  async inputQueue() {
    return workspaceInputQueue(this.harness, this.conversation);
  }

  async clearInputQueue() {
    return this.withAdmission(() =>
      clearWorkspaceInputQueue(this.conversation),
    );
  }

  private async assertIdleForNavigation({ exceptSchedule = false } = {}) {
    const inspection = await this.harness.inspect(context);
    if (
      inspection.tasks.some(
        (task) =>
          agentIsBusy(task) && !(exceptSchedule && isScheduleTask(task)),
      )
    )
      throw new ApiError(
        409,
        "WORKSPACE_BUSY",
        "Wait for active workspace work to finish before changing the conversation",
      );
  }

  /** Open drains (ADM-68): each holds waiting loops and wakeups back. */
  private drains = new Set<{ force: boolean }>();

  holdSchedules(force: boolean) {
    const drain = { force };
    this.drains.add(drain);
    return () => {
      if (this.drains.delete(drain)) this.events.emit("drain-end");
    };
  }

  private async activeGoals() {
    const schedule = await this.harness.snapshot(
      scheduleDocument,
      this.conversation.id,
      context,
    );
    return (schedule?.goals ?? []).filter((goal) => goal.status === "active");
  }

  /**
   * Admits a loop occurrence or wakeup, but not while a stop drains the
   * workspace: then it waits, still due, until the drain ends or the Pod
   * goes. Loops keep running for an active goal, or the goal a stop waits
   * for might never end.
   */
  private async admitScheduled<T>(call: Context, admit: () => Promise<T>) {
    for (;;) {
      const admitted = await this.withAdmission(async () => {
        const held =
          [...this.drains].some((drain) => drain.force) ||
          (this.drains.size > 0 && !(await this.activeGoals()).length);
        return held ? undefined : { value: await admit() };
      });
      if (admitted) return admitted.value;
      await this.nextEvent("drain-end", call, () => !this.drains.size);
    }
  }

  /** Resolves on `event`, or at once if it `happened`; rejects on a close. */
  private nextEvent(event: string, call: Context, happened = () => false) {
    return new Promise<void>((resolve, reject) => {
      const signal = call.abortSignal;
      const settle = (done: () => void) => () => {
        this.events.off(event, ended);
        this.events.off("close", closed);
        signal?.removeEventListener("abort", aborted);
        done();
      };
      const ended = settle(resolve);
      const closed = settle(() => reject(new Error("the workspace closed")));
      const aborted = settle(() => reject(signal?.reason));
      this.events.once(event, ended);
      this.events.once("close", closed);
      signal?.addEventListener("abort", aborted, { once: true });
      if (signal?.aborted) aborted();
      else if (happened()) ended();
    });
  }

  /** On every lease renewal: scheduled work that was put off is tried again. */
  lookAgain() {
    this.events.emit("look-again");
    this.workChanged();
  }

  private workChanges = 0;
  private workChanged = () => {
    this.workChanges++;
    this.events.emit("work-changed");
  };

  /** Due wakeups and loops that wait, by ID, and what for (ADM-201, ADM-202). */
  private readonly putOff = new Map<string, string>();

  /**
   * Delivers a due wakeup or loop. While `waitsFor` names what is in the way,
   * it stays due and is tried again on every lease renewal; `promptly`, as
   * soon as the bot's work changes too, since the bot itself waits for it.
   */
  private async deliverScheduled(
    what: string,
    id: string,
    call: Context,
    deliver: () => Promise<void>,
    waitsFor: (error: unknown) => string | undefined,
    promptly = false,
  ) {
    const unwatch = promptly
      ? await this.whenWorkChanges(this.workChanged)
      : undefined;
    try {
      for (;;) {
        const seen = this.workChanges;
        try {
          // Cheaper than an admission, which asks the lifecycle.
          if (promptly && !this.claudeCode)
            await this.assertIdleForNavigation({ exceptSchedule: true });
          return await this.admitScheduled(call, deliver);
        } catch (error) {
          const waitingFor = waitsFor(error);
          if (!waitingFor) throw error;
          if (this.putOff.get(id) !== waitingFor)
            console.error(
              `workspace ${this.config.id}: ${what} ${id} is put off: it waits for ${waitingFor}`,
            );
          this.putOff.set(id, waitingFor);
        }
        await (promptly
          ? this.nextEvent("work-changed", call, () => this.workChanges > seen)
          : this.nextEvent("look-again", call));
      }
    } finally {
      unwatch?.();
      this.putOff.delete(id);
    }
  }

  /** Calls `changed` whenever `unfinishedWork` may have a new answer. */
  async whenWorkChanges(changed: () => void) {
    this.events.on("commit", changed);
    const unwatch = await this.externalAgent?.whenSessionChanges(changed);
    return () => {
      this.events.off("commit", changed);
      unwatch?.();
    };
  }

  /**
   * What a stop still waits for (ADM-68): the turn, a user's shell command,
   * active goals, Claude Code's or agy's own question. A loop or wakeup waiting
   * for its time is none. With `force`, aborts it all first and leaves goals open.
   */
  async unfinishedWork(force: boolean): Promise<string[]> {
    if (this.externalAgent)
      return force
        ? await this.externalAgent.abort().then(() => [])
        : await this.externalAgent.unfinishedWork();
    // Admitted work is in the harness once its admission is over.
    return this.withAdmission(async () => {
      const { tasks } = await this.harness.inspect(context);
      const working = tasks.filter(
        (task) => agentIsBusy(task) && !isScheduleTask(task),
      );
      const shells = working.filter(
        (task) => task.record.kind === "adm.user-bash",
      );
      if (force && working.length) {
        for (const shell of shells)
          await this.harness.abortTask(shell.record.id, context);
        await this.conversation.abort(context, { background: false });
      }
      const goals = force ? [] : await this.activeGoals();
      return [
        ...(working.length > shells.length ? ["the current turn"] : []),
        ...shells.map(
          (shell) =>
            `the shell command ${shortReason((shell.record.input as BashInput).command)}`,
        ),
        ...goals.map((goal) => `the goal "${shortReason(goal.description)}"`),
      ];
    });
  }

  /** For adm timeline (ADM-248); undefined while it can't be told. */
  async activity(): Promise<AgentActivity | undefined> {
    if (this.closed) return undefined;
    if (this.externalAgent) {
      const status = await this.externalAgent.status();
      if (status.status === "unavailable" || status.status === "starting")
        return undefined;
      if (status.status === "waiting") return "waiting";
      // As everywhere else, a background shell is no turn.
      const backgroundShell =
        "backgroundShell" in status && status.backgroundShell;
      return status.status === "running" && !backgroundShell
        ? "working"
        : "idle";
    }
    const { tasks } = await this.harness.inspect(context);
    return tasks.some(agentIsBusy) ? "working" : "idle";
  }

  /**
   * What keeps the agent from counting as idle (ADM-198): what a stop waits
   * for, and the loops and wakeup it would only hold back. A bot is never
   * stopped for it but gets a new chat, and they move along (ADM-201).
   */
  async idleBlockers(): Promise<string[]> {
    if (this.externalAgent) return this.externalAgent.idleBlockers();
    const work = await this.unfinishedWork(false);
    if (this.config.role === "bot") return work;
    const { loops, wakeup } = await this.schedule();
    return [
      ...work,
      ...loops
        .filter((loop) => loop.status === "active")
        .map((loop) => `the loop "${shortReason(loop.prompt)}"`),
      ...(wakeup?.status === "pending"
        ? [`its wakeup "${shortReason(wakeup.reason)}"`]
        : []),
    ];
  }

  private async withAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.admissions.then(async () => {
      if (!this.accepting || this.passive || this.closed)
        throw new ApiError(
          410,
          "WORKSPACE_DELETED",
          "This workspace is no longer accepting work",
        );
      await this.assertActive();
      return operation();
    });
    this.admissions = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async history(
    after: number,
    limit: number,
    diagnostics: boolean,
    conversation = this.conversation,
  ) {
    const page = await conversation.entries(
      { order: "ascending", minEntryId: (after + 1) as never },
      limit,
      undefined,
      context,
    );
    return {
      activeConversationId: Number(conversation.id),
      events: page.items
        .map((entry) => entryEvent(this.config, entry))
        .filter(
          (event): event is RunnerEvent =>
            !!event &&
            (diagnostics ||
              this.config.role !== "bot" ||
              ["user", "message", "status"].includes(event.kind)),
        ),
      nextAfter: Number(page.items.at(-1)?.id ?? after),
      hasMore: page.next !== undefined,
    };
  }

  /** The newest `last` events, oldest first, for a bot catching up. */
  async newestHistory(last: number, diagnostics: boolean) {
    const conversation = this.conversation;
    const events: RunnerEvent[] = [];
    let cursor: Parameters<typeof conversation.entries>[2];
    let hasEarlier = false;
    for (;;) {
      const page = await conversation.entries(
        { order: "descending" },
        Math.min(1000, last * 2),
        cursor,
        context,
      );
      for (const entry of page.items) {
        const event = entryEvent(this.config, entry);
        if (
          !event ||
          !(
            diagnostics ||
            this.config.role !== "bot" ||
            ["user", "message", "status"].includes(event.kind)
          )
        )
          continue;
        if (events.length === last) {
          hasEarlier = true;
          break;
        }
        events.push(event);
      }
      if (hasEarlier || page.next === undefined) break;
      cursor = page.next;
    }
    events.reverse();
    return {
      activeConversationId: Number(conversation.id),
      events,
      nextAfter: events.at(-1)?.seq ?? 0,
      hasMore: false,
      hasEarlier,
    };
  }

  async close(destroy = false) {
    if (this.closed) return;
    this.accepting = false;
    for (const operation of this.extensionOperations.values())
      operation.cancel();
    const errors: unknown[] = [];
    const attempt = async (cleanup: () => Promise<unknown>) => {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    };
    await attempt(() => this.admissions);
    this.closed = true;
    await attempt(() => this.cacheWarming.cancel());
    try {
      this.commitObservation.detach();
    } catch (error) {
      errors.push(error);
    }
    if (destroy)
      await attempt(() =>
        this.conversation.abort(context, { background: true }),
      );
    for (const cleanup of [
      // For good: nothing may start agy on this conversation again here.
      () => this.agy?.shutdown(),
      () => this.kubeEnv?.cleanup(context),
      () => this.localEnv?.cleanup(context),
      () => this.harness.close(context),
      () => this.sandbox?.close(),
      () => this.connectors?.close(),
      () => this.browser?.close(),
    ])
      await attempt(async () => {
        await cleanup();
      });
    try {
      this.events.emit("close");
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) {
      const detail = errors
        .map((error) =>
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
        )
        .join("; ");
      throw new AggregateError(
        errors,
        `Workspace ${this.config.id} shutdown incomplete: ${detail}`,
      );
    }
  }
}
