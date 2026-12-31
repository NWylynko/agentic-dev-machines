export type WorkspaceConfig = {
  id: string;
  name: string;
  role: "coding" | "bot";
  environment: "kubernetes" | "local" | "pod";
  namespace?: string;
  container?: string;
  cwd?: string;
  localRoot?: string;
  kubectl?: string;
  kubeconfig?: string;
  remoteEnv?: string;
  model?: { provider: string; id: string };
  /** /repos shows the registered repositories (set by the lifecycle). */
  repositories?: boolean;
  /** MCP tools the agent is never offered, as CONNECTOR:TOOL (ADM-84). */
  hiddenTools?: string[];
  /**
   * A bot without control over agents and other bots (ADM-378): what it is told
   * and shown. The lifecycle refuses by its own record, never by this.
   */
  noControl?: boolean;
  /** `false`: its first message says who it is, so Pi doesn't ask (ADM-386). */
  onboarding?: boolean;
  /** The bot (immutable ID) this coding agent reports to with messageManager. */
  manager?: string;
  /**
   * Remote Playwright MCP server URL for a bot's browser on another machine
   * (ADM-403), e.g. `http://browser:8931/mcp`. Only bots have it.
   */
  browserUrl?: string;
  /**
   * Claude Code works here instead of Pi (TASK-141, claude-agent.ts), agy over
   * ACP (`agy`, ADM-393, agy-agent.ts), or no agent at all (`none`, TASK-268):
   * the runner holds the lease and opens no Pi.
   */
  harness?: "claude" | "agy" | "none";
  /** Runner-managed flag persisted only for newly registered bot conversations. */
  onboardingRequired?: boolean;
};
export type RunnerEvent = {
  seq: number;
  workspaceId: string;
  kind: "user" | "assistant" | "tool" | "message" | "status";
  data: Record<string, unknown>;
  timestamp: string;
};
/**
 * Storage policy shared by every ADM Durable document: store a change as a
 * delta, and a complete base once 32 deltas follow the newest one, so a read
 * replays at most 32 changes however long the document lives.
 */
export const admDocCheckpointWhen = (
  _value: unknown,
  _ops: unknown,
  info: { deltasSinceBase: number },
) => info.deltasSinceBase >= 32;
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const workspaceIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** How a prompt's turn ended, for `adm prompt --wait` (TASK-244). */
export type TurnOutcome =
  | { status: "completed"; seq: number; reply: string }
  | { status: "failed"; seq: number; error: string }
  | { status: "running" }
  | { status: "waiting"; pendingQuestions?: unknown };

export type HistoryEvent =
  | { kind: "user"; text: string; midTurn?: true }
  | { kind: "assistant"; text: string }
  | { kind: "interrupted" }
  | { kind: "error"; text: string };

export type HistoryPage = { after: number; limit: number } | { last: number };

export type WhenBusy = "steer" | "followUp" | "reject";

export type InputResult = {
  status: string;
  queued: boolean;
  clearedSession?: string;
};

/** One question an agent waits on a person or manager to answer. */
export type PendingQuestion = {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
};
