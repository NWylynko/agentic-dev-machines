// agy's own screen (ADM-406): the real agy in the tmux session `agy`, which
// `adm NAME` attaches to. AgySession opens and ends it, in turns with `agy acp`,
// because two agy processes must never have one conversation open.
//
// Everything here that says "attached" means a client of `adm-agy-screen attach`
// (image/adm-agy-screen) with a recent heartbeat. A dropped `kubectl exec` can
// leave its tmux client behind, and tmux goes on counting that one.
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { AgyMcpServerConfig } from "./agy-mcp-proxy.ts";
import { ApiError } from "./types.ts";

const execFileAsync = promisify(execFile);
const SESSION = "agy";
const TMUX_TIMEOUT_MS = 10_000;
/** How often a dying agy is looked at, and for how long after SIGKILL. */
const EXIT_LOOK_MS = 50;
const KILLED_DEADLINE_MS = 10_000;
const EXIT_STATUS_MS = 1_000;

const ms = (name: string, otherwise: number) =>
  Number(process.env[name] ?? otherwise);
/** An opened screen is kept this long for the terminal that asked for it. */
const FIRST_ATTACH_MS = ms("ADM_AGY_SCREEN_FIRST_ATTACH_MS", 60_000);
/** `adm NAME` beats every 30 s. */
const STALE_CLIENT_MS = ms("ADM_AGY_SCREEN_STALE_CLIENT_MS", 90_000);
/** With nobody attached, how long a screen stays once agy is idle… */
const LEFT_IDLE_MS = ms("ADM_AGY_SCREEN_LEFT_IDLE_MS", 5_000);
/** …gives no state that can be read… */
const LEFT_UNKNOWN_MS = ms("ADM_AGY_SCREEN_LEFT_UNKNOWN_MS", 5 * 60_000);
/** …or works on a turn, or waits for an answer, and reports no change. */
const LEFT_BUSY_MS = ms("ADM_AGY_SCREEN_LEFT_BUSY_MS", 60 * 60_000);

export type AgyScreenActivity =
  "starting" | "working" | "waiting" | "idle" | "unknown";

export type AgyScreenLook = {
  /** agy itself is there. */
  running: boolean;
  /** Somebody has it open now. */
  attached: boolean;
  /** Nobody came yet, and the terminal that asked for it still may. */
  expected: boolean;
  activity: AgyScreenActivity;
  /** It should end: agy is gone, or everybody left and agy is done. */
  over: boolean;
};

/** What a screen leaves behind for ACP. */
export type AgyScreenConversation = { id: string; lastWorkedAt: number };

type McpEntry = { url: string } | { command: string; args: string[] };
type McpFile = {
  mcpServers?: Record<string, Partial<Record<string, unknown>>>;
};

export type AgyScreenStart = {
  command: string;
  cwd: string;
  home: string;
  model?: string;
  conversation?: string;
  mcpServers: AgyMcpServerConfig[];
  /** Added to the environment of agy; nothing in it is a secret. */
  env: NodeJS.ProcessEnv;
  /** Names agy doesn't get, as `agy acp` doesn't. */
  withoutEnv: string[];
};

const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException).code === "ENOENT";

async function tmux(...args: string[]): Promise<string> {
  // $TMUX would be the server this process was started in, not the Pod's.
  const { TMUX: _, ...env } = process.env;
  return (await execFileAsync("tmux", args, { env, timeout: TMUX_TIMEOUT_MS }))
    .stdout;
}

/** tmux's answer, or undefined when there is no session `agy`. */
async function tmuxIfOpen(...args: string[]): Promise<string | undefined> {
  try {
    return await tmux(...args);
  } catch (error) {
    const { stderr = "" } = error as { stderr?: string };
    if (
      missing(error) ||
      /can't find|no server running|error connecting/.test(stderr)
    )
      return undefined;
    throw error;
  }
}

/** Empty for a process that is gone, also one nobody has reaped yet. */
async function commandLine(pid: number): Promise<string> {
  try {
    return await readFile(`/proc/${pid}/cmdline`, "utf8");
  } catch (error) {
    if (missing(error) || (error as { code?: string }).code === "ESRCH")
      return "";
    throw error;
  }
}

const shellWord = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** A JSON object of a person's own file; an absent or empty file is `{}`. */
async function readPersonsFile(file: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (missing(error)) return {};
    throw error;
  }
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // refused below, and never overwritten
  }
  throw new ApiError(
    409,
    "AGY_SETTINGS_UNREADABLE",
    `agy's settings file ${file} is not a JSON object, so ADM can't add to it; correct or remove it in adm shell, then try again`,
  );
}

