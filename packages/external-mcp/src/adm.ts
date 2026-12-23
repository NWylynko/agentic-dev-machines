// Runs the real `adm` binary for a script's adm(...) call (TASK-238): the
// argument array as given (no shell), no TTY, stdin only what the script
// passed, its own process group so a timeout kills everything it started
// (kubectl port-forwards, execs), and capped output.
import { spawn } from "node:child_process";
import { admRefusal } from "./commands.ts";

export const DEFAULT_TIMEOUT_SECONDS = 120;
export const MAXIMUM_TIMEOUT_SECONDS = 900;
/** Per stream; Claude reads the result, so a runaway log must not flood it. */
export const OUTPUT_LIMIT_BYTES = 256 * 1024;

/**
 * The environment adm runs with: only what points it at the cluster it runs
 * in (in-cluster kubeconfig, private state in the container's /tmp, the
 * release's VERSION and images). Nothing else from the server leaks in, so
 * the CLI never sees the server's lifecycle token file or a lifecycle URL.
 */
const ADM_ENVIRONMENT = [
  "PATH",
  "HOME",
  "LANG",
  "TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "ADM_STATE_DIR",
  "ADM_PROJECT_DIR",
  "ADM_LIFECYCLE_NAMESPACE",
  "KUBECONFIG",
];

export type AdmOptions = { stdin?: string; timeoutSeconds?: number };
export type AdmResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: true;
};

export class AdmRefused extends Error {}

export function admEnvironment(source: NodeJS.ProcessEnv) {
  const environment: Record<string, string> = {};
  for (const name of ADM_ENVIRONMENT)
    if (source[name] !== undefined) environment[name] = source[name]!;
  return environment;
}

function validate(args: unknown, options: unknown) {
  if (
    !Array.isArray(args) ||
    !args.every((argument) => typeof argument === "string")
  )
    throw new AdmRefused(
      'adm takes an array of strings, for example adm(["list", "--json"])',
    );
  const { stdin, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = (options ??
    {}) as AdmOptions;
  if (stdin !== undefined && typeof stdin !== "string")
    throw new AdmRefused("options.stdin must be a string");
  if (
    typeof timeoutSeconds !== "number" ||
    !(timeoutSeconds > 0 && timeoutSeconds <= MAXIMUM_TIMEOUT_SECONDS)
  )
    throw new AdmRefused(
      `options.timeoutSeconds must be a number of seconds above 0 and at most ${MAXIMUM_TIMEOUT_SECONDS}`,
    );
  const refusal = admRefusal(args);
  if (refusal) throw new AdmRefused(refusal);
  return {
    args: withPromptWaitTimeout(args as string[], timeoutSeconds),
    stdin,
    timeoutSeconds,
  };
}

/** Seconds `adm prompt --wait` leaves for adm's own setup and output. */
const PROMPT_WAIT_MARGIN_SECONDS = 15;

/**
 * `adm prompt --wait` without `--timeout` waits up to 10 minutes, past this
 * call's own limit, which would kill it with no answer (TASK-244). Give it a
 * `--timeout` inside the limit, so a long turn ends as "still running".
 */
function withPromptWaitTimeout(args: string[], timeoutSeconds: number) {
  const end = args.includes("--") ? args.indexOf("--") : args.length;
  const options = args.slice(0, end);
  if (
    options[0] !== "prompt" ||
    !options.includes("--wait") ||
    options.some(
      (argument) => argument === "--timeout" || argument.startsWith("--timeout="),
    )
  )
    return args;
  const seconds = Math.max(
    1,
    Math.floor(timeoutSeconds) - PROMPT_WAIT_MARGIN_SECONDS,
  );
  return [...options, "--timeout", `${seconds}s`, ...args.slice(end)];
}

function collector(limit: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  let cut = false;
  return {
    add(chunk: Buffer) {
      const room = limit - bytes;
      if (room <= 0) {
        cut = true;
        return;
      }
      if (chunk.length > room) cut = true;
      const kept = chunk.subarray(0, room);
      chunks.push(kept);
      bytes += kept.length;
    },
    bytes: () => Buffer.concat(chunks),
    cut: () => cut,
  };
}

const capped = (stream: string, output: ReturnType<typeof collector>) => {
  const text = output.bytes().toString("utf8");
  return output.cut()
    ? `${text}\n[adm external MCP: ${stream} cut at ${OUTPUT_LIMIT_BYTES} bytes]`
    : text;
};

export type RawAdmResult = {
  exitCode: number | null;
  stdout: Buffer;
  /** stdout went past `stdoutLimitBytes`; `stdout` holds only the first part. */
  stdoutCut: boolean;
  stderr: string;
  timedOut?: true;
};

/**
 * Spawns adm with already-checked arguments: its own process group, killed
 * at the deadline or on abort, stdout kept as bytes up to `stdoutLimitBytes`.
 */
export function spawnAdm(
  binary: string,
  environment: Record<string, string>,
  args: string[],
  {
    stdin,
    timeoutSeconds,
    stdoutLimitBytes = OUTPUT_LIMIT_BYTES,
  }: { stdin?: string; timeoutSeconds: number; stdoutLimitBytes?: number },
  signal?: AbortSignal,
): Promise<RawAdmResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const stdout = collector(stdoutLimitBytes);
    const stderr = collector(OUTPUT_LIMIT_BYTES);
    child.stdout.on("data", stdout.add);
    child.stderr.on("data", stderr.add);
    // A command that exits without reading its stdin closes the pipe.
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
    let timedOut = false;
    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    };
    const deadline = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutSeconds * 1000);
    const abort = () => killGroup();
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", (error) => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    // Whatever adm left running (a port-forward) goes with it, so its pipes
    // close and the result is not held until the deadline.
    child.on("exit", killGroup);
    child.on("close", (code) => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      const result: RawAdmResult = {
        exitCode: timedOut ? null : code,
        stdout: stdout.bytes(),
        stdoutCut: stdout.cut(),
        stderr: capped("stderr", stderr),
      };
      if (timedOut) {
        result.timedOut = true;
        result.stderr += `\n[adm external MCP: killed after ${timeoutSeconds} seconds (options.timeoutSeconds)]`;
      }
      resolve(result);
    });
  });
}

/** Runs adm; a non-zero exit is a result, not an error. */
export async function runAdm(
  binary: string,
  environment: Record<string, string>,
  rawArgs: unknown,
  rawOptions: unknown,
  signal?: AbortSignal,
): Promise<AdmResult> {
  const { args, stdin, timeoutSeconds } = validate(rawArgs, rawOptions);
  const raw = await spawnAdm(
    binary,
    environment,
    args,
    { stdin, timeoutSeconds },
    signal,
  );
  const stdout = raw.stdout.toString("utf8");
  return {
    exitCode: raw.exitCode,
    stdout: raw.stdoutCut
      ? `${stdout}\n[adm external MCP: stdout cut at ${OUTPUT_LIMIT_BYTES} bytes]`
      : stdout,
    stderr: raw.stderr,
    ...(raw.timedOut ? { timedOut: true as const } : {}),
  };
}
