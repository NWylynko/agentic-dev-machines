// Screenshots and files back from a workspace as MCP content blocks
// (TASK-245): Claude sees the picture or the file, not base64 text. The bytes
// go straight from `adm exec`'s stdout into the tool result, held only in
// this process (never in the 64 MiB sandbox, never on this server's disk),
// and a file over the cap is refused, never cut off.
import { extname } from "node:path";
import { spawnAdm } from "./adm.ts";
import { admRefusal } from "./commands.ts";

export const ATTACHMENT_LIMIT_BYTES = 4 * 1024 * 1024;
/** All attachments of one execute call together. */
export const ATTACHMENTS_TOTAL_LIMIT_BYTES = 8 * 1024 * 1024;
const ATTACHMENT_TIMEOUT_SECONDS = 120;

export type Attachment =
  | { type: "image"; data: string; mimeType: string }
  | {
      type: "resource";
      resource:
        | { uri: string; mimeType: string; text: string }
        | { uri: string; mimeType: string; blob: string };
    };

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const TEXT_TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".html": "text/html",
  ".css": "text/css",
  ".csv": "text/csv",
  ".json": "application/json",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".xml": "application/xml",
  ".svg": "image/svg+xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

const ATTACHMENT_LIMIT_MIB = ATTACHMENT_LIMIT_BYTES / 1024 / 1024;
const ATTACHMENTS_TOTAL_LIMIT_MIB = ATTACHMENTS_TOTAL_LIMIT_BYTES / 1024 / 1024;
const mebibytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** Exit codes of the in-Pod scripts below, so their refusals read clearly. */
const NOT_A_FILE = 64;
const TOO_LARGE = 65;

// Prints the file, or refuses before reading a byte when it is not a regular
// file or is over the cap (the size goes to stderr).
const READ_FILE = `f=$1; limit=$2
[ -f "$f" ] || exit ${NOT_A_FILE}
size=$(wc -c < "$f") || exit 1
[ "$size" -le "$limit" ] || { echo "$size" >&2; exit ${TOO_LARGE}; }
exec cat "$f"`;

// Takes the screenshot into the Pod's /tmp, prints it and removes it.
const SCREENSHOT = `p=$(mktemp /tmp/adm-mcp-screenshot-XXXXXX.png) || exit 1
trap 'rm -f "$p"' EXIT
node /opt/adm/browser.mjs "$1" --screenshot "$p" >&2 || exit
size=$(wc -c < "$p") || exit 1
[ "$size" -le "$2" ] || { echo "$size" >&2; exit ${TOO_LARGE}; }
cat "$p"`;

const isUtf8Text = (bytes: Buffer) => {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
};

