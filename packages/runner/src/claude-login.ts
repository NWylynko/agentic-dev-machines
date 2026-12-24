// The shared Claude login, renewed while Claude Code works (ADM-217).
//
// A refresh revokes the old access token at once. Claude re-reads
// .credentials.json before every request, and after a refused one tries again
// for about 2 s, re-reading it each time; then the turn ends with "OAuth token
// revoked · Please run /login" and Claude sits idle. So:
//   - every refresh is pushed: provider-auth tells the lifecycle, which posts
//     /v1/workspaces/ID/claude-login to every Claude workspace, and the file is
//     rewritten at once (pullClaudeLogin);
//   - a turn that stopped anyway is resumed once a login newer than the one
//     its last request used is in the file (watchClaudeLogin).
// Everything is decided from Claude's transcript and the file's mtime (the
// writer leaves an unchanged token alone), so a runner restart forgets
// nothing. There is no retry: each resume needs a login newer than the
// failure, so one login resumes a turn at most once.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ClaudeCodeSession,
  type TranscriptEntry,
  whenDirectoryShows,
} from "./claude-agent.ts";
import { ApiError } from "./types.ts";

export const CLAUDE_LOGIN_RESUME_PROMPT =
  "[ADM] Your last turn was cut off because the shared Claude login was renewed while you worked, not because of anything you did. The new login is in place. Carry on from exactly where you stopped. Everything above already happened: do not repeat finished tool calls or work.";

const CREDENTIALS_FILE = ".credentials.json";

export type ClaudeLoginFailure = {
  /** When Claude recorded it: names this failure. */
  at: string;
  /** Claude's own message. */
  message: string;
  /** The login in the file is newer than the one the failed request used. */
  newerLogin: boolean;
  /** Someone aborted the agent after the failure: never resumed. */
  aborted: boolean;
};

export const mainThreadMessage = (entry: TranscriptEntry) =>
  !entry.isSidechain &&
  (entry.type === "assistant" || (entry.type === "user" && !entry.isMeta));

/**
 * The auth failure that ended Claude's last turn, or undefined. A newer
 * prompt, a new turn or /clear is a newer message, so the failure is gone.
 */
export async function claudeLoginFailure(
  session: ClaudeCodeSession,
): Promise<ClaudeLoginFailure | undefined> {
  const entries = await session.transcriptTail();
  const index = entries.findLastIndex(mainThreadMessage);
  const last = entries[index];
  if (!last?.isApiErrorMessage || last.error !== "authentication_failed")
    return undefined;
  // This turn's last request; without one, Claude refused the login itself.
  const turn = entries.slice(
    entries.slice(0, index).findLastIndex(mainThreadMessage) + 1,
    index,
  );
  const request = turn.findLast(
    (entry) =>
      entry.type === "api-request" && entry.querySource === "repl_main_thread",
  );
  const at = last.timestamp ?? "";
  const login = await stat(join(session.configDir, CREDENTIALS_FILE)).catch(
    () => undefined,
  );
  const content = last.message?.content;
  return {
    at,
    message: Array.isArray(content)
      ? content.map((block) => block.text ?? "").join("")
      : String(content ?? ""),
    newerLogin:
      login !== undefined &&
      login.mtimeMs > Date.parse(request?.timestamp ?? at),
    aborted:
      (await readFile(abortedFile(session), "utf8").catch(() => "")) === at,
  };
}

/** The turn is not over: `watchClaudeLogin` is about to resume it. */
export const claudeLoginResumes = (
  { loginResumeError }: ClaudeCodeSession,
  failure: ClaudeLoginFailure,
) => failure.newerLogin && !failure.aborted && loginResumeError === undefined;

const abortedFile = (session: ClaudeCodeSession) =>
  join(session.state, "login-failure-aborted");

/** An abort after the failure means stay stopped, across runner restarts. */
export async function abortClaudeLoginFailure(session: ClaudeCodeSession) {
  const failure = await claudeLoginFailure(session);
  if (failure) await writeFile(abortedFile(session), failure.at);
}

