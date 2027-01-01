import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  AgentMessage,
  ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import type {
  Api,
  ImageContent,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import type { InboxState, UsageState } from "@earendil-works/pi-durable";
import {
  createExtensionRuntime,
  SettingsManager,
  type PromptTemplate,
  type Skill,
  type ResourceDiagnostic,
  type SourceInfo,
  type ProjectTrustDecision,
  type ProjectTrustStoreEntry,
  type ProjectTrustUpdate,
  type Theme,
  type AgentSessionEvent,
  type SessionEntry,
  type SessionInfo,
  type SessionTreeNode,
  type ExtensionUIContext,
  type ResolvedCommand,
  type ExtensionShortcut,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import * as PiCodingAgent from "@earendil-works/pi-coding-agent";
import {
  exportDurableSessionHtml,
  exportDurableSessionJsonl,
} from "./native-export.ts";
import { importedPiSession } from "./pi-session-import.ts";
import {
  liveOf,
  piMessage,
  PiViewEvents,
  viewEntries,
} from "./pi-view-events.ts";
import {
  eventStreamDropText,
  WorkspaceConnection,
  type EventStreamDrop,
  type ModelCatalog,
  type ProviderMetadata,
  type ViewChange,
} from "./workspace-connection.ts";

// A failed automatic reconnect is retried after this long; Ctrl+R retries at once.
const eventStreamReconnectRetryMs = 2000;
// Shown in the attach footer: one active chat per workspace, and these switch
// it (TASK-108). `adm attach NAME --new` opens straight into a new one.
export const ADM_CHAT_COMMANDS_HINT = "/new new chat · /resume earlier chats";
// Pi joins footer statuses in key order on one truncated line: this key sorts
// after adm.connection and adm.models, so the hint never hides an outage.
const ADM_CHAT_COMMANDS_STATUS = "adm.tip.chats";

type SessionModel = Model<Api>;
type WorkspaceSettings = {
  thinkingLevel: ThinkingLevel;
  steeringMode: "all" | "one-at-a-time";
  followUpMode: "all" | "one-at-a-time";
  autoCompact: boolean;
  scopedModels: string[];
  cacheWarmingMode: "off" | "streaming" | "idle";
  sessionName?: string;
};
type WorkspaceQueue = { steering: string[]; followUp: string[] };
type RemoteExtensions = {
  extensions: {
    name: string;
    path: string;
    active: boolean;
    commands: { name: string; path: string; description?: string }[];
    shortcuts: { name: string; key: string; description?: string }[];
  }[];
  diagnostics: { type: string; message: string; path?: string }[];
};
type ExtensionOperationEvent = {
  seq: number;
  type:
    | "ui_request"
    | "notification"
    | "status"
    | "title"
    | "editor_text"
    | "working_message"
    | "working_visible"
    | "result"
    | "error";
  requestId?: string;
  method?: "select" | "confirm" | "input" | "editor" | "getEditorText";
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
  level?: "info" | "warning" | "error";
  key?: string;
  text?: string;
  visible?: boolean;
  command?: string;
  code?: string;
};
const workspaceThinkingLevels = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
function parseWorkspaceSettings(value: Partial<WorkspaceSettings>) {
  const settings: Partial<WorkspaceSettings> = {};
  if (value.thinkingLevel !== undefined) {
    if (!workspaceThinkingLevels.has(value.thinkingLevel))
      throw new Error("Runner returned an unsupported thinking level");
    settings.thinkingLevel = value.thinkingLevel;
  }
  if (value.steeringMode !== undefined) {
    if (!isQueueMode(value.steeringMode))
      throw new Error("Runner returned an unsupported steering mode");
    settings.steeringMode = value.steeringMode;
  }
  if (value.followUpMode !== undefined) {
    if (!isQueueMode(value.followUpMode))
      throw new Error("Runner returned an unsupported follow-up mode");
    settings.followUpMode = value.followUpMode;
  }
  if (value.autoCompact !== undefined) {
    if (typeof value.autoCompact !== "boolean")
      throw new Error("Runner returned an invalid auto-compaction setting");
    settings.autoCompact = value.autoCompact;
  }
  if (value.scopedModels !== undefined) {
    if (
      !Array.isArray(value.scopedModels) ||
      value.scopedModels.some((model) => typeof model !== "string")
    )
      throw new Error("Runner returned invalid scoped model settings");
    settings.scopedModels = [...value.scopedModels];
  }
  if (value.cacheWarmingMode !== undefined) {
    if (!["off", "streaming", "idle"].includes(value.cacheWarmingMode))
      throw new Error("Runner returned an unsupported cache warming mode");
    settings.cacheWarmingMode = value.cacheWarmingMode;
  }
  if (value.sessionName !== undefined) {
    if (typeof value.sessionName !== "string")
      throw new Error("Runner returned an invalid session name");
    settings.sessionName = value.sessionName;
  }
  return settings;
}
function parseWorkspaceQueue(value: Partial<WorkspaceQueue>): WorkspaceQueue {
  const steering = value.steering;
  const followUp = value.followUp;
  if (
    !Array.isArray(steering) ||
    steering.some((message) => typeof message !== "string") ||
    !Array.isArray(followUp) ||
    followUp.some((message) => typeof message !== "string")
  )
    throw new Error("Runner returned an invalid queued-message projection");
  return { steering: [...steering], followUp: [...followUp] };
}
const shortcutBases = new Set([
  ..."abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./!@#$%^&*()_+|~{}:?<>".split(
    "",
  ),
  "escape",
  "esc",
  "enter",
  "return",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageUp",
  "pageDown",
  "up",
  "down",
  "left",
  "right",
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);
function isKeyId(value: string): value is KeyId {
  const parts = value.split("+");
  const base = parts.pop();
  const modifiers = parts;
  return Boolean(
    base &&
    shortcutBases.has(base) &&
    modifiers.length <= 3 &&
    new Set(modifiers).size === modifiers.length &&
    modifiers.every((modifier) =>
      ["ctrl", "shift", "alt", "super"].includes(modifier),
    ),
  );
}
function isQueueMode(value: string): value is "all" | "one-at-a-time" {
  return value === "all" || value === "one-at-a-time";
}
type DurablePiEventListener = (
  event: AgentSessionEvent,
) => void | Promise<void>;
type WorkspaceResourceSnapshot = {
  cwd: string;
  trust: { trusted: boolean; trustRequired: boolean; source: string | null };
  themes: {
    name: string;
    path: string;
    sourceInfo: SourceInfo;
    json: unknown;
  }[];
  prompts: PromptTemplate[];
  skills: Skill[];
  agentsFiles: { path: string; content: string }[];
  extensions: {
    name: string;
    path: string;
    active: false;
    sourceInfo?: SourceInfo;
  }[];
  diagnostics: ResourceDiagnostic[];
  systemPrompt?: string;
  systemPromptSource?: { path: string };
  appendSystemPrompt: string[];
  appendSystemPromptSources?: { path: string }[];
};
type ThemeFactory = (
  json: unknown,
  mode?: string,
  sourcePath?: string,
  sourceInfo?: SourceInfo,
) => Theme;
type RemoteDurableSession = ReturnType<
  DurableInteractiveRuntime["sessionProjection"]
>;

const createThemeFromJson = (
  PiCodingAgent as typeof PiCodingAgent & { createThemeFromJson?: ThemeFactory }
).createThemeFromJson;

// Pi's session records: the attached transcript's entries Pi shows, as one
// linear branch.
const sessionEntries = (connection: WorkspaceConnection): SessionEntry[] => {
  const entries: SessionEntry[] = [];
  let parentId: string | null = null;
  for (const record of viewEntries(connection.view)) {
    const message = piMessage(record, connection.role);
    if (!message) continue;
    const entry: SessionEntry = {
      type: "message",
      id: String(record.id),
      parentId,
      timestamp: new Date(
        typeof message.timestamp === "number" ? message.timestamp : 0,
      ).toISOString(),
      message,
    };
    entries.push(entry);
    parentId = entry.id;
  }
  return entries;
};

class DurableSessionManagerProjection {
  constructor(private readonly runtime: DurableInteractiveRuntime) {}
  getCwd() {
    return this.runtime.connection.cwd;
  }
  getSessionName() {
    return this.runtime.sessionName();
  }
  getSessionFile(): undefined {
    return undefined;
  }
  isPersisted() {
    return false;
  }
  getSessionDir() {
    return this.getCwd();
  }
  getCustomSessionDir() {
    return undefined;
  }
  usesDefaultSessionDir() {
    return false;
  }
  getSessionId() {
    const connection = this.runtime.connection;
    return `${connection.workspaceId}:${connection.conversationId ?? "pending"}`;
  }
  getSessionNameValue() {
    return this.getSessionName();
  }
  getEntries() {
    return sessionEntries(this.runtime.connection);
  }
  getEntry(id: string) {
    return this.getEntries().find((entry) => entry.id === id);
  }
  getEntryCount() {
    return this.getEntries().length;
  }
  getLeafId() {
    return this.getEntries().at(-1)?.id ?? null;
  }
  getLeafEntry() {
    return this.getEntries().at(-1);
  }
  getBranch() {
    return this.getEntries();
  }
  buildContextEntries() {
    return this.getEntries();
  }
  getTree(): SessionTreeNode[] {
    const roots: SessionTreeNode[] = [];
    const nodes = new Map<string, SessionTreeNode>();
    for (const entry of this.getEntries()) {
      const node: SessionTreeNode = { entry, children: [] };
      nodes.set(entry.id, node);
      if (entry.parentId === null) roots.push(node);
      else nodes.get(entry.parentId)?.children.push(node);
    }
    return roots;
  }
  appendLabelChange(): never {
    throw new Error(
      "Durable workspace labels are not available through this Pi session view",
    );
  }
}

// Pi's model runtime over the workspace's model catalog, which the
// connection holds.
class DurableModelRuntimeProjection {
  constructor(private readonly runtime: DurableInteractiveRuntime) {}
  private get catalog() {
    return this.runtime.connection.catalog;
  }
  getAvailableSnapshot(): SessionModel[] {
    return this.catalog?.models ?? [];
  }
  getAvailable() {
    return Promise.resolve(this.getAvailableSnapshot());
  }
  getModel(provider: string, id: string) {
    return this.getAvailableSnapshot().find(
      (model) => model.provider === provider && model.id === id,
    );
  }
  getError() {
    return this.catalog?.error || undefined;
  }
  getProviders(): ProviderMetadata[] {
    return this.catalog?.providers ?? [];
  }
  getProvider(providerId: string) {
    return this.getProviders().find((provider) => provider.id === providerId);
  }
  async logout(providerId: string, options?: { signal?: AbortSignal }) {
    if (options?.signal?.aborted) throw new Error("Logout cancelled");
    await this.runtime.connection.runAdminCommand("logout", [providerId]);
    if (!options?.signal?.aborted) await this.refresh(options);
  }
  getProviderAuthStatus(providerId: string) {
    return this.getProvider(providerId)?.authenticated
      ? "available"
      : "missing";
  }
  isUsingOAuth(providerId: string) {
    return this.getProvider(providerId)?.authType === "oauth";
  }
  isUsingSubscription(providerId: string) {
    return this.getProvider(providerId)?.subscription === true;
  }
  async checkAuth(providerId: string) {
    const provider = this.getProvider(providerId);
    return provider?.authenticated
      ? { type: provider.authType ?? ("api_key" as const) }
      : undefined;
  }
  async refresh(options: { signal?: AbortSignal } = {}) {
    if (this.runtime.connection.harness === "agy") {
      return { aborted: false, errors: new Map<string, Error>() };
    }
    const catalog = await this.runtime.connection.loadModelCatalog(
      options.signal,
      true,
    );
    return {
      aborted: catalog.refresh?.aborted === true,
      errors: new Map<string, Error>(
        (catalog.refresh?.errors ?? []).map((entry) => [
          entry.provider,
          new Error(entry.message),
        ]),
      ),
    };
  }
}

class DurableAgentProjection {
  readonly signal = new AbortController().signal;
  get state() {
    return this.runtime.agentState();
  }
  constructor(private readonly runtime: DurableInteractiveRuntime) {}
}

/** A view of the Pod's current Durable conversation. It never creates a Pi AgentSession. */
export class DurableInteractiveRuntime {
  private toolDefinitions: ToolDefinition[] = [];
  readonly services = {
    agentDir: resolve(
      process.env.XDG_CONFIG_HOME ?? `${process.env.HOME ?? "."}/.config`,
      "adm",
      "terminal",
    ),
  };
  readonly session: ReturnType<DurableInteractiveRuntime["sessionProjection"]>;
  readonly remotePorts = {
    isRemote: true as const,
    reconnect: async () => this.refreshSessionView(),
    supportsBash: false,
    projectTrust: {
      get: (_cwd: string): ProjectTrustDecision =>
        this.resources?.trust.trusted ?? null,
      getEntry: (_cwd: string): ProjectTrustStoreEntry | null => {
        const current = this.resources?.trust;
        return current?.source
          ? { path: current.source, decision: current.trusted }
          : null;
      },
      set: async (cwd: string, decision: ProjectTrustDecision) => {
        if (this.connection.role === "bot")
          throw new Error(
            "Project trust controls are unavailable to bot workspaces",
          );
        await this.setTrustUpdates([{ path: cwd, decision }]);
      },
      setMany: async (updates: ProjectTrustUpdate[]) => {
        if (this.connection.role === "bot")
          throw new Error(
            "Project trust controls are unavailable to bot workspaces",
          );
        await this.setTrustUpdates(updates);
      },
      hasTrustRequiringResources: (_cwd: string) =>
        this.resources?.trust.trustRequired ?? false,
    },
    authMetadata: {
      isAnthropicSubscription: async () => {
        const provider = this.connection.catalog?.providers?.find(
          (item) => item.id === "anthropic",
        );
        return provider?.subscription === true;
      },
    },
    admModelGate: { openSelector: false },
    unsupportedAction: (action: string): string | undefined =>
      this.connection.harness === "agy"
        ? this.agyUnsupportedMessage(action)
        : undefined,
    authActions: {
      login: async () => {
        if (this.connection.role !== "coding")
          throw new Error(
            "Provider authentication is unavailable to bot workspaces",
          );
        await this.connection.runAdminCommand("login", []);
        await this.modelRuntime.refresh();
      },
    },
  };
  private resources?: WorkspaceResourceSnapshot;
  private settings: WorkspaceSettings = {
    thinkingLevel: "off",
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    autoCompact: true,
    scopedModels: [],
    cacheWarmingMode: "off",
  };
  private extensions: RemoteExtensions = { extensions: [], diagnostics: [] };
  private extensionUi?: ExtensionUIContext;
  private remoteCommands: ResolvedCommand[] = [];
  private remoteShortcuts = new Map<string, ExtensionShortcut>();
  private listeners = new Set<DurablePiEventListener>();
  private unlisten: () => void;
  private unlistenEventStreamDrops: () => void;
  private disposed = false;
  private eventStreamReconnectRetry?: {
    timer: ReturnType<typeof setTimeout>;
    wake: () => void;
  };
  private settingsManager: SettingsManager;
  private modelRuntime: DurableModelRuntimeProjection;
  private sessionManager: DurableSessionManagerProjection;
  private agent: DurableAgentProjection;
  private beforeSessionInvalidate?: () => void;
  private rebindSession?: (session: RemoteDurableSession) => Promise<void>;
  // What Pi shows of the attached conversation, so each view change becomes
  // only the Pi events for what changed.
  private piView = new PiViewEvents(() => this.connection.role);
  // A view that skipped entries (gaps) is shown by rendering the session again.
  private rerenderPending = false;
  // Pi shows this conversation: view changes become Pi events.
  private piRendered = false;
  // A conversation switch this terminal started, which reattaches itself.
  private sessionChange?: Promise<void>;
  private runFailureShown?: number;
  private compacting = false;
  private activeBashOperationId?: string;
  private extensionRunner = {
    getRegisteredCommands: () => this.remoteCommands,
    getCommand: (name: string) =>
      this.remoteCommands.find((command) => command.name === name),
    getShortcuts: () => this.remoteShortcuts,
    getCommandDiagnostics: () => this.extensions.diagnostics,
    getShortcutDiagnostics: () => this.extensions.diagnostics,
    getMarkdownTransformers: () => [],
    resolveToolRenderers: (_name: string, fallback: () => unknown) =>
      fallback(),
    getEntryRenderer: () => undefined,
    getMessageRenderer: () => undefined,
  };
  private resourceLoader = {
    getThemes: () => {
      const snapshot = this.requireResources();
      return {
        themes: snapshot.themes.map((theme) => {
          if (!createThemeFromJson)
            throw new Error(
              "Pinned Pi theme remote JSON support is missing; rebuild the release runtime",
            );
          return createThemeFromJson(
            theme.json,
            undefined,
            theme.path,
            theme.sourceInfo,
          );
        }),
        diagnostics: snapshot.diagnostics.filter(
          (item) => !item.path || item.path.toLowerCase().endsWith(".json"),
        ),
      };
    },
    getSkills: () => {
      const snapshot = this.requireResources();
      return {
        skills: snapshot.skills,
        diagnostics: snapshot.diagnostics.filter((item) =>
          item.path?.toLowerCase().includes("skill"),
        ),
      };
    },
    getPrompts: () => {
      const snapshot = this.requireResources();
      return {
        prompts: snapshot.prompts,
        diagnostics: snapshot.diagnostics.filter((item) =>
          item.path?.toLowerCase().includes("prompt"),
        ),
      };
    },
    getExtensions: () => {
      const snapshot = this.requireResources();
      const discovered = snapshot.extensions.length > 0;
      const warnings = [
        ...snapshot.diagnostics
          .filter((item) => item.type === "warning")
          .map((item) => ({
            path: item.path ?? snapshot.cwd,
            warning: item.message,
          })),
        ...(discovered
          ? [
              {
                path: snapshot.cwd,
                warning:
                  "Extensions are discovered in the workspace but are not activated for Durable conversations.",
              },
            ]
          : []),
      ];
      return {
        extensions: [],
        errors: snapshot.diagnostics
          .filter((item) => item.type === "error")
          .map((item) => ({
            path: item.path ?? snapshot.cwd,
            error: item.message,
          })),
        warnings,
        runtime: createExtensionRuntime(),
      };
    },
    getAgentsFiles: () => ({
      agentsFiles: this.requireResources().agentsFiles,
    }),
    getSystemPrompt: () => this.requireResources().systemPrompt,
    getSystemPromptSource: () => this.requireResources().systemPromptSource,
    getAppendSystemPrompt: () => this.requireResources().appendSystemPrompt,
    getAppendSystemPromptSources: () =>
      this.requireResources().appendSystemPromptSources ?? [],
    extendResources: () => {
      throw new Error(
        "Pi extensions are discovered but not activated for Durable conversations",
      );
    },
  };

  constructor(readonly connection: WorkspaceConnection) {
    Object.defineProperty(this.remotePorts, "supportsBash", {
      enumerable: true,
      get: () =>
        this.connection.role === "coding" && this.connection.harness !== "agy",
    });
    this.settingsManager = SettingsManager.create(
      process.cwd(),
      this.services.agentDir,
    );
    this.modelRuntime = new DurableModelRuntimeProjection(this);
    this.sessionManager = new DurableSessionManagerProjection(this);
    this.agent = new DurableAgentProjection(this);
    this.session = this.sessionProjection();
    this.unlisten = connection.subscribeView((change) =>
      this.onViewChange(change),
    );
    this.unlistenEventStreamDrops = connection.subscribeEventStreamDrops(
      (drop) => void this.recoverDroppedEventStream(drop),
    );
  }

  private get isAgy() {
    return this.connection.harness === "agy";
  }

  private agyUnsupportedMessage(action: string): string {
    switch (action) {
      case "new":
        return "agy does not support /new; create another workspace for a fresh conversation.";
      case "resume":
        return "agy has one conversation per workspace and does not support /resume.";
      case "model":
        return "agy's model is fixed at create (adm create --harness agy --model ID).";
      case "thinking":
        return "agy does not support changing the thinking level.";
      case "compact":
        return "agy does not support /compact.";
      case "images":
        return "agy takes text input only and does not support images.";
      case "bash":
        return `agy does not support !command; use adm shell ${this.connection.workspaceName || this.connection.workspaceId}.`;
      case "tree":
      case "fork":
        return "agy does not support branching or forking conversations.";
      case "import":
        return "agy does not support importing Pi transcripts.";
      case "reload":
        return "agy does not use Pi workspace resources or /reload.";
      case "trust":
        return "agy does not use Pi project trust settings.";
      case "settings":
        return "agy does not use Pi workspace settings.";
      case "login":
      case "logout":
        return "Use adm login agy or adm logout agy from your shell.";
      default:
        return "agy does not support this Pi command.";
    }
  }

  // The frame is already up: say we are loading models, then show the
  // picker or the provider error. A hung catalog must not leave this blank.
  private async presentModelCatalog() {
    const ui = this.extensionUi;
    if (this.isAgy) {
      const modelId = this.connection.agyModelId || "agy";
      const agyModel = {
        id: modelId,
        name: modelId,
        api: "agy-acp",
        provider: "agy",
        baseUrl: "",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 0,
        maxTokens: 0,
      } as unknown as SessionModel;
      this.connection.catalog = {
        models: [agyModel],
        providers: [{ id: "agy", authenticated: true, authType: "oauth" }],
        selected: { provider: "agy", id: modelId },
      };
      return;
    }
    if (this.connection.catalog) return;
    ui?.setWidget("adm.models", ["Loading models…"]);
    ui?.setStatus("adm.models", "Loading models…");
    ui?.notify("Loading models…", "info");
    try {
      const catalog = await this.connection.loadModelCatalog();
      const error =
        typeof catalog.error === "string" && catalog.error
          ? catalog.error
          : undefined;
      if (error) {
        ui?.setWidget("adm.models", [error]);
        ui?.setStatus("adm.models", error);
        ui?.notify(error, "error");
        return;
      }
      ui?.setWidget("adm.models", undefined);
      ui?.setStatus("adm.models", undefined);
      if (!catalog.selected) this.remotePorts.admModelGate.openSelector = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ui?.setWidget("adm.models", [message]);
      ui?.setStatus("adm.models", message);
      ui?.notify(message, "error");
    }
  }
  async initialize() {
    const role = this.connection.role;
    if (!this.connection.connected)
      throw new Error(
        `Connect to the workspace before starting Pi InteractiveMode: ${this.connection.status}`,
      );
    if (this.isAgy) {
      this.resources = {
        cwd: this.connection.cwd,
        trust: { trusted: false, trustRequired: false, source: null },
        themes: [],
        prompts: [],
        skills: [],
        agentsFiles: [],
        extensions: [],
        diagnostics: [],
        appendSystemPrompt: [],
      };
      this.toolDefinitions = [];
      this.settings = {
        ...this.settings,
        thinkingLevel: "off",
        autoCompact: false,
      };
      this.configureExtensions({ extensions: [], diagnostics: [] });
      return;
    }
    const settingsRequest =
      this.connection.request<Partial<WorkspaceSettings>>("/settings");
    const extensionsRequest =
      role === "coding"
        ? this.connection.request<RemoteExtensions>("/extensions")
        : Promise.resolve<RemoteExtensions>({
            extensions: [],
            diagnostics: [],
          });
    const resourcesRequest =
      role === "bot"
        ? Promise.resolve<WorkspaceResourceSnapshot>({
            cwd: this.connection.cwd,
            trust: { trusted: false, trustRequired: false, source: null },
            themes: [],
            prompts: [],
            skills: [],
            agentsFiles: [],
            extensions: [],
            diagnostics: [],
            appendSystemPrompt: [],
          })
        : this.connection.request<WorkspaceResourceSnapshot>("/resources");
    const [data, extensions, resources] = await Promise.all([
      settingsRequest,
      extensionsRequest,
      resourcesRequest,
    ]);
    this.resources = resources;
    const tools =
      role === "coding"
        ? await this.connection.request<{
            tools: Pick<
              ToolDefinition,
              "name" | "label" | "description" | "parameters"
            >[];
          }>("/tools")
        : { tools: [] };
    this.toolDefinitions = tools.tools.map((tool) => ({
      ...tool,
      execute: async () => {
        throw new Error("Tools execute only inside the owning workspace");
      },
    }));
    this.settings = {
      ...this.settings,
      ...parseWorkspaceSettings(data),
    };
    this.configureExtensions(extensions);
  }

  settingsValue() {
    return this.settings;
  }
  sessionName() {
    return this.settings.sessionName || undefined;
  }
  isBashRunning() {
    return Boolean(
      this.activeBashOperationId || this.connection.activeBash.length,
    );
  }
  /** Queued input, from the conversation's inbox. */
  queue() {
    const steering: string[] = [];
    const followUp: string[] = [];
    const inbox = this.connection.view?.docs["pi.inbox"] as
      InboxState | undefined;
    for (const item of inbox?.items ?? []) {
      if (item.mode === "write") continue;
      const content = item.content as
        string | { type: string; text?: string }[];
      const text =
        typeof content === "string"
          ? content
          : content
              .filter((part) => part.type === "text")
              .map((part) => part.text ?? "")
              .join("\n");
      (item.mode === "steer" ? steering : followUp).push(text);
    }
    return { steering, followUp };
  }
  private configureExtensions(catalog: RemoteExtensions) {
    this.extensions = catalog;
    const commands: ResolvedCommand[] = [];
    const builtInAdmCommands = this.isAgy
      ? ["abort", "reconnect", "status"]
      : ["goal", "loop", "abort", "retry", "reconnect", "status"];
    for (const name of builtInAdmCommands) {
      commands.push({
        name,
        invocationName: name,
        sourceInfo: {
          path: "adm",
          source: "adm",
          scope: "user",
          origin: "package",
          baseDir: "adm",
        },
        handler: async (args) => {
          try {
            this.extensionUi?.notify(
              await this.admCommand(name, args.trim()),
              "info",
            );
          } catch (error) {
            this.extensionUi?.notify(
              error instanceof Error ? error.message : String(error),
              "error",
            );
          }
        },
      });
    }
    const shortcuts = new Map<string, ExtensionShortcut>();
    for (const extension of catalog.extensions) {
      if (!extension.active) continue;
      for (const command of extension.commands) {
        commands.push({
          name: command.name,
          invocationName: command.name,
          sourceInfo: {
            path: command.path,
            source: extension.name,
            scope: "project",
            origin: "package",
            baseDir: extension.path,
          },
          ...(command.description ? { description: command.description } : {}),
          handler: async (args) =>
            this.runExtensionOperation("command", command.name, args),
        });
      }
      for (const shortcut of extension.shortcuts) {
        if (!isKeyId(shortcut.key))
          throw new Error(
            `Runner returned invalid extension shortcut key ${shortcut.key}`,
          );
        shortcuts.set(shortcut.key, {
          shortcut: shortcut.key,
          extensionPath: extension.path,
          ...(shortcut.description
            ? { description: shortcut.description }
            : {}),
          handler: async () =>
            this.runExtensionOperation("shortcut", shortcut.name, ""),
        });
      }
    }
    this.remoteCommands = commands;
    this.remoteShortcuts = shortcuts;
  }
  // ADM's own commands: what each did, for Pi to show.
  private async admCommand(name: string, args: string) {
    if (name === "reconnect") {
      await this.refreshSessionView();
      return this.connection.status;
    }
    if (name === "goal") {
      if (!args) throw new Error("Usage: /goal DESCRIPTION");
      await this.connection.request("/goals", { description: args });
      return "Goal saved";
    }
    if (name === "loop") {
      const match = /^(\d+)\s+([\s\S]+)$/.exec(args);
      if (!match || Number(match[1]) < 1)
        throw new Error("Usage: /loop SECONDS PROMPT");
      await this.connection.request("/loops", {
        intervalMs: Number(match[1]) * 1000,
        prompt: match[2],
      });
      return "Loop saved";
    }
    if (name === "abort") {
      if (args && args !== "all") throw new Error("Usage: /abort [all]");
      await this.connection.request("/abort", { background: args === "all" });
      return "Abort requested";
    }
    if (name === "retry") {
      await this.connection.request("/retry", {});
      return "Provider retry queued";
    }
    const workspace = await this.connection.request<{
      status: string;
      error?: string;
      goals?: unknown[];
      loops?: unknown[];
    }>("");
    const status =
      workspace.status === "error"
        ? this.isAgy
          ? `Error · ${workspace.error ?? "agy failed"}`
          : `Provider error · ${workspace.error ?? "The provider request failed"}`
        : workspace.status;
    if (this.isAgy) return status;
    return `${status} · ${workspace.goals?.length ?? 0} goals · ${workspace.loops?.length ?? 0} loops`;
  }
  private async runExtensionOperation(
    kind: "command" | "shortcut",
    name: string,
    args: string,
  ) {
    const ui = this.extensionUi;
    if (!ui)
      throw new Error(
        "Pi extension UI is not ready for this workspace command",
      );
    const requestId = randomUUID();
    const route =
      kind === "command" ? "/extensions/commands" : "/extensions/shortcuts";
    const admission = await this.connection.request<{ operationId: string }>(
      route,
      kind === "command" ? { name, args, requestId } : { name, requestId },
    );
    let after = 0;
    for await (const event of this.connection.subscribeOperationEvents<ExtensionOperationEvent>(
      `/extensions/commands/${encodeURIComponent(admission.operationId)}/events?after=${after}`,
    )) {
      if (!Number.isSafeInteger(event.seq) || event.seq <= after)
        throw new Error(
          "Runner returned an invalid extension operation sequence",
        );
      after = event.seq;
      if (event.type === "ui_request") {
        if (!event.requestId || !event.method)
          throw new Error("Runner returned an invalid extension UI request");
        const options =
          event.timeout === undefined ? undefined : { timeout: event.timeout };
        let result: string | boolean | null;
        if (event.method === "select")
          result =
            (await ui.select(
              event.title ?? "Select",
              event.options ?? [],
              options,
            )) ?? null;
        else if (event.method === "confirm")
          result = await ui.confirm(
            event.title ?? "Confirm",
            event.message ?? "",
            options,
          );
        else if (event.method === "input")
          result =
            (await ui.input(
              event.title ?? "Input",
              event.placeholder,
              options,
            )) ?? null;
        else if (event.method === "editor")
          result =
            (await ui.editor(event.title ?? "Edit", event.prefill)) ?? null;
        else result = ui.getEditorText();
        await this.connection.request(
          `/extensions/commands/${encodeURIComponent(admission.operationId)}/ui`,
          { requestId: event.requestId, result },
        );
      } else if (event.type === "notification") {
        if (event.message) ui.notify(event.message, event.level ?? "info");
      } else if (event.type === "status") {
        if (event.key) ui.setStatus(event.key, event.text);
      } else if (event.type === "title") {
        if (event.title) ui.setTitle(event.title);
      } else if (event.type === "editor_text") {
        ui.setEditorText(event.text ?? "");
      } else if (event.type === "working_message") {
        ui.setWorkingMessage(event.message);
      } else if (event.type === "working_visible") {
        ui.setWorkingVisible(event.visible === true);
      } else if (event.type === "error") {
        throw new Error(
          event.message ??
            `Extension ${kind} failed (${event.code ?? "unknown"})`,
        );
      } else if (event.type === "result") {
        return;
      } else {
        throw new Error(
          `Runner returned unsupported extension event ${event.type}`,
        );
      }
    }
    throw new Error("Extension operation stream ended before a result");
  }
  /** Whether Pi shows a run working: the run it was last shown. */
  get streaming() {
    return this.piView.working;
  }
  agentState() {
    const model = this.session.model;
    return {
      systemPrompt: "",
      ...(model ? { model } : {}),
      thinkingLevel: this.settings.thinkingLevel,
      tools: this.toolDefinitions,
      messages: this.session.messages,
      isStreaming: this.streaming,
      ...(liveOf(this.connection.view).generation?.message
        ? { streamingMessage: liveOf(this.connection.view).generation!.message }
        : {}),
      pendingToolCalls: new Set<string>(),
    };
  }

  sessionProjection() {
    const runtime = this;
    const manager = this.sessionManager;
    const settings = this.settingsManager;
    const modelRuntime = this.modelRuntime;
    const agent = this.agent;
    const resources = this.resourceLoader;
    const extensionRunner = this.extensionRunner;
    const session = {
      agent,
      sessionManager: manager,
      settingsManager: settings,
      modelRuntime,
      resourceLoader: resources,
      extensionRunner,
      get promptTemplates() {
        return resources.getPrompts().prompts;
      },
      get scopedModels() {
        const available = modelRuntime.getAvailableSnapshot();
        return runtime.settingsValue().scopedModels.flatMap((id) => {
          const model = available.find(
            (candidate) => `${candidate.provider}/${candidate.id}` === id,
          );
          return model ? [{ model }] : [];
        });
      },
      get state() {
        return agent.state;
      },
      get messages() {
        return manager
          .buildContextEntries()
          .flatMap((entry) =>
            entry.type === "message" ? [entry.message] : [],
          );
      },
      get model() {
        const selected = runtime.connection.catalog?.selected;
        return selected
          ? modelRuntime.getModel(selected.provider, selected.id)
          : undefined;
      },
      get thinkingLevel() {
        return runtime.settings.thinkingLevel;
      },
      get steeringMode() {
        return runtime.settings.steeringMode;
      },
      get followUpMode() {
        return runtime.settings.followUpMode;
      },
      get isStreaming() {
        return runtime.streaming;
      },
      get isIdle() {
        return !runtime.streaming && !runtime.compacting;
      },
      get isCompacting() {
        return runtime.compacting;
      },
      get isBashRunning() {
        return runtime.isBashRunning();
      },
      get autoCompactionEnabled() {
        return runtime.settings.autoCompact;
      },
      get retryAttempt() {
        return 0;
      },
      get pendingMessageCount() {
        return 0;
      },
      get sessionFile() {
        return undefined;
      },
      get systemPrompt() {
        return runtime.resourceLoader.getSystemPrompt() ?? "";
      },
      get cacheWarmingStatus() {
        return runtime.connection.cacheWarming;
      },
      get sessionId() {
        return manager.getSessionId();
      },
      get sessionName() {
        return runtime.sessionName();
      },
      getAvailableThinkingLevels: () => runtime.availableThinkingLevels(),
      getContextUsage: () => runtime.contextUsage(),
      getSessionStats: () => runtime.sessionStats(),
      getLastAssistantText: () => runtime.lastAssistantText(),
      getUserMessagesForForking: () => runtime.userMessagesForForking(),
      getSteeringMessages: () => runtime.queue().steering,
      getFollowUpMessages: () => runtime.queue().followUp,
      getToolDefinition: (name: string) =>
        runtime.toolDefinitions.find((tool) => tool.name === name),
      getToolDefinitions: () => runtime.toolDefinitions,
      executeBash: (
        command: string,
        onChunk?: (chunk: string) => void,
        options?: { excludeFromContext?: boolean; id?: string },
      ) => runtime.executeBash(command, onChunk, options),
      recordBashResult: () => {
        /* The workspace executor persists the result before its SSE event. */
      },
      exportToHtml: async (
        outputPath?: string,
        options?: { themeName?: string },
      ) =>
        exportDurableSessionHtml(
          {
            role: runtime.connection.role,
            id: manager.getSessionId(),
            cwd: manager.getCwd(),
            name: runtime.sessionName(),
            entries: manager.getBranch(),
            ...(runtime.connection.role === "coding"
              ? {
                  systemPrompt: resources.getSystemPrompt() ?? "",
                  tools: runtime.toolDefinitions.map(
                    ({ name, description, parameters }) => ({
                      name,
                      description,
                      parameters,
                    }),
                  ),
                }
              : {}),
          },
          outputPath,
          options,
        ),
      exportToJsonl: (outputPath?: string) =>
        exportDurableSessionJsonl(
          {
            role: runtime.connection.role,
            id: manager.getSessionId(),
            cwd: manager.getCwd(),
            name: runtime.sessionName(),
            entries: manager.getBranch(),
            ...(runtime.connection.role === "coding"
              ? { systemPrompt: resources.getSystemPrompt() ?? "" }
              : {}),
          },
          outputPath,
        ),
      clearQueue: () => runtime.clearQueue(),
      followUp: async (message: string) =>
        runtime.prompt(message, { streamingBehavior: "followUp" }),
      steer: async (message: string) =>
        runtime.prompt(message, { streamingBehavior: "steer" }),
      abortRetry: () => {
        void runtime.abort();
      },
      abortCompaction: () => {
        void runtime.abort();
      },
      abortBranchSummary: () => {
        throw new Error(
          "Branch summaries are not active in this remote Durable runtime",
        );
      },
      setScopedModels: (models: { model: SessionModel }[]) =>
        runtime.updateSettings({
          scopedModels: models.map(
            ({ model }) => `${model.provider}/${model.id}`,
          ),
        }),
      setCacheWarmingMode: (mode: "off" | "streaming" | "idle") =>
        runtime.updateSettings({ cacheWarmingMode: mode }),
      subscribe: (listener: DurablePiEventListener) =>
        runtime.subscribe(listener),
      prompt: (
        message: string,
        options?: {
          images?: unknown[];
          streamingBehavior?: "steer" | "followUp";
        },
      ) => runtime.prompt(message, options),
      abort: () => runtime.abort(),
      abortBash: () => runtime.abortBash(),
      waitForIdle: () => runtime.waitForIdle(),
      setModel: (model: SessionModel) => runtime.setModel(model),
      cycleModel: (direction: "forward" | "backward") =>
        runtime.cycleModel(direction),
      setThinkingLevel: (level: ThinkingLevel) =>
        runtime.setThinkingLevel(level),
      cycleThinkingLevel: () => runtime.cycleThinkingLevel(),
      setAutoCompactionEnabled: (enabled: boolean) =>
        runtime.updateSettings({ autoCompact: enabled }),
      setSteeringMode: (mode: "all" | "one-at-a-time") =>
        runtime.updateSettings({ steeringMode: mode }),
      setFollowUpMode: (mode: "all" | "one-at-a-time") =>
        runtime.updateSettings({ followUpMode: mode }),
      setSessionName: (name: string) =>
        runtime.updateSettings({ sessionName: name }),
      compact: (instructions?: string) => runtime.compact(instructions),
      reset: (handoff?: string) => runtime.reset(handoff),
      navigateTree: (entryId: string) => runtime.forkEntry(entryId),
      bindExtensions: async (options?: { uiContext?: ExtensionUIContext }) => {
        runtime.extensionUi = options?.uiContext;
        if (runtime.isAgy) {
          const modelId = runtime.connection.agyModelId;
          runtime.extensionUi?.setStatus(
            ADM_CHAT_COMMANDS_STATUS,
            modelId ? `agy · ${modelId}` : "agy",
          );
        } else {
          runtime.extensionUi?.setStatus(
            ADM_CHAT_COMMANDS_STATUS,
            ADM_CHAT_COMMANDS_HINT,
          );
        }
        await runtime.presentModelCatalog();
      },
      reload: async (options?: { beforeSessionStart?: () => void }) => {
        await runtime.reloadResources();
        options?.beforeSessionStart?.();
        await session.bindExtensions({ uiContext: runtime.extensionUi });
      },
      getAvailableTools: () => runtime.toolDefinitions,
      getActiveToolNames: () =>
        runtime.toolDefinitions.map((tool) => tool.name),
      getSteeringMode: () => runtime.settings.steeringMode,
      getFollowUpMode: () => runtime.settings.followUpMode,
    };
    return session;
  }

  private requireResources() {
    if (!this.resources)
      throw new Error("Workspace resources have not been loaded");
    return this.resources;
  }
  snapshotResources() {
    return this.requireResources();
  }
  private async reloadResources() {
    this.resources = await this.connection.request<WorkspaceResourceSnapshot>(
      "/resources/reload",
      {},
      undefined,
      "POST",
    );
  }
  private async setTrustUpdates(updates: ProjectTrustUpdate[]) {
    const response = await this.connection.request<WorkspaceResourceSnapshot>(
      "/trust",
      { updates },
      undefined,
      "PUT",
    );
    this.resources = response;
  }

  private availableThinkingLevels(): ThinkingLevel[] {
    const model = this.session.model as SessionModel | undefined;
    return model?.reasoning
      ? ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
      : ["off"];
  }
  private contextUsage() {
    const selected = this.connection.catalog?.selected;
    const model = selected
      ? this.modelRuntime.getModel(selected.provider, selected.id)
      : undefined;
    // The context the newest reply was answered with.
    const reply = this.sessionManager
      .getEntries()
      .findLast(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.usage !== undefined,
      );
    const usage =
      reply?.type === "message" && reply.message.role === "assistant"
        ? reply.message.usage
        : undefined;
    const tokens = usage
      ? usage.input + usage.cacheRead + usage.cacheWrite
      : null;
    return model
      ? {
          tokens,
          contextWindow: model.contextWindow,
          percent:
            tokens === null ? null : (tokens / model.contextWindow) * 100,
        }
      : undefined;
  }
  // Spend of the attached conversation, every model and tool, from pi.usage.
  private usageTotals() {
    const totals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      cost: 0,
    };
    const state = this.connection.view?.docs["pi.usage"] as
      UsageState | undefined;
    for (const usage of [
      ...Object.values(state?.models ?? {}),
      ...Object.values(state?.tools ?? {}),
    ]) {
      totals.input += usage.input;
      totals.output += usage.output;
      totals.cacheRead += usage.cacheRead;
      totals.cacheWrite += usage.cacheWrite;
      totals.total += usage.totalTokens;
      totals.cost += usage.cost.total;
    }
    return totals;
  }
  private sessionStats() {
    const entries = this.sessionManager.getEntries();
    const { cost, ...tokens } = this.usageTotals();
    return {
      sessionFile: undefined,
      sessionId: this.sessionManager.getSessionId(),
      userMessages: entries.filter(
        (entry) => entry.type === "message" && entry.message.role === "user",
      ).length,
      assistantMessages: entries.filter(
        (entry) =>
          entry.type === "message" && entry.message.role === "assistant",
      ).length,
      toolCalls: entries.filter(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "assistant" &&
          entry.message.content.some((part) => part.type === "toolCall"),
      ).length,
      toolResults: entries.filter(
        (entry) =>
          entry.type === "message" && entry.message.role === "toolResult",
      ).length,
      totalMessages: entries.length,
      tokens,
      cost,
      contextUsage: this.contextUsage(),
    };
  }
  private lastAssistantText() {
    const entry = this.sessionManager
      .getEntries()
      .findLast(
        (item) => item.type === "message" && item.message.role === "assistant",
      );
    if (entry?.type !== "message" || entry.message.role !== "assistant")
      return null;
    return entry.message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  }
  private userMessagesForForking() {
    return this.sessionManager.getEntries().flatMap((entry) => {
      if (entry.type !== "message" || entry.message.role !== "user") return [];
      const text =
        typeof entry.message.content === "string"
          ? entry.message.content
          : entry.message.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n");
      return [{ entryId: entry.id, text }];
    });
  }
  private async prompt(
    message: string,
    options?: { images?: unknown[]; streamingBehavior?: "steer" | "followUp" },
  ) {
    if (message.startsWith("/")) {
      const [invocation, ...rest] = message.slice(1).split(/\s+/);
      const command = this.remoteCommands.find(
        (candidate) => candidate.invocationName === invocation,
      );
      if (command) {
        await this.runExtensionOperation(
          "command",
          command.name,
          rest.join(" "),
        );
        return;
      }
    }
    const images = options?.images;
    if (this.isAgy && images?.length) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("images"), "warning");
      return;
    }
    await this.connection.request("/input", {
      message,
      ...(images?.length ? { images } : {}),
      requestId: randomUUID(),
      whenBusy:
        options?.streamingBehavior === "followUp" ? "followUp" : "steer",
    });
  }
  private async clearQueue() {
    if (this.isAgy) return { steering: [], followUp: [] };
    const withdrawn = await this.connection.request<WorkspaceQueue>(
      "/queue/clear",
      {},
      undefined,
      "POST",
    );
    // The inbox in the view empties with the commit; Pi wants what was withdrawn.
    return parseWorkspaceQueue(withdrawn);
  }
  private async abort() {
    await this.connection.request("/abort", { background: false });
  }
  private async executeBash(
    command: string,
    onChunk?: (chunk: string) => void,
    options?: { excludeFromContext?: boolean; id?: string },
  ) {
    if (this.isAgy) throw new Error(this.agyUnsupportedMessage("bash"));
    if (this.connection.role !== "coding")
      throw new Error("Bash is unavailable to bot workspaces");
    try {
      return await this.connection.executeBash(command, onChunk ?? (() => {}), {
        ...(options?.excludeFromContext ? { excludeFromContext: true } : {}),
        id: options?.id ?? randomUUID(),
        onAdmitted: (operationId) => {
          this.activeBashOperationId = operationId;
        },
      });
    } finally {
      this.activeBashOperationId = undefined;
    }
  }
  private async abortBash() {
    const operationId =
      this.activeBashOperationId ?? this.connection.activeBash[0]?.operationId;
    if (!operationId) return;
    await this.connection.abortBash(operationId);
  }
  private async setModel(model: SessionModel) {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("model"), "warning");
      return;
    }
    const result = await this.connection.request(
      "/model",
      { provider: model.provider, modelId: model.id },
      undefined,
      "PUT",
    );
    this.connection.catalog = {
      ...this.connection.catalog,
      selected: result.selected,
    };
  }
  private async cycleModel(direction: "forward" | "backward") {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("model"), "warning");
      return undefined;
    }
    const models = this.modelRuntime.getAvailableSnapshot();
    if (models.length < 2) return undefined;
    const selected = this.connection.catalog?.selected;
    const at = selected
      ? models.findIndex(
          (model) =>
            model.provider === selected.provider && model.id === selected.id,
        )
      : -1;
    const next =
      models[
        (at + (direction === "forward" ? 1 : -1) + models.length) %
          models.length
      ]!;
    await this.setModel(next);
    return {
      model: next,
      thinkingLevel: this.settings.thinkingLevel,
      isScoped: this.settings.scopedModels.includes(
        `${next.provider}/${next.id}`,
      ),
    };
  }
  private async setThinkingLevel(level: ThinkingLevel) {
    if (this.isAgy) {
      this.extensionUi?.notify(
        this.agyUnsupportedMessage("thinking"),
        "warning",
      );
      return;
    }
    await this.updateSettings({ thinkingLevel: level });
  }
  private async updateSettings(patch: Partial<WorkspaceSettings>) {
    if (this.isAgy) {
      this.extensionUi?.notify(
        this.agyUnsupportedMessage("settings"),
        "warning",
      );
      return;
    }
    const saved = await this.connection.request<Partial<WorkspaceSettings>>(
      "/settings",
      patch,
      undefined,
      "PUT",
    );
    this.settings = { ...this.settings, ...parseWorkspaceSettings(saved) };
  }
  async listSessions(): Promise<SessionInfo[]> {
    if (this.isAgy) return [];
    const navigation = await this.connection.request<{
      branches?: {
        sessionInfo?: Omit<SessionInfo, "created" | "modified"> & {
          created: string;
          modified: string;
        };
      }[];
    }>("/branches");
    if (!Array.isArray(navigation.branches))
      throw new Error("Runner returned invalid Durable session navigation");
    return navigation.branches.map(({ sessionInfo }) => {
      if (
        !sessionInfo ||
        typeof sessionInfo.path !== "string" ||
        typeof sessionInfo.id !== "string"
      )
        throw new Error(
          "Runner returned a Durable branch without Pi session metadata",
        );
      const created = new Date(sessionInfo.created);
      const modified = new Date(sessionInfo.modified);
      if (
        !Number.isFinite(created.getTime()) ||
        !Number.isFinite(modified.getTime())
      )
        throw new Error("Runner returned invalid Durable session timestamps");
      return { ...sessionInfo, created, modified };
    });
  }
  private async cycleThinkingLevel() {
    if (this.isAgy) {
      this.extensionUi?.notify(
        this.agyUnsupportedMessage("thinking"),
        "warning",
      );
      return undefined;
    }
    const levels = this.availableThinkingLevels();
    const next =
      levels[
        (levels.indexOf(this.settings.thinkingLevel) + 1) % levels.length
      ]!;
    await this.setThinkingLevel(next);
    return next;
  }
  private async compact(instructions?: string) {
    if (this.isAgy) {
      this.extensionUi?.notify(
        this.agyUnsupportedMessage("compact"),
        "warning",
      );
      return undefined;
    }
    this.compacting = true;
    try {
      await this.connection.request("/compact", { instructions });
    } finally {
      this.compacting = false;
    }
    return undefined;
  }
  private async reset(handoff?: string) {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("new"), "warning");
      return;
    }
    await this.connection.request("/reset", { handoff });
  }
  private async forkEntry(entryId: string) {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("tree"), "warning");
      return { cancelled: true, editorText: undefined };
    }
    const result = await this.connection.request("/tree", {
      entryId: Number(entryId),
    });
    return { cancelled: false, editorText: result.selectedText };
  }
  private subscribe(listener: DurablePiEventListener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /**
   * Pi has just rendered the session's records itself (attach, reconnect, or a
   * re-render): from here each view change is shown as Pi events, starting
   * with the run still working, its streamed reply and its open tool rows.
   */
  rendered() {
    this.piRendered = true;
    this.piView.rendered(this.connection.view);
    this.runFailureShown = liveOf(this.connection.view).runFailure?.taskId;
    this.showViewChange();
  }
  private onViewChange({ previous, next }: ViewChange) {
    // Until Pi renders this conversation, what it renders includes the change.
    if (!previous || !this.piRendered) return;
    // A window that skipped entries: shown whole once the gap is loaded.
    if (next.items.some((item) => item.kind !== "entry")) {
      this.rerenderPending = true;
      return;
    }
    if (this.rerenderPending) {
      this.rerenderPending = false;
      void this.rerender();
      return;
    }
    this.showViewChange();
  }
  private showViewChange() {
    const view = this.connection.view;
    if (!view) return;
    const failure = liveOf(view).runFailure;
    if (failure && failure.taskId !== this.runFailureShown) {
      this.runFailureShown = failure.taskId;
      this.extensionUi?.notify(
        `The run ended without an answer: ${failure.reason}${failure.detail ? ` (${failure.detail})` : ""}`,
        "error",
      );
    }
    for (const event of this.piView.events(view)) void this.emit(event);
  }
  private async rerender() {
    this.piRendered = false;
    await this.rebindSession?.(this.session);
    this.rendered();
  }
  private async emit(event: AgentSessionEvent) {
    for (const listener of this.listeners) await listener(event);
  }
  private async waitForIdle() {
    if (!this.streaming && !this.compacting) return;
    await new Promise<void>((resolve) => {
      const remove = this.subscribe((event) => {
        if (event.type === "agent_settled") {
          remove();
          resolve();
        }
      });
    });
  }
  /**
   * Select another conversation and show it. The runner ends the attach
   * stream of the old one, which is no outage: this reattaches anyway.
   */
  private changeSession<T>(select: () => Promise<T>) {
    this.beforeSessionInvalidate?.();
    const change = (async () => {
      const selected = await select();
      await this.refreshSessionView();
      return selected;
    })();
    this.sessionChange = change.then(
      () => {},
      () => {},
    );
    return change;
  }
  async newSession(): Promise<{ cancelled: boolean }> {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("new"), "warning");
      return { cancelled: true };
    }
    await this.changeSession(() => this.connection.request("/new", {}));
    return { cancelled: false };
  }
  async fork(
    entryId: string,
  ): Promise<{ cancelled: boolean; selectedText?: string }> {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("fork"), "warning");
      return { cancelled: true };
    }
    const result = await this.changeSession(() =>
      this.connection.request<{ selectedText?: string }>("/tree", {
        entryId: Number(entryId),
      }),
    );
    return {
      cancelled: false,
      ...(result.selectedText ? { selectedText: result.selectedText } : {}),
    };
  }
  async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("resume"), "warning");
      return { cancelled: true };
    }
    const suffix = sessionPath.slice(sessionPath.lastIndexOf(":") + 1);
    const conversationId = Number(suffix);
    if (!Number.isSafeInteger(conversationId) || conversationId < 1)
      throw new Error(
        "Pi session selector returned an invalid Durable conversation ID",
      );
    await this.changeSession(() =>
      this.connection.request("/branch", { conversationId }, undefined, "PUT"),
    );
    return { cancelled: false };
  }
  async importFromJsonl(inputPath: string): Promise<{ cancelled: boolean }> {
    if (this.isAgy) {
      this.extensionUi?.notify(this.agyUnsupportedMessage("import"), "warning");
      return { cancelled: true };
    }
    const file = await stat(inputPath);
    if (!file.isFile() || file.size > 8 * 1024 * 1024)
      throw new Error(
        "Pi transcript must be a regular file no larger than 8 MiB",
      );
    const imported = importedPiSession(await readFile(inputPath, "utf8"));
    await this.changeSession(() =>
      this.connection.request("/import", {
        session: imported.session,
        selectedLeafId: imported.selectedLeafId,
        entries: imported.entries,
      }),
    );
    return { cancelled: false };
  }
  // Pi reports these after a session change. The runner has no such list.
  takeUnreportedDiagnostics(): [] {
    return [];
  }
  setBeforeSessionInvalidate(callback?: () => void) {
    this.beforeSessionInvalidate = callback;
  }
  setRebindSession(
    callback?: (session: RemoteDurableSession) => Promise<void>,
  ) {
    this.rebindSession = callback;
  }
  // Reattach and render the session again: the transcript continues from the
  // newest entry this terminal has, so only what it missed is loaded.
  private async refreshSessionView() {
    this.piRendered = false;
    this.rerenderPending = false;
    await this.connection.connect();
    await this.initialize();
    await this.rebindSession?.(this.session);
    this.rendered();
    this.extensionUi?.setStatus("adm.connection", undefined);
  }
  // The event stream dropped: show it in Pi's footer and reconnect, re-rendering
  // the session from its records exactly as Ctrl+R does, until it is back.
  private async recoverDroppedEventStream(drop: EventStreamDrop) {
    await this.sessionChange;
    if (this.connection.connected) return;
    const lost = eventStreamDropText(drop);
    while (!this.disposed && !this.connection.connected) {
      this.extensionUi?.setStatus(
        "adm.connection",
        `Disconnected (${lost}) · reconnecting…`,
      );
      try {
        await this.refreshSessionView();
        return;
      } catch (error) {
        const cause = this.connection.connected
          ? error instanceof Error
            ? error.message
            : String(error)
          : this.connection.status;
        this.extensionUi?.setStatus(
          "adm.connection",
          `Disconnected (${lost}) · retrying every ${eventStreamReconnectRetryMs / 1000}s · Ctrl+R to retry now · ${cause}`,
        );
      }
      await new Promise<void>((wake) => {
        this.eventStreamReconnectRetry = {
          timer: setTimeout(wake, eventStreamReconnectRetryMs),
          wake,
        };
      });
      this.eventStreamReconnectRetry = undefined;
    }
  }
  async dispose() {
    this.disposed = true;
    this.unlisten();
    this.unlistenEventStreamDrops();
    const retry = this.eventStreamReconnectRetry;
    if (retry) {
      clearTimeout(retry.timer);
      retry.wake();
    }
  }
}
