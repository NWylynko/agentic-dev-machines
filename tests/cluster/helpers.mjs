// Shared by the cluster tests: `adm` and kubectl as a person would run them.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import "./one-start.mjs";

export const run = promisify(execFile);
export const admBin = process.env.ADM_BIN ?? join(homedir(), ".local/bin/adm");
export const adm = async (...args) => {
  try {
    return (await run(admBin, args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
  } catch (error) {
    throw new Error(`adm ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? error.message}`);
  }
};
export const kubectl = async (...args) =>
  (await run("kubectl", args, { maxBuffer: 64 << 20, timeout: 600_000 })).stdout;
export const inWorkspace = (name, script) => adm("exec", name, "--", "sh", "-c", script);
export const namespaceOf = async (name) =>
  (await adm("inspect", name)).match(/^ {2}Namespace: (\S+)/m)[1];

// Pod start helpers run in the background once the runner holds its lease,
// so their result is read with a deadline rather than at a fixed moment.
export async function eventually(what, check, ms = 180_000) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`${what} within ${ms / 1000} s: ${last?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// A label an update puts back, so the next adm update-workspace has something
// to change (ADM-215: it leaves a workspace that is already current running).
export const makeStale = (namespace) =>
  kubectl("-n", namespace, "label", "configmap", "workspace-runtime", "adm.dev/role=stale", "--overwrite");

export async function restartPod(name) {
  const namespace = await namespaceOf(name);
  const before = (await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "name"))
    .split("\n")
    .filter((pod) => pod.includes("/workspace-"));
  await kubectl("-n", namespace, "delete", ...before, "--wait=true");
  await kubectl("-n", namespace, "rollout", "status", "deploy/workspace", "--timeout=300s");
}

// Each coding workspace reserves 500m CPU (TASK-251), so a test frees its
// workspaces when it passes, or the single 4-CPU CI node fills up and later
// creates stay Pending. A failed test keeps them for tests/cluster/diagnose.sh.
export const destroyPassed = async (...names) => {
  for (const name of names) await adm("destroy", name);
};
export const small = ["--no-attach", "--no-repositories", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi"];

// After the lifecycle was restarted. Its Pod is ready before its provider auth
// answers (TASK-94), and a create needs that.
export const lifecycleBack = async () => {
  await kubectl("-n", "adm-system", "rollout", "status", "deploy/adm-lifecycle", "--timeout=300s");
  await eventually("provider auth answers", () => adm("mcp", "list"));
};
