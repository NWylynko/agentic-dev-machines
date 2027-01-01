// Any agent may start .github/workflows/throwaway-cluster.yml with a script of
// its own (ADM-262), so the job must hold nothing worth taking, and must refuse
// a wrong release before anything uses its name.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import YAML from "yaml";

const text = readFileSync(new URL("../../.github/workflows/throwaway-cluster.yml", import.meta.url), "utf8");
const workflow = YAML.parse(text);
const job = workflow.jobs["throwaway-cluster"];
const [check, checkout, cluster, diagnose, installed, script, ...rest] = job.steps;

// Runs a step's own commands as GitHub does, with curl, kubectl and adm made up.
function runStep(t, step, { env = {}, status = "302", version = "", image = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "adm-throwaway-cluster-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const local = join(root, ".local/bin");
  mkdirSync(bin);
  mkdirSync(local, { recursive: true });
  const command = (path, body) => {
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  command(join(bin, "curl"), `echo "$*" >> "${root}/asked"; printf '%s' '${status}'`);
  command(join(bin, "kubectl"), `echo '${image}'`);
  command(join(local, "adm"), `echo '${version}'`);
  if (env.SAVED) writeFileSync(join(root, "script.sh"), env.SAVED);
  const { SAVED, ...given } = env;
  const result = spawnSync("bash", ["-e", "-c", step.run], {
    encoding: "utf8",
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, RUNNER_TEMP: root, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", ...given },
  });
  return { ...result, root, asked: existsSync(join(root, "asked")), saved: join(root, "script.sh") };
}

test("it is started by hand, holds no secret, may only read and publishes nothing", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ["release", "script", "storage"]);
  assert.match(workflow.on.workflow_dispatch.inputs.script.description, /PUBLIC/);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.keys(workflow.jobs), ["throwaway-cluster"]);
  assert.deepEqual(Object.keys(job).sort(), ["name", "permissions", "runs-on", "steps", "timeout-minutes"]);
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.deepEqual(rest, [], "nothing runs after the script");
  assert.deepEqual(job.steps.filter((step) => step.uses).map((step) => step.uses.split("@")[0]), ["actions/checkout"]);
  assert.deepEqual(checkout.with, { "persist-credentials": false });
  assert.equal(diagnose.if, "failure() && steps.cluster.outcome == 'failure'");
});

test("inputs reach the shell through env only, and the script never gets the job's token", () => {
  for (const step of job.steps) assert.doesNotMatch(step.run ?? "", /\$\{\{/);
  assert.deepEqual(
    [...text.matchAll(/\$\{\{(.*?)\}\}/gs)].map((match) => match[1].trim()).sort(),
    ["github.token", "inputs.release", "inputs.release", "inputs.release", "inputs.release", "inputs.script", "inputs.storage"],
  );
  assert.equal(cluster.env.CLUSTER_GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(script.env, undefined);
});

test("a wrong release stops the run with a clear message, before anything uses the name", (t) => {
  for (const RELEASE of ["", "latest", "v1.0.0", "sha-0123", "sha-0123456789abc", "sha-0123456789AB", "sha-0123456789ab\nx", "sha-$(touch pwned)", "../sha-0123456789ab"]) {
    const { status, stdout, asked, root } = runStep(t, check, { env: { RELEASE, SCRIPT: "adm list" } });
    assert.equal(status, 1, RELEASE);
    assert.match(stdout, /^::error::The release must be sha- and 12 hex characters/);
    assert.ok(!asked && !existsSync(join(root, "pwned")), RELEASE);
  }
  const env = { RELEASE: "sha-0123456789ab", SCRIPT: "adm list" };
  const missing = runStep(t, check, { env, status: "404" });
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /::error::There is no published release sha-0123456789ab\. .*github\.com\/o\/r\/releases/);
  const down = runStep(t, check, { env, status: "503" });
  assert.equal(down.status, 1);
  assert.match(down.stdout, /GitHub answered 503/);
});

test("the script is kept word for word, and an empty or broken one is refused before the cluster starts", (t) => {
  const RELEASE = "sha-0123456789ab";
  const SCRIPT = "echo \"$(date) `id` 'x' ${{ no }}\" \\\n%s\nexit 7";
  const { status, stdout, stderr, saved } = runStep(t, check, { env: { RELEASE, SCRIPT } });
  assert.equal(status, 0, stdout + stderr);
  assert.equal(readFileSync(saved, "utf8"), `${SCRIPT}\n`);
  assert.match(runStep(t, check, { env: { RELEASE, SCRIPT: " \n" } }).stdout, /::error::The script is empty/);
  const broken = runStep(t, check, { env: { RELEASE, SCRIPT: "if true; then" } });
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /::error::The script is not valid bash/);
});

test("the log names the installed release, and another one is never tested", (t) => {
  const RELEASE = "sha-0123456789ab";
  const right = { version: `adm 0.1.0 (${RELEASE})`, image: `ghcr.io/o/r/adm-control:${RELEASE}` };
  const ok = runStep(t, installed, { env: { RELEASE }, ...right });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /adm --version: adm 0\.1\.0 \(sha-0123456789ab\)\nin the cluster: .*:sha-0123456789ab/);
  for (const wrong of [{ version: "adm 0.1.0 (sha-ba9876543210)" }, { image: "ghcr.io/o/r/adm-control:latest" }]) {
    const { status, stdout } = runStep(t, installed, { env: { RELEASE }, ...right, ...wrong });
    assert.equal(status, 1);
    assert.match(stdout, /::error::This is not release/);
  }
});

test("the script finds adm, and its exit code is the run's", (t) => {
  const { status, stdout } = runStep(t, script, { env: { SAVED: "adm list\necho $KUBECONFIG\nexit 7\n" }, version: "from adm" });
  assert.equal(status, 7);
  assert.match(stdout, /^==> The script starts\nfrom adm\n.*\/\.kube\/config\n$/);
});
