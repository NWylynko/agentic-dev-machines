// An agent hears about disk only when it can act on it inside its own
// workspace (TASK-87): its replicated work volume (~, agent history, /repos
// edits) or its scratch disk (caches, node_modules) at 90% or more. The
// section is there only while that is true and names the biggest folders.
// Node disk, Longhorn and image cleanup are the operator's (`adm doctor`).
import { execFile } from "node:child_process";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { defineExtension } from "@earendil-works/pi-durable";

const execute = promisify(execFile);
const NEARLY_FULL_PERCENT = 90;

const size = (kib: number) =>
  kib >= 1 << 20
    ? `${(kib / (1 << 20)).toFixed(1)}Gi`
    : `${(kib / 1024).toFixed(1)}Mi`;

/** Used and total KiB of the filesystem holding `path`. */
async function usage(path: string) {
  const { stdout } = await execute("df", ["-Pk", path]);
  const [, total, used] = stdout.trim().split("\n").at(-1)!.split(/\s+/);
  return { total: Number(total), used: Number(used) };
}

/** The largest entries under the given folders, as "name 1.2Gi". */
async function largest(folders: string[], count = 3) {
  const { stdout } = await execute(
    "sh",
    [
      "-c",
      'for d in "$@"; do for e in "$d"/* "$d"/.[!.]*; do [ -e "$e" ] && du -xsk -- "$e"; done; done; true',
      "sh",
      ...folders,
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  ).catch(() => ({ stdout: "" }));
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [kib, path] = line.split("\t");
      return { kib: Number(kib), name: basename(path) };
    })
    .sort((a, b) => b.kib - a.kib)
    .slice(0, count)
    .map(({ name, kib }) => `${name} ${size(kib)}`)
    .join(", ");
}

/**
 * The note while a disk is nearly full, else undefined: one source for Pi's
 * prompt section and Claude Code's per-turn hook (TASK-314, `/notes`).
 */
export function diskFullNote(
  workVolume = process.env.ADM_WORK_VOLUME ?? "/workspace",
  scratch = process.env.ADM_SCRATCH ?? "/var/lib/adm-scratch",
) {
  // du runs only while a disk is nearly full, and again only when its use
  // moved by a percent, so a full disk does not cost a du per request.
  const shown = new Map<string, { bucket: number; text: string }>();
  const check = async (
    key: string,
    path: string,
    describe: (percent: number, used: string, total: string) => Promise<string>,
  ) => {
    const { total, used } = await usage(path).catch(() => ({
      total: 0,
      used: 0,
    }));
    const percent = total ? Math.floor((used * 100) / total) : 0;
    if (percent < NEARLY_FULL_PERCENT) {
      shown.delete(key);
      return undefined;
    }
    const previous = shown.get(key);
    if (previous?.bucket === percent) return previous.text;
    const text = await describe(percent, size(used), size(total));
    if (!previous) console.error(`adm workspace disk ${key} ${percent}% full`);
    shown.set(key, { bucket: percent, text });
    return text;
  };
  const render = async () => {
    const notes = [
      await check("work", workVolume, async (percent, used, total) => {
        const biggest = await largest([join(workVolume, "home")]);
        return `This workspace's volume is ${percent}% full (${used} of ${total}): it holds ~, agent history and your /repos edits.${biggest ? ` Largest in ~: ${biggest}.` : ""} Delete what you no longer need there; caches and node_modules are already on the scratch disk. If the work needs more room, ask the operator for a larger --storage-size.`;
      }),
      await check("scratch", scratch, async (percent, used, total) => {
        const biggest = await largest([
          join(scratch, "cache"),
          join(scratch, "ignored"),
        ]);
        return `This workspace's scratch disk is ${percent}% full (${used} of ${total}): caches and node_modules, which can all be rebuilt.${biggest ? ` Largest: ${biggest}.` : ""} Clear caches (npm cache clean --force, pnpm store prune, go clean -cache -modcache) or delete node_modules you no longer need.`;
      }),
    ].filter(Boolean);
    return notes.length ? notes.join("\n") : undefined;
  };
  return render;
}

export function diskFullExtension(workVolume?: string, scratch?: string) {
  return defineExtension({
    name: "disk-full",
    sections: [{ key: "disk-full", render: diskFullNote(workVolume, scratch) }],
  });
}
