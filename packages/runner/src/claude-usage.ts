// How much of the Claude limits is used (ADM-320), as image/adm-claude-status-line
// last kept it, for the runner's runtime-status. src/claude_usage.rs checks it.
import { join } from "node:path";
import { claudeStateDirectory } from "./claude-agent.ts";
import { readStateFile } from "./claude-state-file.ts";
import type { WorkspaceConfig } from "./types.ts";

type Window = { usedPercentage: number; resetsAt: number };

export async function claudeUsageReport(config: WorkspaceConfig) {
  if (config.harness !== "claude") return undefined;
  const kept = await readStateFile<{
    at: number;
    fiveHour?: Window;
    sevenDay?: Window;
  }>(join(claudeStateDirectory(config), "usage.json"));
  if (!kept) return undefined;
  const { at, fiveHour, sevenDay } = kept;
  return {
    // Not the time: the lifecycle's clock may differ from this one.
    ageSeconds: Math.max(0, Math.floor((Date.now() - at) / 1000)),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
  };
}
