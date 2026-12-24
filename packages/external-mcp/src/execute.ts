// The one tool, `execute({code})`: a sandboxed script that runs the real `adm`.
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  CodemodeSandbox,
  renderDeclarations,
  type CodemodeTool,
} from "@earendil-works/pi-codemode";
import {
  AdmRefused,
  DEFAULT_TIMEOUT_SECONDS,
  MAXIMUM_TIMEOUT_SECONDS,
  runAdm,
} from "./adm.ts";
import { type Attachment, attachmentGlobals } from "./attachments.ts";
import type { Log } from "./http.ts";

const SANDBOX_MEMORY_BYTES = 64 * 1024 * 1024;
/** A script may run several adm calls; each is bounded by its own timeout. */
const SCRIPT_TIMEOUT_MS = (MAXIMUM_TIMEOUT_SECONDS + 60) * 1000;

const admSignature =
  "(args: string[], options?: { stdin?: string; timeoutSeconds?: number }): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: true }>";

export const EXECUTE_DESCRIPTION_HEADER = `Run JavaScript that drives the ADM CLI (\`adm\`) of this installation, in its cluster. The code is the body of an async function: use await and return a value. The main capability is adm(args, options): it runs the real adm binary with the argument array (no shell), with no TTY and no stdin unless options.stdin is given, and returns {exitCode, stdout, stderr}. A non-zero exit is returned, not thrown, so read stderr for the CLI's own error. Calls time out after options.timeoutSeconds (default ${DEFAULT_TIMEOUT_SECONDS}, at most ${MAXIMUM_TIMEOUT_SECONDS}) and are killed, with timedOut: true. Learn a command with adm help <command>, for example adm(["help", "create"]), and prefer --json where a command has it. Interactive commands (attach, port, claude, an interactive shell) and client-machine commands (setup, update, herdr, ...) are refused with the reason. To see a page or a file, call screenshot(workspace, url) or attachFile(workspace, path): the PNG or file is attached to this call's result as MCP content (up to 4 MiB each, 8 MiB per call; bigger files are refused) and the call returns only its size, so don't print or base64 files through adm exec. There is no fetch, process, require or timer. Example: return JSON.parse((await adm(["list", "--json"])).stdout).map(w => w.name)`;

export function createExecuteTool(options: {
  admBinary: string;
  admEnvironment: Record<string, string>;
  log: Log;
}) {
  const { log } = options;
  const admGlobal = (clientId: string): CodemodeTool => ({
    name: "adm",
    spread: true,
    signature: admSignature,
    description:
      "Runs adm with this argument array and returns its exit code and output.",
    execute: async (callArgs, { signal }) => {
      const [args, admOptions] = callArgs as [unknown, unknown];
      const started = Date.now();
      try {
        const result = await runAdm(
          options.admBinary,
          options.admEnvironment,
          args,
          admOptions,
          signal,
        );
        log({
          event: "adm",
          clientId,
          args,
          exitCode: result.exitCode,
          timedOut: result.timedOut ?? false,
          durationMs: Date.now() - started,
        });
        return result;
      } catch (error) {
        log({
          event: "adm",
          clientId,
          args,
          refused: error instanceof AdmRefused,
          error: (error as Error).message,
        });
        throw error;
      }
    },
  });
  const globals = (clientId: string, attachments: Attachment[]) => [
    admGlobal(clientId),
    ...(attachmentGlobals(
      options.admBinary,
      options.admEnvironment,
      attachments,
    ) as CodemodeTool[]),
  ];
  const executeDescription = `${EXECUTE_DESCRIPTION_HEADER}\n\n${renderDeclarations(
    { globals: globals("", []) },
  )}`;

  const execute = async (
    clientId: string,
    code: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> => {
    if (typeof code !== "string" || code.trim() === "")
      return {
        isError: true,
        content: [
          { type: "text", text: "execute needs code: a string of JavaScript" },
        ],
      };
    log({ event: "execute", clientId, code });
    const attachments: Attachment[] = [];
    const sandbox = new CodemodeSandbox({
      globals: globals(clientId, attachments),
      memoryLimitBytes: SANDBOX_MEMORY_BYTES,
      timeoutMs: SCRIPT_TIMEOUT_MS,
    });
    try {
      const result = await sandbox.execute(code, { signal });
      const output = result.output.map((item) =>
        item.type === "text"
          ? { type: "text" as const, text: item.text }
          : {
              type: "image" as const,
              data: item.data,
              mimeType: item.mimeType,
            },
      );
      if (!result.ok) {
        log({
          event: "execute_failed",
          clientId,
          kind: result.error.kind,
          message: result.error.message,
        });
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `${result.error.kind === "script" ? (result.error.name ?? "Error") : result.error.kind}: ${result.error.message}`,
            },
            ...output,
            ...attachments,
          ],
        };
      }
      return {
        content: [
          ...output,
          ...attachments,
          {
            type: "text",
            text:
              result.value === undefined
                ? "undefined"
                : JSON.stringify(result.value, null, 2),
          },
        ],
        structuredContent: { value: result.value ?? null },
      };
    } finally {
      await sandbox.close();
    }
  };

  return { description: executeDescription, execute };
}

export type ExecuteTool = ReturnType<typeof createExecuteTool>;
