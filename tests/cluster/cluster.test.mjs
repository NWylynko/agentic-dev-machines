// End-to-end tests on the throwaway CI cluster brought up by tests/cluster/up.sh:
// real k3s, Longhorn, lifecycle, images and Pods, driven only through `adm`
// and kubectl the way a person would. GitHub and Anthropic are the fakes in
// outside-services.mjs. Run: node --test tests/cluster/cluster.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const admBin = process.env.ADM_BIN ?? join(homedir(), ".local/bin/adm");
const adm = async (...args) => {
  try {
    return (await run(admBin, args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
  } catch (error) {
    throw new Error(`adm ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? error.message}`);
  }
};
const kubectl = async (...args) =>
  (await run("kubectl", args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
const inWorkspace = (name, script) => adm("exec", name, "--", "sh", "-c", script);
const namespaceOf = async (name) =>
  (await adm("inspect", name)).match(/^ {2}Namespace: (\S+)/m)[1];

// Pod start helpers run in the background once the runner holds its lease,
// so their result is read with a deadline rather than at a fixed moment.
async function eventually(what, check, ms = 120_000) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`${what} within ${ms / 1000} s: ${last?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function restartPod(name) {
  const namespace = await namespaceOf(name);
  const before = (await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "name"))
    .split("\n")
    .filter((pod) => pod.includes("/workspace-"));
  await kubectl("-n", namespace, "delete", ...before, "--wait=true");
  await kubectl("-n", namespace, "rollout", "status", "deploy/workspace", "--timeout=300s");
}

const author = (name) =>
  inWorkspace(name, "printf '%s <%s>' \"$(git config --get user.name)\" \"$(git config --get user.email)\"");
const CI_AUTHOR = "ADM CI <424242+adm-ci@users.noreply.github.com>";
const small = ["--no-attach", "--no-repositories", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi"];

test("a new coding workspace commits as the cluster's GitHub account, and again after its Pod restarts", async () => {
  await adm("create", "ci-git-author", ...small);
  await eventually("git author on first start", async () => assert.equal(await author("ci-git-author"), CI_AUTHOR));
  await inWorkspace("ci-git-author", "rm /workspace/.adm/gitconfig");
  await restartPod("ci-git-author");
  await eventually("git author after a restart", async () => assert.equal(await author("ci-git-author"), CI_AUTHOR));
});

test("Claude Code comes back by itself after its workspace Pod restarts", async () => {
  await adm("create", "ci-claude", "--claude", ...small);
  const claudeRunning = async () =>
    assert.equal((await inWorkspace("ci-claude", "tmux display-message -p -t =claude: '#{pane_current_command}'")).trim(), "claude");
  await eventually("Claude running after adm create --claude", claudeRunning);
  await restartPod("ci-claude");
  await eventually("Claude running after a restart", claudeRunning);
});

test("a coding workspace runs Docker containers through its own rootless Docker", async () => {
  await adm("create", "ci-docker", ...small);
  await eventually("Docker answering in the workspace", async () =>
    assert.match(await inWorkspace("ci-docker", "docker info --format '{{.ServerVersion}}'"), /^\d+\.\d+/),
  );
  assert.equal((await inWorkspace("ci-docker", "docker run --rm busybox:1.37 echo from-a-container")).trim(), "from-a-container");
});

// Live 2026-12-03: a bot made before bots had a working folder kept its old
// runtime config through `adm update`, and the new runner crash-looped on it.
test("adm update brings a bot made by an older release up to date instead of crash-looping it", async () => {
  const base = process.env.ADM_RELEASE_BASE_URL;
  assert.ok(base, "ADM_RELEASE_BASE_URL must point at this build's release assets");
  await adm("create", "ci-old-bot", "--role", "bot", "--no-attach", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi");
  const namespace = await namespaceOf("ci-old-bot");
  const config = JSON.parse(
    await kubectl("-n", namespace, "get", "configmap", "workspace-runtime", "-o", "jsonpath={.data.workspace\\.json}"),
  );
  // What releases before bots had ~ wrote: no localRoot, no cwd.
  delete config.localRoot;
  delete config.cwd;
  await kubectl("-n", namespace, "patch", "configmap", "workspace-runtime", "--type", "merge", "-p",
    JSON.stringify({ data: { "workspace.json": JSON.stringify(config) } }));
  await adm("update", "--base-url", base, "--workspace", "ci-old-bot");
  const updated = JSON.parse(
    await kubectl("-n", namespace, "get", "configmap", "workspace-runtime", "-o", "jsonpath={.data.workspace\\.json}"),
  );
  assert.equal(updated.localRoot, "/workspace");
  assert.match(await adm("status", "ci-old-bot"), /ci-old-bot\s+bot\s+ready\s+\S+\s+Ready/);
});