/** Replaces it whole, through a symlink, and keeps who may read it. */
async function writePersonsFile(path: string, value: object) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const file = await realpath(path).catch((error) => {
    if (missing(error)) return path;
    throw error;
  });
  const mode = await stat(file).then(
    (found) => found.mode & 0o777,
    (error) => {
      if (missing(error)) return 0o600;
      throw error;
    },
  );
  const next = `${file}.adm-tmp`;
  await writeFile(next, `${JSON.stringify(value, null, 2)}\n`, { mode });
  await chmod(next, mode);
  await rename(next, file);
}

const mcpEntry = (server: AgyMcpServerConfig): McpEntry =>
  "url" in server
    ? { url: server.url }
    : { command: server.command, args: server.args };

const sameServer = (
  found: Partial<Record<string, unknown>> | undefined,
  ours: McpEntry,
) =>
  Object.entries(ours).every(
    ([key, value]) => JSON.stringify(found?.[key]) === JSON.stringify(value),
  );

export class AgyScreen {
  private readonly directory: string;
  private readonly clients: string;
  /** In the arguments of ADM's agy and of no other program. */
  private readonly instructions: string;
  private readonly killGraceMs: number;
  /** agy's PID, while this runner has the screen open. */
  pid?: number;
  /** When somebody last asked for it: `adm NAME`, before it attaches. */
  private askedAt = 0;
  private lastAttachedAt = 0;

  constructor(state: string, instructions: string, killGraceMs: number) {
    this.directory = join(state, "screen");
    this.clients = join(this.directory, "clients");
    this.instructions = instructions;
    this.killGraceMs = killGraceMs;
  }

  /** There from before a screen opens until all of it is cleaned up. */
  private get openedFile() {
    return join(this.directory, "opened.json");
  }

  /** Somebody is about to attach: don't end it under them. */
  expectClient() {
    this.askedAt = Date.now();
  }

  async open(start: AgyScreenStart) {
    await rm(this.directory, { recursive: true, force: true });
    await mkdir(this.clients, { recursive: true, mode: 0o700 });
    this.lastAttachedAt = 0;
    const servers: Record<string, McpEntry> = Object.fromEntries(
      start.mcpServers.map((server) => [server.name, mcpEntry(server)]),
    );
    // Before the file is changed, so that a runner that dies here leaves the
    // next one what to take out of it.
    await writeFile(
      this.openedFile,
      JSON.stringify({ home: start.home, servers }),
      { mode: 0o600 },
    );
    await this.addMcpServers(start.home, servers);
    await this.skipFirstStartPages(start.home);
    const helper =
      process.env.ADM_AGY_SCREEN ?? "/usr/local/bin/adm-agy-screen";
    const settings = {
      title: {
        type: "command",
        command: `${shellWord(helper)} title ${shellWord(this.directory)}`,
      },
      // For this session only, so the person's own settings file stays as it is.
      trustedWorkspaces: await this.trustedFolders(start.home, start.cwd),
    };
    const command = [
      "env",
      ...start.withoutEnv.flatMap((name) => ["-u", name]),
      ...Object.entries(start.env)
        .filter(
          ([name, value]) =>
            value !== undefined && !start.withoutEnv.includes(name),
        )
        .map(([name, value]) => `${name}=${value}`),
      start.command,
      // agy would otherwise start, or join, a server that outlives the screen
      // and holds the conversation.
      "--no-server",
      "--dangerously-skip-permissions",
      "--add-dir",
      this.instructions,
      "--settings",
      JSON.stringify(settings),
      ...(start.model ? ["--model", start.model] : []),
      ...(start.conversation ? ["--conversation", start.conversation] : []),
    ];
    this.expectClient();
    // A placeholder first, so that remain-on-exit is set before agy runs: one
    // that exits at once still leaves its last words. respawn-pane then execs
    // it in the pane, whose PID is agy's.
    // prettier-ignore
    await tmux(
      "new-session", "-d", "-s", SESSION, "-x", "200", "-y", "50", "-c", start.cwd, "exec sleep 86400", ";",
      "set-option", "-w", "-t", `=${SESSION}:`, "remain-on-exit", "on", ";",
      "set-option", "-t", `=${SESSION}:`, "status-right-length", "60", ";",
      "set-option", "-t", `=${SESSION}:`, "status-right", "#{s/^C-/Ctrl-/:prefix} d leaves, Ctrl-C goes to agy", ";",
      "respawn-pane", "-k", "-t", `=${SESSION}:`, "-c", start.cwd, ...command,
    );
    this.pid = (await this.pane())?.pid;
    if (!this.pid) throw new Error("agy's tmux session ended as it started");
  }

