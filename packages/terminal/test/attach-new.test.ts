// TASK-108: `adm attach NAME --new` opens straight into a fresh conversation,
// the earlier one stays reachable through /resume, and the attach footer
// names /new and /resume.
import "../../runner/test/host-environment.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  attachThroughProxy,
  fauxPrompt,
  startWorkspace,
  visibleText,
} from "./attach-harness.ts";
import { TERMINAL_TEST_TIMEOUT_MS } from "./wait-budget.ts";

const chatHint = (text: string) =>
  visibleText(text).includes("/new new chat · /resume earlier chats");

test(
  "attach --new opens a fresh conversation, and /resume returns to the earlier one with its history",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    const workspace = await startWorkspace(t, "attach-new");
    const first = await workspace.attach();
    await first.waitScreen("the /new and /resume hint", chatHint);
    await first.submit(fauxPrompt({ answer: "Answer in the first chat" }));
    await first.settledReply("Answer in the first chat");
    assert.equal(await first.detach(), 0);

    const fresh = await workspace.attach({ terminalArgs: ["--new"] });
    const opened = await fresh.waitScreen(
      "the fresh conversation with the /new and /resume hint",
      chatHint,
    );
    assert.ok(!opened.includes("Answer in the first chat"), opened);
    const branches = await (
      await fetch(`${workspace.runnerUrl}/v1/workspaces/attach-new/branches`)
    ).json();
    const current = branches.branches.find(
      (branch: { conversationId: number }) =>
        branch.conversationId === branches.activeConversationId,
    );
    assert.equal(branches.branches.length, 2, JSON.stringify(branches));
    assert.equal(
      current?.sessionInfo?.messageCount,
      0,
      JSON.stringify(branches),
    );

    await fresh.submit("/resume");
    await fresh.waitScreen("the earlier conversation's first message", (text) =>
      text.includes('"answer":"Answer\\u0020in'),
    );
    // The selector lists the newest first; the earlier conversation is next.
    fresh.child.stdin!.write("\x1b[B");
    fresh.child.stdin!.write("\r");
    await fresh.settledReply("Answer in the first chat");
  },
);

test(
  "attach --new on a busy workspace fails with the runner's reason instead of attaching to the old chat",
  { timeout: TERMINAL_TEST_TIMEOUT_MS },
  async (t) => {
    const first = await attachThroughProxy(t, "attach-new-busy");
    const tool = await first.blockingTool();
    await first.submit(
      fauxPrompt({
        calls: [{ tool: "bash", args: { command: tool.command } }],
        answer: "Finished the busy run",
      }),
    );
    await tool.started;
    const refused = await first.attach({ terminalArgs: ["--new"] });
    const code = await refused.exit;
    const screen = visibleText(await refused.screen());
    assert.notEqual(code, 0, screen);
    assert.match(
      screen,
      /adm terminal: Wait for active workspace work to finish before changing the conversation/,
    );
    await tool.release("done");
    await first.settledReply("Finished the busy run");
  },
);
