// The screen of the fake agy (ADM-406): what fake-agy.mjs runs without `acp`, in
// a terminal. Like real agy 1.6.6 it names a conversation only once it has a
// prompt, runs the title command of --settings with its state on stdin at every
// change, and exits 0 on SIGTERM. Each line typed is a prompt, except:
//   /new            a new conversation, with no name yet
//   /quit, /crash   exit with 0, or with 3 and a message
//   hold            run a tool until SIGUSR1
//   ask             ask a question, and wait
//   garble, forget  leave a state file that can't be read, or none
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

export function runScreen({ args, store, record, readSession, writeSession }) {
  const option = (name) =>
    args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const { title, trustedWorkspaces } = JSON.parse(option("--settings") ?? "{}");
  const home = (file) => {
    const path = join(process.env.HOME, ".gemini", file);
    return existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8"))
      : undefined;
  };
  let conversation = option("--conversation") ?? "";
  if (conversation && !readSession(conversation)) {
    console.log(`conversation ${conversation} not found`);
    process.exit(4);
  }
  record({
    event: "screen",
    pid: process.pid,
    args,
    cwd: process.cwd(),
    trustedWorkspaces,
    mcp: home("config/mcp_config.json"),
    onboarding: home("antigravity-cli/cache/onboarding.json"),
    env: Object.fromEntries(
      ["HTTPS_PROXY", "ADM_AGY_GATEWAY_URL", "ADM_AGY_GATEWAY_TOKEN_FILE"].map(
        (name) => [name, process.env[name]],
      ),
    ),
  });

  const show = (agent_state) => {
    if (title)
      spawnSync("sh", ["-c", title.command], {
        input: JSON.stringify({ conversation_id: conversation, agent_state }),
      });
    record({ event: "screen_state", pid: process.pid, agent_state });
  };
  const say = (text, reply) => {
    if (!conversation) {
      conversation = randomUUID();
      writeSession(conversation, {
        cwd: process.cwd(),
        modelId: option("--model"),
        updates: [],
      });
    }
    const session = readSession(conversation);
    const messageId = `screen-${session.updates.length}`;
    session.updates.push(
      {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        messageId: `${messageId}-user`,
      },
      ...(reply
        ? [
            {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: reply },
              messageId,
            },
          ]
        : []),
    );
    writeSession(conversation, session);
  };

  show("authenticating");
  console.log("fake agy screen");
  show("idle");
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGUSR1", () => show("idle"));
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    record({ event: "typed", line });
    if (line === "/quit") process.exit(0);
    if (line === "/crash") {
      console.log("fatal: the fake screen crashed");
      process.exit(3);
    }
    if (line === "/new") {
      conversation = "";
      return show("idle");
    }
    if (line === "garble" || line === "forget") {
      const directory = title.command.match(/title '([^']+)'/)[1];
      const file = join(directory, "state.json");
      if (line === "garble") writeFileSync(file, '{"agent_st');
      else rmSync(file);
      return record({ event: line });
    }
    say(line, ["hold", "ask"].includes(line) ? undefined : `screen: ${line}`);
    show("working");
    // Real agy says tool_use for a question too; only its last line tells.
    if (line === "ask")
      console.log("Question 1/1: A or B?\n  A\n  B\n ⚑ 1 needs you");
    show(["hold", "ask"].includes(line) ? "tool_use" : "idle");
  });
  return new Promise(() => {}); // until it exits
}