/** A workspace name (adm's validate_name) or ID; never an option for adm. */
const WORKSPACE_SELECTOR = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export function attachmentGlobals(
  admBinary: string,
  admEnvironment: Record<string, string>,
  attachments: Attachment[],
) {
  let total = 0;
  const execInPod = async (
    name: string,
    script: string,
    args: string[],
    signal: AbortSignal,
  ) => {
    const argv = ["exec", name, "--", "sh", "-c", script, "sh", ...args];
    // The same check adm() makes, so no global option reaches adm this way.
    const refusal = admRefusal(argv);
    if (refusal) throw new Error(refusal);
    return spawnAdm(
      admBinary,
      admEnvironment,
      argv,
      {
        timeoutSeconds: ATTACHMENT_TIMEOUT_SECONDS,
        stdoutLimitBytes: ATTACHMENT_LIMIT_BYTES + 1,
      },
      signal,
    );
  };
  const room = () =>
    Math.min(ATTACHMENT_LIMIT_BYTES, ATTACHMENTS_TOTAL_LIMIT_BYTES - total);
  const keep = (attachment: Attachment, bytes: number) => {
    total += bytes;
    attachments.push(attachment);
  };
  const failure = (
    what: string,
    result: Awaited<ReturnType<typeof execInPod>>,
  ) => {
    if (result.timedOut)
      return new Error(
        `${what} took longer than ${ATTACHMENT_TIMEOUT_SECONDS} seconds`,
      );
    // adm exec exits 1 for any remote failure and names the remote code last.
    const lines = result.stderr.trim().split("\n");
    const remote = /remote command exited with exit status: (\d+)/.exec(
      lines.at(-1) ?? "",
    );
    const code = remote ? Number(remote[1]) : undefined;
    const output = (remote ? lines.slice(0, -1) : lines).join("\n").trim();
    const size = Number(output.split("\n").at(-1));
    if (code === TOO_LARGE && Number.isFinite(size))
      return new Error(
        size > ATTACHMENT_LIMIT_BYTES
          ? `${what} is ${mebibytes(size)}; the external MCP returns files up to ${ATTACHMENT_LIMIT_MIB} MiB, so read it in parts with adm exec instead`
          : `${what} is ${mebibytes(size)}, more than the ${mebibytes(ATTACHMENTS_TOTAL_LIMIT_BYTES - total)} left of this call's ${ATTACHMENTS_TOTAL_LIMIT_MIB} MiB of attachments; attach it in another execute call`,
      );
    if (code === NOT_A_FILE)
      return new Error(`${what} is not a regular file in the workspace`);
    return new Error(
      `${what} failed: ${result.stderr.trim() || `adm exited with ${result.exitCode}`}`,
    );
  };
  const nameAndText = (name: unknown, text: unknown, label: string) => {
    if (typeof name !== "string" || !WORKSPACE_SELECTOR.test(name))
      throw new Error(
        `the first argument is the workspace name or ID (lowercase letters, digits and hyphens), not ${JSON.stringify(name)}`,
      );
    if (typeof text !== "string" || text === "")
      throw new Error(`the second argument is the ${label}`);
    return [name, text] as const;
  };
  return [
    {
      name: "screenshot",
      spread: true,
      signature:
        "(workspace: string, url: string): Promise<{ url: string; mimeType: string; bytes: number }>",
      description:
        "Opens url in the coding workspace's headless browser and attaches a PNG of the page to this call's result, so you see the picture. Returns its size, not the bytes.",
      execute: async (
        callArgs: unknown,
        { signal }: { signal: AbortSignal },
      ) => {
        const [name, url] = nameAndText(
          (callArgs as unknown[])[0],
          (callArgs as unknown[])[1],
          "URL",
        );
        const result = await execInPod(
          name,
          SCREENSHOT,
          [url, String(room())],
          signal,
        );
        if (result.exitCode !== 0)
          throw failure(`the screenshot of ${url}`, result);
        if (
          result.stdoutCut ||
          !result.stdout.subarray(0, 8).equals(PNG_SIGNATURE)
        )
          throw new Error(
            `the screenshot of ${url} did not come back as a PNG`,
          );
        keep(
          {
            type: "image",
            data: result.stdout.toString("base64"),
            mimeType: "image/png",
          },
          result.stdout.length,
        );
        return { url, mimeType: "image/png", bytes: result.stdout.length };
      },
    },
    {
      name: "attachFile",
      spread: true,
      signature:
        "(workspace: string, path: string): Promise<{ path: string; mimeType: string; bytes: number }>",
      description:
        "Attaches a file from the workspace to this call's result: an image (png, jpeg, gif, webp) as a picture, any other file as an MCP resource (text when it is UTF-8). Files over the cap are refused. Returns its size, not the bytes.",
      execute: async (
        callArgs: unknown,
        { signal }: { signal: AbortSignal },
      ) => {
        const [name, path] = nameAndText(
          (callArgs as unknown[])[0],
          (callArgs as unknown[])[1],
          "file path",
        );
        const result = await execInPod(
          name,
          READ_FILE,
          [path, String(room())],
          signal,
        );
        if (result.exitCode !== 0) throw failure(path, result);
        if (result.stdoutCut)
          throw new Error(
            `${path} grew past the cap while it was read; try again`,
          );
        const bytes = result.stdout;
        const extension = extname(path).toLowerCase();
        const image = IMAGE_TYPES[extension];
        if (image) {
          keep(
            { type: "image", data: bytes.toString("base64"), mimeType: image },
            bytes.length,
          );
          return { path, mimeType: image, bytes: bytes.length };
        }
        const uri = `adm://${encodeURIComponent(name)}${path.startsWith("/") ? "" : "/"}${path}`;
        const text = isUtf8Text(bytes);
        const mimeType =
          TEXT_TYPES[extension] ??
          (text ? "text/plain" : "application/octet-stream");
        keep(
          {
            type: "resource",
            resource: text
              ? { uri, mimeType, text: bytes.toString("utf8") }
              : { uri, mimeType, blob: bytes.toString("base64") },
          },
          bytes.length,
        );
        return { path, mimeType, bytes: bytes.length };
      },
    },
  ];
}
