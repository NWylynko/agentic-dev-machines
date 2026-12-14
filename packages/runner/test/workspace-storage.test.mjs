// Only ~ and /workspace are on the workspace volume; the rest of the container
// filesystem resets when the container restarts (an OOM kill wiped an agent's
// ~/clubhouse-promo before ~ was persisted, 2026-11-29). Pod coding agents are
// told where to keep work that is not a /repos checkout, since /repos refuses
// new top-level folders.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";
import {
  WORKSPACE_DOCKER_STORAGE_NOTE,
  WORKSPACE_STORAGE_NOTE,
} from "../src/workspace-storage.ts";
import { IGNORED_FILES_NOTE } from "../src/ignored-files.ts";

const systemPrompt = async (runner) => {
  await runner.request("/input", "POST", {
    message: "/faux-inspect-system-prompt",
    requestId: "inspect",
  });
  return (
    await runner.event(
      (event) =>
        event.kind === "assistant" && event.data.text.includes("sections"),
    )
  ).data.text;
};

test(
  "every Pod coding agent is told to keep non-repository work under ~; /repos agents are told /repos takes no new folders",
  { timeout: 60000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.withRepos?.stop();
      await holder.plain?.stop();
      await holder.bot?.stop();
      await holder.lifecycle?.close();
      holder.authority?.close();
      if (holder.directory) await rm(holder.directory, { recursive: true });
    });
    holder.directory = await mkdtemp(join(tmpdir(), "adm-workspace-storage-"));
    holder.authority = createServer((request, response) =>
      response.writeHead(404, { "content-type": "application/json" }).end("{}"),
    ).listen(0, "127.0.0.1");
    await once(holder.authority, "listening");
    holder.lifecycle = await startPodLifecycle({
      authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
    });
    holder.withRepos = await startPodRunner(
      holder.directory,
      holder.lifecycle,
      {
        id: "with-repos",
        name: "with repos",
        role: "coding",
        repositories: true,
      },
    );
    holder.plain = await startPodRunner(holder.directory, holder.lifecycle, {
      id: "plain",
      name: "plain",
      role: "coding",
    });
    holder.bot = await startPodRunner(holder.directory, holder.lifecycle, {
      id: "bot",
      name: "bot",
      role: "bot",
    });
    const withRepos = await systemPrompt(holder.withRepos);
    const plain = await systemPrompt(holder.plain);
    const bot = await systemPrompt(holder.bot);
    for (const prompt of [withRepos, plain, bot]) {
      assert.match(prompt, /own folder under ~/);
      assert.match(
        prompt,
        /reset whenever this workspace's container restarts/,
      );
      // TASK-87: one rule, ~ and /repos are safe; caches can reset.
      assert.match(prompt, /Caches .* are on a scratch disk/);
    }
    // Only coding workspaces have Docker, so only they hear about its reset.
    for (const prompt of [withRepos, plain])
      assert.ok(prompt.includes(WORKSPACE_DOCKER_STORAGE_NOTE));
    assert.ok(!bot.includes("Docker"), bot);
    assert.match(
      withRepos,
      /\/repos only holds checkouts of registered repositories/,
    );
    assert.doesNotMatch(plain, /\/repos only holds/);
  },
);

test("Claude Code gets the same storage note as Pi agents", async () => {
  const launcher = await readFile(
    new URL("../../../image/adm-claude", import.meta.url),
    "utf8",
  );
  assert.ok(
    launcher.includes(WORKSPACE_STORAGE_NOTE),
    "image/adm-claude's storage note differs from packages/runner/src/workspace-storage.ts",
  );
  assert.ok(launcher.includes(WORKSPACE_DOCKER_STORAGE_NOTE));
  assert.ok(launcher.includes(IGNORED_FILES_NOTE));
});
