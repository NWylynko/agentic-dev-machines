// Only ~ and /workspace are on the workspace volume; everything else in the
// container resets when it restarts. Pod coding agents are told where to keep
// work that is not a /repos checkout. image/adm-claude tells Claude Code the
// same (test/workspace-storage.test.mjs keeps the text identical).
import { defineExtension } from "@earendil-works/pi-durable";

export const WORKSPACE_STORAGE_NOTE =
  "Your home directory (~) is on this workspace's volume: it survives crashes, restarts and moves to another node. The rest of this machine's filesystem outside ~ and /workspace (/tmp, /usr, /opt, anything installed with apt or sudo) is reset whenever this workspace's container restarts. Put work that is not in a repository checkout in its own folder under ~ (for example ~/promo-video), and install tools you want to keep under ~/.local.";

export const workspaceStorageExtension = defineExtension({
  name: "workspace-storage",
  sections: [
    { key: "workspace-storage", render: () => WORKSPACE_STORAGE_NOTE },
  ],
});
