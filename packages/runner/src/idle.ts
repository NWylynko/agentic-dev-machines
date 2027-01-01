// Whether a coding agent is idle, and since when (ADM-198). The lifecycle
// stops an agent idle for the whole `coding-agent-idle-stop` period, which
// frees its agent slot; a prompt starts it again.
//
// There is no timer here: main.ts looks on every lease renewal (10 s), and
// asks the lifecycle for the stop once the period has passed. So an agent
// whose runner is gone is never stopped, and whatever this can't tell counts
// as not idle.
//
// It can't see: a person on Claude's Remote Control who isn't prompting, what
// a process is doing (any detached one counts), and work outside this Pod
// that the agent only means to look at later (CI, its manager).
import { readFile, readdir, stat } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { shortReason } from "./drain.ts";
import type { Workspace } from "./workspace.ts";

/** An idle agent that wasn't stopped after all is not asked about sooner. */
const ASK_AGAIN_MS = 10 * 60_000;
/** ADM's own short execs (adm status, doctor) are no work. */
const MIN_PROCESS_AGE_SECONDS = 10;
/** An `adm shell` client beats every 30 s (image/adm-shell-session). */
const SHELL_BEAT_MS = 90_000;
const DOCKER_TIMEOUT_MS = 5_000;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish"]);
/** Daemons that hold nothing anyone would miss. comm is cut to 15 bytes. */
const HARMLESS = new Set([
  "chrome_crashpad",
  "ssh-agent",
  "gpg-agent",
  "keyboxd",
  "dirmngr",
  "scdaemon",
  "git-credential-",
]);

export type IdleReport = {
  forSeconds: number;
  blockedBy?: string[];
  stopsAfterSeconds?: number;
};

type Process = {
  pid: number;
  ppid: number;
  comm: string;
  zombie: boolean;
  ageSeconds: number;
  command: string;
};

async function processes(proc: string): Promise<Process[]> {
  const uptime = Number(
    (await readFile(join(proc, "uptime"), "utf8")).split(" ")[0],
  );
  const pids = (await readdir(proc)).filter((name) => /^\d+$/.test(name));
  const found = await Promise.all(
    pids.map(async (pid) => {
      try {
        const [line, args] = await Promise.all([
          readFile(join(proc, pid, "stat"), "utf8"),
          readFile(join(proc, pid, "cmdline"), "utf8"),
        ]);
        // The name is in parentheses and may hold spaces and parentheses.
        const end = line.lastIndexOf(")");
        const comm = line.slice(line.indexOf("(") + 1, end);
        const fields = line.slice(end + 2).split(" ");
        return {
          pid: Number(pid),
          ppid: Number(fields[1]),
          comm,
          zombie: fields[0] === "Z",
          // Linux reports process start times in 1/100 s on every platform.
          ageSeconds: uptime - Number(fields[19]) / 100,
          command: args.replaceAll("\0", " ").trim() || comm,
        };
      } catch (error) {
        // It ended while the list was read.
        if (["ENOENT", "ESRCH"].includes((error as { code: string }).code))
          return undefined;
        throw error;
      }
    }),
  );
  return found.filter((entry) => entry !== undefined);
}

/**
 * Processes that go on without the agent or a person: ones their parent left
 * behind (reparented to init), `adm exec` commands (no parent in this
 * container), and what runs in a detached `adm shell` or a tmux window of the
 * agent's own. An idle shell is none.
 */
export async function backgroundProcesses(
  proc: string,
  known: (number | undefined)[],
) {
  const all = (await processes(proc)).filter((entry) => !entry.zombie);
  const childrenOf = (pid: number) =>
    all.filter((entry) => entry.ppid === pid && !known.includes(entry.pid));
  const inTerminal = (terminal: Process) =>
    childrenOf(terminal.pid).flatMap((entry) =>
      SHELLS.has(entry.comm) && !entry.command.includes("adm-claude")
        ? childrenOf(entry.pid)
        : entry.command.includes("adm-claude")
          ? []
          : [entry],
    );
  return all
    .filter(({ pid, ppid }) => pid !== 1 && ppid <= 1 && !known.includes(pid))
    .flatMap((entry) =>
      entry.comm.startsWith("tmux") || entry.comm === "dtach"
        ? inTerminal(entry)
        : HARMLESS.has(entry.comm)
          ? []
          : [entry],
    )
    .filter((entry) => entry.ageSeconds >= MIN_PROCESS_AGE_SECONDS)
    .map((entry) => entry.command);
}