/** What `adm status` says about a turn that ended with an auth failure. */
export function claudeLoginFailureText(
  { config, loginResumeError }: ClaudeCodeSession,
  failure: ClaudeLoginFailure,
) {
  const next = failure.aborted
    ? "It was aborted since, so it is not resumed; prompt it to go on"
    : !failure.newerLogin
      ? "The login it used is still the newest one. A newer login resumes the turn by itself; if none comes, log in again with adm login claude"
      : loginResumeError !== undefined
        ? `A newer login is in place, but the turn was not resumed: ${loginResumeError}`
        : "A newer login is in place and the turn is about to resume";
  return `${config.name}'s last turn failed on the Claude login at ${failure.at}: ${failure.message}. ${next}`;
}

/** Rewrites this workspace's login now (`adm-claude credentials`). */
export async function pullClaudeLogin(session: ClaudeCodeSession) {
  const child = spawn("adm-claude", ["credentials"], {
    env: { ...process.env, ADM_CLAUDE_STATE: session.state },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => (errors += chunk));
  const [code] = await once(child, "close");
  if (code !== 0)
    throw new ApiError(
      502,
      "CLAUDE_LOGIN_NOT_WRITTEN",
      `adm-claude credentials failed (${code}): ${errors.trim().split("\n").at(-1)}`.slice(
        0,
        2000,
      ),
    );
}

function log(
  session: ClaudeCodeSession,
  level: "info" | "error",
  event: string,
  fields: Record<string, unknown>,
) {
  process.stderr.write(
    `${JSON.stringify({ level, event, workspace: session.config.id, ...fields })}\n`,
  );
}

/**
 * Resumes a turn the old login stopped. Runs at start (the runner restarted
 * between the failure and now) and whenever the file gets another token, and
 * then waits for the turn in progress to end: a login that lands after
 * Claude's last try, but before the failure is recorded, is seen too.
 * `admit` takes the runner's turn admission, shared with prompts and aborts.
 */
export async function watchClaudeLogin(
  session: ClaudeCodeSession,
  admit: (resume: () => Promise<void>) => Promise<void>,
) {
  let seen: string | undefined;
  let checking = Promise.resolve();
  const check = () => {
    checking = checking
      .then(async () => {
        const token = await claudeAccessToken(session);
        if (!token || token === seen) return;
        seen = token;
        session.loginResumeError = undefined;
        await claudeTurnEnds(session);
        await admit(() => resumeTurnStoppedByLogin(session));
      })
      // This login is not looked at again, so status and --wait must not go
      // on promising a resume. A lost lease ends here too: the runner that
      // starts next checks again.
      .catch((error) => claudeTurnNotResumed(session, error));
  };
  await mkdir(session.configDir, { recursive: true });
  const watcher = watch(session.configDir, (_, name) => {
    if (name === CREDENTIALS_FILE) check();
  });
  watcher.unref();
  watcher.on("error", (error) => claudeTurnNotResumed(session, error));
  check();
}

async function claudeAccessToken(session: ClaudeCodeSession) {
  try {
    return JSON.parse(
      await readFile(join(session.configDir, CREDENTIALS_FILE), "utf8"),
    ).claudeAiOauth?.accessToken as string | undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Resolves once Claude is up and its last turn has ended. Claude can mark its
 * session record idle just before it writes the turn's last entry (TASK-270),
 * so the transcript must end with an answer too.
 */
async function claudeTurnEnds(session: ClaudeCodeSession) {
  const directories = [
    join(session.configDir, "sessions"),
    session.transcriptDirectory(),
  ];
  for (const directory of directories)
    await mkdir(directory, { recursive: true });
  await whenDirectoryShows(directories, async () => {
    if (!(await session.takesPrompts())) return undefined;
    const last = (await session.transcriptTail()).findLast(mainThreadMessage);
    return !last || last.type === "assistant" ? true : undefined;
  });
}

async function resumeTurnStoppedByLogin(session: ClaudeCodeSession) {
  const failure = await claudeLoginFailure(session);
  // Prompted, aborted or running again since: theirs, not ours.
  if (!failure?.newerLogin || failure.aborted) return;
  if (!(await session.takesPrompts())) return;
  await session.input(CLAUDE_LOGIN_RESUME_PROMPT, undefined, "reject");
  log(session, "info", "claude_turn_resumed_after_login", {
    failedAt: failure.at,
  });
}

/** Says so in the log, in status and to a waiting `adm prompt --wait`. */
function claudeTurnNotResumed(session: ClaudeCodeSession, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  session.loginResumeError = message.slice(0, 1000);
  log(session, "error", "claude_turn_not_resumed", { error: message });
  session.loginResumeEvents.emit("change");
}
