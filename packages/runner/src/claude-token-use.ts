// Claude Code's model requests, for token-use.ts (ADM-373), from two places
// that name a request by the same ID:
//
// - Its telemetry (https://code.claude.com/docs/en/monitoring-usage), which
//   has every request, also the compactions, suggestions and titles that no
//   transcript shows. `adm-claude run` points it at this runner alone.
// - Its transcripts, which have what was there before this release, what
//   Claude had no time to send before it was killed, and what `claude -p`
//   used, started by the agent, whose telemetry is off.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { claudeStateDirectory, type TranscriptEntry } from "./claude-agent.ts";
import { readStateFile, writeStateFile } from "./claude-state-file.ts";
import { readAppended } from "./claude-transcript.ts";
import { coalesced } from "./coalesce.ts";
import type { ModelRequest, TokenUse } from "./token-use.ts";
import type { WorkspaceConfig } from "./types.ts";

/** The 1M context window is not another model, and only telemetry shows it. */
const modelName = (model: string) => model.replace(/\[1m\]$/, "");

// --- Transcripts --------------------------------------------------------------

/**
 * The request an entry belongs to. Claude writes one entry per content block,
 * each with the counts of the whole answer.
 */
function transcriptRequest(entry: TranscriptEntry): ModelRequest | undefined {
  const { message } = entry;
  const usage = message?.usage;
  // Claude itself writes <synthetic> ones, for an error say.
  if (entry.type !== "assistant" || !usage || message.model === "<synthetic>")
    return undefined;
  const id = entry.requestId ?? message.id;
  if (!id) return undefined;
  return {
    id,
    at: Date.parse(entry.timestamp ?? ""),
    model: modelName(String(message.model)),
    kind: entry.isSidechain ? "subagent" : "main",
    input: usage.input_tokens ?? 0,
    cacheWrite: usage.cache_creation_input_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
  };
}

/** Subagents have files of their own, in folders beside the session's. */
async function transcripts(projects: string) {
  try {
    const names = await readdir(projects, { recursive: true });
    return names.filter((name) => name.endsWith(".jsonl"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Reads what Claude added to its transcripts, each time the returned function
 * is called: all of them the first time, a hundred MB perhaps, then only what
 * is new.
 */
export function readClaudeTokenUse(
  tokenUse: TokenUse,
  config: WorkspaceConfig,
) {
  const projects = join(claudeStateDirectory(config), "config", "projects");
  const read = () =>
    tokenUse.attempt("token_use_transcripts_not_read", async () => {
      for (const file of await transcripts(projects))
        await tokenUse.attempt("token_use_transcript_not_read", async () => {
          let requests: ModelRequest[] = [];
          const mark = await readAppended(
            join(projects, file),
            tokenUse.mark(file),
            (entry) => {
              const request = transcriptRequest(entry);
              if (request) requests.push(request);
              if (requests.length < 1000) return;
              tokenUse.record(requests);
              requests = [];
            },
          );
          if (mark) tokenUse.record(requests, file, mark);
        });
    });
  const look = coalesced(read, () => {});
  look();
  return look;
}

// --- Telemetry ----------------------------------------------------------------

type OtlpValue = { stringValue?: string; intValue?: number | string };
type OtlpLogs = {
  resourceLogs?: {
    scopeLogs?: {
      logRecords?: { attributes?: { key: string; value?: OtlpValue }[] }[];
    }[];
  }[];
};

/**
 * The model requests in what Claude's telemetry sends (OTLP as JSON). Nothing
 * else of it is looked at: its events also name the account.
 */
export function telemetryRequests(body: OtlpLogs): ModelRequest[] {
  const requests: ModelRequest[] = [];
  const records = (body.resourceLogs ?? []).flatMap((resource) =>
    (resource.scopeLogs ?? []).flatMap((scope) => scope.logRecords ?? []),
  );
  for (const { attributes = [] } of records) {
    const value = (name: string) =>
      attributes.find(({ key }) => key === name)?.value;
    const text = (name: string) => value(name)?.stringValue ?? "";
    const count = (name: string) => {
      const { intValue, stringValue } = value(name) ?? {};
      return Number(intValue ?? stringValue ?? 0);
    };
    // Without an ID it could be counted again from the transcript.
    if (text("event.name") !== "api_request" || !text("request_id")) continue;
    const source = text("query_source");
    requests.push({
      id: text("request_id"),
      at: Date.parse(text("event.timestamp")),
      model: modelName(text("model")),
      kind: source.startsWith("repl_main_thread")
        ? "main"
        : source.startsWith("agent:")
          ? "subagent"
          : "helper",
      input: count("input_tokens"),
      cacheWrite: count("cache_creation_tokens"),
      cacheRead: count("cache_read_tokens"),
      output: count("output_tokens"),
    });
  }
  return requests;
}

/**
 * Tells `adm-claude run` where Claude's telemetry goes, in
 * $state/telemetry.json. The key keeps everyone else in the Pod's network out,
 * and a Claude with another state directory, such as a test's. It stays the
 * same, since Claude can outlive this process.
 */
export async function announceTelemetry(
  config: WorkspaceConfig,
  origin: string,
) {
  const state = claudeStateDirectory(config);
  const file = join(state, "telemetry.json");
  const earlier = await readStateFile<{ key?: string }>(file);
  const key = earlier?.key ?? randomBytes(32).toString("base64url");
  await mkdir(state, { recursive: true });
  await writeStateFile(file, { url: `${origin}/v1/claude-telemetry`, key });
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = digest(`Bearer ${key}`);
  return (authorization = "") =>
    timingSafeEqual(digest(authorization), expected);
}