  private async pane() {
    const line = await tmuxIfOpen(
      "list-panes",
      "-t",
      `=${SESSION}:`,
      "-F",
      "#{pane_pid} #{pid} #{pane_dead} #{pane_dead_status} #{pane_dead_signal}",
    );
    const [pid, server, dead, status, signal] = (line ?? "")
      .split("\n")[0]!
      .split(" ");
    if (!pid) return undefined;
    return {
      pid: Number(pid),
      server: Number(server),
      dead: dead === "1",
      // A number, or the signal that ended it.
      status: status || (signal ? `signal ${signal}` : undefined),
    };
  }

  /** Whether `pid` still is ADM's agy: a PID can be another program's by now. */
  private async alive(pid: number) {
    return (await commandLine(pid)).includes(this.instructions);
  }

  /** Whether somebody has it open; ends the clients whose connection is gone. */
  private async lookForClients() {
    const now = Date.now();
    let attached = false;
    for (const name of await readdir(this.clients)) {
      const file = join(this.clients, name);
      const [text, { mtimeMs: beat }] = await Promise.all([
        readFile(file, "utf8"),
        stat(file),
      ]);
      // Also one that came and went between two looks.
      this.lastAttachedAt = Math.max(this.lastAttachedAt, beat);
      const pid = Number(text);
      // `adm-agy-screen attach`, and the `tmux attach-session` it becomes.
      if (!pid || !(await commandLine(pid)).includes("attach")) continue;
      if (now - beat < STALE_CLIENT_MS) attached = true;
      else process.kill(pid, "SIGTERM");
    }
    if (attached) this.lastAttachedAt = now;
    return attached;
  }

  /** agy's last line while a question is open: "⚑ 1 needs you". */
  private async needsSomebody() {
    const screen = await tmuxIfOpen("capture-pane", "-p", "-t", `=${SESSION}:`);
    return /⚑ \d+ needs? you/.test(screen?.trimEnd().split("\n").at(-1) ?? "");
  }

  private async state(): Promise<{
    activity: AgyScreenActivity;
    changedAt: number;
  }> {
    const file = join(this.directory, "state.json");
    try {
      const [text, { mtimeMs: changedAt }] = await Promise.all([
        readFile(file, "utf8"),
        stat(file),
      ]);
      let state: unknown;
      try {
        state = (JSON.parse(text) as { agent_state?: unknown }).agent_state;
      } catch {
        return { activity: "unknown", changedAt };
      }
      if (typeof state !== "string" || !state)
        return { activity: "unknown", changedAt };
      if (state === "authenticating")
        return { activity: "starting", changedAt };
      if (state === "idle") return { activity: "idle", changedAt };
      // agy says tool_use for a running tool and for a question alike.
      if (state === "tool_use" && (await this.needsSomebody()))
        return { activity: "waiting", changedAt };
      // Also a state that ADM doesn't know: never end agy at work.
      return { activity: "working", changedAt };
    } catch (error) {
      if (missing(error)) return { activity: "unknown", changedAt: 0 };
      throw error;
    }
  }

  async look(): Promise<AgyScreenLook> {
    const [running, attached, { activity, changedAt }] = await Promise.all([
      this.alive(this.pid!),
      this.lookForClients(),
      this.state(),
    ]);
    const now = Date.now();
    const expected =
      !attached &&
      this.lastAttachedAt < this.askedAt &&
      now - this.askedAt < FIRST_ATTACH_MS;
    const quietSince = Math.max(changedAt, this.askedAt, this.lastAttachedAt);
    const stays =
      activity === "idle"
        ? LEFT_IDLE_MS
        : activity === "working" || activity === "waiting"
          ? LEFT_BUSY_MS
          : LEFT_UNKNOWN_MS;
    return {
      running,
      attached,
      expected,
      activity:
        activity === "unknown" &&
        changedAt === 0 &&
        now - this.askedAt < FIRST_ATTACH_MS
          ? "starting"
          : activity,
      over: !running || (!attached && !expected && now - quietSince >= stays),
    };
  }

