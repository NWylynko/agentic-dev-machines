#!/usr/bin/env node
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { DurableInteractiveRuntime } from "./native-runtime.ts";
import { WorkspaceConnection } from "./workspace-connection.ts";
async function runTerminal() {
  const args = process.argv.slice(2);
  let url = "http://127.0.0.1:7432",
    workspaceId = "",
    tokenFile: string | undefined,
    identityFile: string | undefined,
    adminExecutable: string | undefined,
    adminArgs: string[] = [],
    diagnostics = false,
    newConversation = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--help" || args[i] === "-h") {
      console.log(
        "adm terminal --url URL --workspace ID [--identity-file PATH] [--admin-executable PATH --admin-args-json JSON] [--diagnostics] [--new]\n--new starts a fresh conversation first; the earlier one stays in /resume.\nCtrl+C detaches. Agents keep running. Ctrl+R reconnects. /new starts a new chat, /resume returns to an earlier one.",
      );
      return;
    }
    if (args[i] === "--diagnostics") {
      diagnostics = true;
      continue;
    }
    if (args[i] === "--new") {
      newConversation = true;
      continue;
    }
    if (
      args[i] === "--url" ||
      args[i] === "--workspace" ||
      args[i] === "--token-file" ||
      args[i] === "--identity-file" ||
      args[i] === "--admin-executable" ||
      args[i] === "--admin-args-json"
    ) {
      const value = args[++i];
      if (!value || value.startsWith("--"))
        throw new Error(`Missing value for ${args[i - 1]}`);
      if (args[i - 1] === "--url") url = value;
      else if (args[i - 1] === "--workspace") workspaceId = value;
      else if (args[i - 1] === "--token-file") tokenFile = value;
      else if (args[i - 1] === "--identity-file") identityFile = value;
      else if (args[i - 1] === "--admin-executable") adminExecutable = value;
      else {
        const parsed: unknown = JSON.parse(value);
        if (
          !Array.isArray(parsed) ||
          parsed.some((entry) => typeof entry !== "string")
        )
          throw new Error("--admin-args-json must be a JSON array of strings");
        adminArgs = parsed;
      }
      continue;
    }
    throw new Error(`Unknown argument: ${args[i]}`);
  }
  if (!workspaceId) throw new Error("--workspace ID is required");
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("Attachment requires an interactive terminal");
  const connection = new WorkspaceConnection({
    url,
    workspaceId,
    tokenFile,
    identityFile,
    ...(adminExecutable
      ? { adminCommand: { executable: adminExecutable, args: adminArgs } }
      : {}),
    diagnostics,
  });
  const remote = new DurableInteractiveRuntime(connection);
  try {
    // The runner's /new, as Pi's /new does it: refused (WORKSPACE_BUSY) while
    // the agent works, and that refusal ends the attach. Done before the
    // stream opens, so it opens on the fresh conversation.
    if (newConversation) await connection.request("/new", {});
    await connection.connect();
    await remote.initialize();
    const mode = new InteractiveMode(remote, {
      terminal: new ProcessTerminal(),
    });
    // Pi renders the session's records in init(); live changes follow it.
    await mode.init();
    remote.rendered();
    await mode.run();
  } finally {
    await remote.dispose();
    connection.close();
    process.stdin.pause();
  }
}
runTerminal().catch((error) => {
  console.error(
    `adm terminal: ${error instanceof Error ? error.message : error}`,
  );
  process.exitCode = 1;
});
