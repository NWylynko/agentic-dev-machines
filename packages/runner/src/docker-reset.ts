// Docker's state (images, containers, volumes and any database in them) lives
// on the engine Pod's scratch disk (TASK-87), so it is gone whenever that Pod
// is replaced: a move to another node, `adm update-workspace`. A coding
// agent is told once, in its own terms, so "No such container" makes sense.
//
// The engine's ID lives in its data root, so a new data root is a new ID. The
// last ID seen is kept beside the socket on the work volume. The socket is
// recreated whenever dockerd starts, so `docker info` runs only when it
// changed, not before every request. The notice stays the same text while it
// is true, so the system prompt stays cacheable.
import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { defineExtension } from "@earendil-works/pi-durable";

const execute = promisify(execFile);

type EngineRecord = { id: string; resetAt?: string };

export const dockerResetNotice = (resetAt: string) =>
  `Docker was reset at ${resetAt}: containers, images and volumes (and any database in them) from before then are gone, because this workspace started on a fresh machine. Re-pull images and re-seed databases you need.`;

/**
 * The notice once Docker was reset, else undefined: one source for Pi's
 * prompt section and Claude Code's per-turn hook (TASK-314, `/notes`).
 */
export function dockerResetNote(dockerHost: string) {
  const socket = dockerHost.replace(/^unix:\/\//, "");
  const recordFile = join(dirname(socket), "engine.json");
  let checkedSocket: string | undefined;
  const readRecord = async (): Promise<EngineRecord | undefined> => {
    try {
      return JSON.parse(await readFile(recordFile, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const render = async () => {
    const record = await readRecord();
    const shown = record?.resetAt
      ? dockerResetNotice(record.resetAt)
      : undefined;
    let socketIdentity: string;
    try {
      const { ino, mtimeMs } = await stat(socket);
      socketIdentity = `${ino}:${mtimeMs}`;
    } catch {
      return shown; // The engine is not up: no claim either way.
    }
    if (socketIdentity === checkedSocket) return shown;
    let id: string;
    try {
      id = (
        await execute("docker", ["info", "--format", "{{.ID}}"], {
          env: { ...process.env, DOCKER_HOST: dockerHost },
        })
      ).stdout.trim();
    } catch {
      return shown; // Socket there, engine still starting.
    }
    checkedSocket = socketIdentity;
    if (!id || id === record?.id) return shown;
    // A workspace's first engine is not a reset.
    const next: EngineRecord = record
      ? { id, resetAt: new Date().toISOString() }
      : { id };
    await writeFile(recordFile, JSON.stringify(next));
    if (record)
      console.error(`adm docker engine replaced: ${record.id} -> ${id}`);
    return next.resetAt ? dockerResetNotice(next.resetAt) : undefined;
  };
  return render;
}

export function dockerResetExtension(dockerHost: string) {
  return defineExtension({
    name: "docker-reset",
    sections: [{ key: "docker-reset", render: dockerResetNote(dockerHost) }],
  });
}
