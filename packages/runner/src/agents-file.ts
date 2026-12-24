// One coding runtime's view of the installation AGENTS.md. The cluster
// authority is the source. A failed read is recorded and left out of the
// next provider request, so an old copy is never presented as current.
import { readFile } from "node:fs/promises";
import type { ConnectorLifecycle } from "./connectors.ts";
import type { SharedAgentsFile } from "./resources.ts";

/**
 * The longest a model request waits for the document, the same as a turn's
 * wait for its connector check. `image/adm-claude-agents-file` repeats it.
 */
const AGENTS_FILE_WAIT_MS = 5_000;
/**
 * How long after a read that got no answer in time the next requests go on
 * without trying, so a hung lifecycle holds up a turn once and not once per
 * request (ADM-235). A read that fails at once costs nothing and is tried
 * again on the next request.
 */
export const AGENTS_FILE_PAUSE_MS = 30_000;

export type AgentsFileStatus = {
  source: "installation";
  status: "current" | "unavailable";
  revision: number | null;
  error?: string;
};

function causeOf(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export class WorkspaceAgentsFile {
  private lifecycle: ConnectorLifecycle;
  // Unset until the first provider request reads the document.
  private view: AgentsFileStatus | undefined;
  /** When reads may start again after one timed out (monotonic). */
  private pausedUntil = 0;

  constructor(lifecycle: ConnectorLifecycle) {
    this.lifecycle = lifecycle;
  }

  status(): AgentsFileStatus | undefined {
    return this.view;
  }

  /** Read the installation document for the next provider request. */
  async refresh(): Promise<SharedAgentsFile | undefined> {
    if (performance.now() < this.pausedUntil) return undefined;
    const timeout = AbortSignal.timeout(AGENTS_FILE_WAIT_MS);
    try {
      const token = (await readFile(this.lifecycle.tokenFile, "utf8")).trim();
      if (!token)
        throw new Error("Projected lifecycle identity token is empty");
      const response = await fetch(
        `${this.lifecycle.url.replace(/\/$/, "")}/v1/runtime/agents-file`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: timeout,
        },
      );
      const value = (await response.json().catch(() => {
        timeout.throwIfAborted();
        return {};
      })) as {
        revision?: unknown;
        content?: unknown;
        error?: { message?: string };
      };
      if (!response.ok)
        throw new Error(
          value.error?.message ??
            `shared agents file request failed (${response.status})`,
        );
      if (
        !Number.isSafeInteger(value.revision) ||
        typeof value.content !== "string"
      )
        throw new Error("shared agents file response is invalid");
      this.view = {
        source: "installation",
        status: "current",
        revision: value.revision as number,
      };
      return {
        revision: value.revision as number,
        content: value.content,
      };
    } catch (error) {
      if (timeout.aborted)
        this.pausedUntil = performance.now() + AGENTS_FILE_PAUSE_MS;
      const cause = causeOf(error);
      this.view = {
        source: "installation",
        status: "unavailable",
        revision: null,
        error: `shared agents file could not be read (${cause}); it was not applied to this turn`,
      };
      process.stderr.write(
        `${JSON.stringify({
          time: new Date().toISOString(),
          level: "warn",
          event: "agents_file_unavailable",
          cause,
        })}\n`,
      );
      return undefined;
    }
  }
}
