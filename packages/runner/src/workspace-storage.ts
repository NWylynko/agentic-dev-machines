// Only ~ and /workspace are on the replicated workspace volume; caches and
// Docker state are on the Pod's scratch disk (TASK-87); everything else in the
// container resets when it restarts. Pod agents are told the one rule: ~ and
// /repos are safe, Docker and caches can reset. image/adm-claude tells Claude
// Code the same (test/workspace-storage.test.mjs keeps the text identical).
import { defineExtension } from "@earendil-works/pi-durable";

export const WORKSPACE_STORAGE_NOTE =
  "Your home directory (~) and your work in /repos are on this workspace's volume: they survive crashes, restarts and moves to another node, including tools you install under ~ (~/.local, Node versions from fnm). Caches (package downloads, build caches, node_modules) are on a scratch disk that is wiped whenever this workspace restarts on a new Pod (an update or a move to another machine), so keep setup reproducible (lockfiles). The rest of this machine's filesystem outside ~ and /workspace (/tmp, /usr, /opt, anything installed with apt or sudo) is reset whenever this workspace's container restarts. Put work that is not in a repository checkout in its own folder under ~ (for example ~/promo-video).";

// Coding workspaces only: bots have no Docker.
export const WORKSPACE_DOCKER_STORAGE_NOTE =
  "Docker's state (containers, images, volumes and any database in them) is on its own scratch disk: it survives updates but is wiped when this workspace moves to another machine, so keep databases seeded from scripts.";

export const workspaceStorageExtension = (role: string) =>
  defineExtension({
    name: "workspace-storage",
    sections: [
      {
        key: "workspace-storage",
        render: () =>
          role === "coding"
            ? `${WORKSPACE_STORAGE_NOTE} ${WORKSPACE_DOCKER_STORAGE_NOTE}`
            : WORKSPACE_STORAGE_NOTE,
      },
    ],
  });