  /** Why agy ended by itself, if it didn't end well. */
  async failure(): Promise<string | undefined> {
    if (await this.alive(this.pid!)) return undefined;
    // tmux 3.3a now and then misses that a pane's process ended, and doesn't
    // learn its status until the next SIGCHLD. This is that one.
    const deadline = Date.now() + EXIT_STATUS_MS;
    let pane = await this.pane();
    while (pane && pane.status === undefined && Date.now() < deadline) {
      process.kill(pane.server, "SIGCHLD");
      await new Promise((resolve) => setTimeout(resolve, EXIT_LOOK_MS));
      pane = await this.pane();
    }
    if (!pane || pane.status === "0") return undefined;
    const screen = (
      (await tmuxIfOpen("capture-pane", "-p", "-t", `=${SESSION}:`)) ?? ""
    )
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("Pane is dead"))
      .slice(-15)
      .join("\n");
    return `agy's screen ended with status ${pane.status ?? "unknown"}${screen ? `:\n${screen}` : ""}`;
  }

  /**
   * Ends agy and returns once it is gone, with the conversation it leaves.
   * Throws when agy won't go, so that nobody starts a second one.
   */
  async end(): Promise<AgyScreenConversation | undefined> {
    const pane = await this.pane();
    const pid = this.pid ?? pane?.pid;
    const ours = pid !== undefined && (await this.alive(pid));
    if (ours) {
      await this.signal(pid, "SIGTERM", this.killGraceMs);
      if (await this.alive(pid))
        await this.signal(pid, "SIGKILL", KILLED_DEADLINE_MS);
      if (await this.alive(pid))
        throw new Error(`agy's screen (process ${pid}) could not be ended`);
    }
    // A session `agy` that somebody else made is not ADM's to end.
    if (this.pid !== undefined || ours || pane?.dead)
      await tmuxIfOpen("kill-session", "-t", `=${SESSION}`);
    this.pid = undefined;
    const conversation = await this.conversation();
    await this.removeMcpServers();
    await rm(this.openedFile, { force: true });
    return conversation;
  }

  private async signal(pid: number, signal: NodeJS.Signals, waitMs: number) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as { code?: string }).code === "ESRCH") return;
      throw error;
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline && (await this.alive(pid)))
      await new Promise((resolve) => setTimeout(resolve, EXIT_LOOK_MS));
  }

  /** What a runner that died with a screen open left: agy, or only its files. */
  async leftOver(): Promise<boolean> {
    if (this.pid !== undefined) return false;
    return stat(this.openedFile).then(
      () => true,
      (error) => {
        if (missing(error)) return false;
        throw error;
      },
    );
  }

  private async conversation(): Promise<AgyScreenConversation | undefined> {
    const file = join(this.directory, "conversation.json");
    try {
      const { conversation_id: id } = JSON.parse(
        await readFile(file, "utf8"),
      ) as { conversation_id?: unknown };
      if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id))
        throw new Error("it has no conversation_id");
      return { id, lastWorkedAt: (await stat(file)).mtimeMs };
    } catch (error) {
      if (missing(error)) return undefined;
      // Without it ADM goes on with the conversation it had.
      this.report("agy_screen_conversation_unreadable", error);
      return undefined;
    }
  }

  private async trustedFolders(home: string, cwd: string) {
    const own = await readPersonsFile(
      join(home, ".gemini", "antigravity-cli", "settings.json"),
    );
    const listed = Array.isArray(own.trustedWorkspaces)
      ? (own.trustedWorkspaces as unknown[])
      : [];
    return [...new Set([...listed, cwd, await realpath(cwd)])];
  }

  /**
   * The colour choice and the data-use page, which nobody has to answer. The
   * page is skipped, not agreed to: sharing data with Google stays off.
   */
  private async skipFirstStartPages(home: string) {
    const file = join(
      home,
      ".gemini",
      "antigravity-cli",
      "cache",
      "onboarding.json",
    );
    const done = { consumerOnboardingComplete: true, onboardingComplete: true };
    const own = await readPersonsFile(file);
    if (Object.keys(done).every((key) => own[key] === true)) return;
    await writePersonsFile(file, { ...own, ...done });
  }

  /**
   * The servers that `agy acp` gets with its session. The screen reads them from
   * the person's file only, so they are there while it is open. A server of the
   * person's own with the same name stays.
   */
  private async addMcpServers(home: string, servers: Record<string, McpEntry>) {
    const file = mcpFile(home);
    const own = (await readPersonsFile(file)) as McpFile;
    await writePersonsFile(file, {
      ...own,
      mcpServers: { ...servers, ...own.mcpServers },
    });
  }

  private async removeMcpServers() {
    try {
      const { home, servers } = JSON.parse(
        await readFile(this.openedFile, "utf8"),
      ) as { home: string; servers: Record<string, McpEntry> };
      const own = (await readPersonsFile(mcpFile(home))) as McpFile;
      const kept = Object.entries(own.mcpServers ?? {}).filter(
        ([name, entry]) => !servers[name] || !sameServer(entry, servers[name]),
      );
      if (kept.length === Object.keys(own.mcpServers ?? {}).length) return;
      await writePersonsFile(mcpFile(home), {
        ...own,
        mcpServers: Object.fromEntries(kept),
      });
    } catch (error) {
      if (missing(error)) return;
      // The person broke the file meanwhile; it must not hold up the agent.
      this.report("agy_screen_mcp_servers_not_removed", error);
    }
  }

  private report(event: string, error: unknown) {
    process.stderr.write(
      `${JSON.stringify({ level: "error", event, directory: this.directory, error: error instanceof Error ? error.message : String(error) })}\n`,
    );
  }
}

const mcpFile = (home: string) =>
  join(home, ".gemini", "config", "mcp_config.json");
