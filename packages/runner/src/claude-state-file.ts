// The runner's own small JSON files in a Claude workspace's state directory
// (ADM-180). They matter after a node loses power, so a write is synced before
// it replaces the old file, and a file damaged anyway counts as absent: the
// next write replaces it, and it never keeps an agent from its prompts.
import { open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

const reported = new Set<string>();

/** The file's value, or undefined when it is absent or damaged. */
export async function readStateFile<T extends object>(
  file: string,
): Promise<T | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object") return value as T;
  } catch {
    // reported below
  }
  if (!reported.has(file)) {
    reported.add(file);
    process.stderr.write(
      `${JSON.stringify({ level: "error", event: "claude_state_file_damaged", file, bytes: Buffer.byteLength(text) })}\n`,
    );
  }
  return undefined;
}

/** One writer at a time per file. */
export async function writeStateFile(file: string, value: object) {
  const handle = await open(`${file}.tmp`, "w");
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(`${file}.tmp`, file);
  // The new name too: without this a power loss can bring the old file back.
  const directory = await open(dirname(file), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