/** Names of the containers running in the workspace's Docker engine. */
async function runningContainers(dockerHost: string | undefined) {
  if (!dockerHost?.startsWith("unix://")) return [];
  return new Promise<string[]>((resolve, reject) => {
    const call = request(
      {
        socketPath: dockerHost.slice("unix://".length),
        path: "/containers/json",
        headers: { host: "docker" },
        signal: AbortSignal.timeout(DOCKER_TIMEOUT_MS),
      },
      async (response) => {
        try {
          let text = "";
          for await (const chunk of response) text += chunk;
          if (response.statusCode !== 200)
            throw new Error(`Docker answered ${response.statusCode}`);
          resolve(
            (JSON.parse(text) as { Id: string; Names?: string[] }[]).map(
              ({ Id, Names }) =>
                Names?.[0]?.replace(/^\//, "") ?? Id.slice(0, 12),
            ),
          );
        } catch (error) {
          reject(error);
        }
      },
    );
    call.once("error", (error) =>
      // No engine, so no containers.
      ["ENOENT", "ECONNREFUSED"].includes((error as { code?: string }).code!)
        ? resolve([])
        : reject(new Error(`Docker did not answer: ${error.message}`)),
    );
    call.end();
  });
}

/** When someone last had an `adm shell` session open here. */
async function shellAttachedAt() {
  const root = process.env.ADM_SHELL_SESSION_DIR ?? "/tmp/adm-shell-sessions";
  const changed = (path: string) =>
    stat(path).then(
      ({ mtimeMs }) => mtimeMs,
      (error) => {
        if (["ENOENT", "ENOTDIR"].includes(error.code)) return 0;
        throw error;
      },
    );
  const sessions = await readdir(root).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const beats = await Promise.all(
    sessions.map((name) => changed(join(root, name, "beat"))),
  );
  return { beat: Math.max(0, ...beats), opened: await changed(root) };
}

const some = (commands: string[]) =>
  `${shortReason(commands[0]!)}${commands.length > 1 ? ` and ${commands.length - 1} more` : ""}`;

export class IdleWatch {
  private readonly workspace: Workspace;
  private activeAt = Date.now();
  private blockedBy: string[] = [];
  private stopsAfterSeconds?: number;
  private askAgainAt = 0;
  private looking = false;

  constructor(workspace: Workspace) {
    this.workspace = workspace;
  }

  /** What keeps the agent from being idle right now. */
  private async look() {
    const { workspace } = this;
    const seen = workspace.workRequests.seen;
    const reasons = await workspace.idleBlockers();
    let touched = workspace.lastWorkAt;
    if (workspace.attached) reasons.push("someone attached to it");
    const claude = await workspace.claudeCode?.presence();
    if (claude?.attached) reasons.push("someone attached to Claude Code");
    touched = Math.max(touched, claude?.lastSeenAt ?? 0);
    const agy = await workspace.agy?.presence();
    if (agy?.attached) reasons.push("someone attached to agy");
    touched = Math.max(touched, agy?.lastSeenAt ?? 0);
    if (workspace.config.environment === "pod") {
      const shell = await shellAttachedAt();
      if (Date.now() - shell.beat < SHELL_BEAT_MS)
        reasons.push("an open adm shell");
      touched = Math.max(touched, shell.beat, shell.opened);
      const running = await backgroundProcesses(
        process.env.ADM_PROC_DIR ?? "/proc",
        [process.pid, claude?.pid, agy?.pid],
      );
      if (running.length)
        reasons.push(`a process running in the background: ${some(running)}`);
      const containers = await runningContainers(process.env.DOCKER_HOST);
      if (containers.length)
        reasons.push(`a running Docker container: ${some(containers)}`);
    }
    // Last, with nothing awaited after it: a request may also have come, and
    // even been answered, since its work was looked for above.
    const { workRequests } = workspace;
    if (workRequests.open || workRequests.seen !== seen)
      reasons.push("a request it is taking");
    return { reasons, touched: Math.max(touched, workspace.lastWorkAt) };
  }

  private async check() {
    try {
      const { reasons, touched } = await this.look();
      this.blockedBy = reasons;
      // A clock set back must not leave an activity in the future.
      this.activeAt = reasons.length
        ? Date.now()
        : Math.min(Date.now(), Math.max(this.activeAt, touched));
    } catch (error) {
      this.activeAt = Date.now();
      this.blockedBy = [
        `not being able to tell: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
  }

  report(): IdleReport {
    return {
      forSeconds: Math.max(0, Math.floor((Date.now() - this.activeAt) / 1000)),
      ...(this.blockedBy.length
        ? {
            // By code point, as the lifecycle counts them.
            blockedBy: this.blockedBy.map((reason) =>
              [...reason].slice(0, 500).join(""),
            ),
          }
        : {}),
      ...(this.stopsAfterSeconds === undefined
        ? {}
        : { stopsAfterSeconds: this.stopsAfterSeconds }),
    };
  }

  /** Why it is not idle for `seconds`, looked at now; undefined if it is. */
  async notIdleFor(seconds: number) {
    await this.check();
    const { forSeconds, blockedBy } = this.report();
    if (blockedBy) return blockedBy.join(" and ");
    if (forSeconds < seconds) return `it worked ${forSeconds} s ago`;
    return undefined;
  }

  /**
   * On a lease renewal: `stopsAfterSeconds` is the installation's setting, or
   * null when agents are never stopped for it. `ask` asks for the stop and
   * says whether the lifecycle began one.
   */
  async renewed(
    stopsAfterSeconds: number | null | undefined,
    ask: (idleSeconds: number) => Promise<boolean>,
  ) {
    this.stopsAfterSeconds = stopsAfterSeconds ?? undefined;
    if (this.looking) return;
    this.looking = true;
    try {
      await this.check();
      if (this.blockedBy.length || this.stopsAfterSeconds === undefined) return;
      const { forSeconds } = this.report();
      if (forSeconds < this.stopsAfterSeconds || Date.now() < this.askAgainAt)
        return;
      if (await ask(forSeconds)) this.askAgainAt = Date.now() + ASK_AGAIN_MS;
    } catch (error) {
      process.stderr.write(
        `${JSON.stringify({ level: "error", event: "idle_stop_not_asked", workspace: this.workspace.config.id, error: error instanceof Error ? error.message : String(error) })}\n`,
      );
    } finally {
      this.looking = false;
    }
  }
}
