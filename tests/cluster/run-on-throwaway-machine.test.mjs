// tests/cluster/run-on-throwaway-machine.sh takes over the machine it runs on,
// so it must refuse every machine somebody still needs, before changing it.
// Every case here has KUBERNETES_SERVICE_HOST set as well, which alone is a
// reason to refuse, so this test can never start a run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const script = fileURLToPath(
  new URL("run-on-throwaway-machine.sh", import.meta.url),
);

function machine(t) {
  const root = mkdtempSync(join(tmpdir(), "adm-throwaway-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const calls = join(root, "calls");
  mkdirSync(home);
  mkdirSync(bin);
  // Anything that could change the machine is recorded instead of run.
  for (const command of ["sudo", "docker", "apt-get", "npm"]) {
    writeFileSync(
      join(bin, command),
      `#!/bin/sh\necho "${command} $*" >> "${calls}"\n`,
    );
    chmodSync(join(bin, command), 0o755);
  }
  const run = (args, env = {}) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        KUBERNETES_SERVICE_HOST: "10.43.0.1",
        ...env,
      },
    });
  return { home, calls, run };
}

// ADM-243: a file that is missing here would be left out of a full pass.
test("it runs every cluster test file, the queue tests last", () => {
  const listed = readFileSync(script, "utf8")
    .match(/^test_files=\(\n([^)]*)\)$/m)[1]
    .trim()
    .split(/\s+/);
  // The other test files here need no cluster and run in npm test.
  const files = readdirSync(new URL(".", import.meta.url))
    .filter((name) => name.endsWith(".test.mjs"))
    .filter((name) =>
      /^import .* from "\.\/helpers\.mjs";$/m.test(
        readFileSync(new URL(name, import.meta.url), "utf8"),
      ),
    )
    .map((name) => `tests/cluster/${name}`);
  assert.ok(files.length >= 3, files.join(" "));
  assert.deepEqual([...listed].sort(), files.sort());
  assert.equal(listed.at(-1), "tests/cluster/agent-queue.test.mjs");
});

test("without the explicit flag it only explains itself", (t) => {
  const { home, calls, run } = machine(t);
  for (const args of [[], ["--built", "/tmp"], ["--help"]]) {
    const { status, stdout, stderr } = run(args);
    assert.equal(status, args[0] === "--help" ? 0 : 2);
    assert.match(stdout + stderr, /root/);
    assert.match(stdout + stderr, /--throwaway-machine/);
  }
  assert.ok(!existsSync(calls), "nothing was run");
  assert.deepEqual(readdirSync(home), []);
});

test("it refuses a workspace and a machine that knows a cluster, with every reason, and changes nothing", (t) => {
  const { home, calls, run } = machine(t);
  mkdirSync(join(home, ".kube"));
  writeFileSync(join(home, ".kube/config"), "");
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/adm"), "");
  const { status, stderr } = run(["--throwaway-machine"], {
    ADM_POD_UID: "pod",
    KUBECONFIG: "/somewhere/config",
  });
  assert.equal(status, 2, stderr);
  assert.match(stderr, /ADM workspace/);
  assert.match(stderr, /Kubernetes Pod/);
  assert.match(stderr, /KUBECONFIG is set/);
  assert.match(stderr, /\.kube\/config exists/);
  assert.match(stderr, /\.local\/bin\/adm exists/);
  assert.match(stderr, /CLUSTER_GITHUB_TOKEN is not set/);
  // It may ask sudo and Docker whether they work, nothing else.
  const asked = existsSync(calls)
    ? spawnSync("cat", [calls], { encoding: "utf8" }).stdout.trim().split("\n")
    : [];
  for (const call of asked)
    assert.match(call, /^(sudo -n true|docker (info|ps|buildx version)\b.*)$/);
  assert.deepEqual(readdirSync(home).sort(), [".kube", ".local"]);
});

test("a published release gets the same refusals, and can't be mixed with a build", (t) => {
  const { home, calls, run } = machine(t);
  const refused = run(["--throwaway-machine", "--release", "sha-0123456789ab"]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Kubernetes Pod/);
  for (const args of [
    ["--release"],
    ["--release", "sha-0123456789ab", "--built", home],
  ]) {
    const { status, stderr } = run(["--throwaway-machine", ...args]);
    assert.equal(status, 2);
    assert.match(stderr, /^usage:/);
  }
  assert.ok(
    !existsSync(calls) || !/apt-get|npm/.test(readFileSync(calls, "utf8")),
  );
  assert.deepEqual(readdirSync(home), []);
});

test("it takes the GitHub token from the environment and never prints it", (t) => {
  const { home, run } = machine(t);
  const { status, stdout, stderr } = run(["--throwaway-machine"], {
    CLUSTER_GITHUB_TOKEN: "read-only-token-7f3a",
  });
  assert.equal(status, 2);
  assert.match(stderr, /Kubernetes Pod/);
  assert.doesNotMatch(stdout + stderr, /CLUSTER_GITHUB_TOKEN|7f3a/);
  assert.deepEqual(readdirSync(home), []);
});

// Any agent may start it on any branch, so it can read the public repository
// and nothing more.
test("the workflow that runs it on GitHub is started by hand, holds no secret and publishes nothing", () => {
  const text = readFileSync(
    new URL("../../.github/workflows/cluster-tests.yml", import.meta.url),
    "utf8",
  );
  const workflow = YAML.parse(text);
  assert.deepEqual(workflow.on, { workflow_dispatch: null });
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.concurrency, {
    group: "cluster-tests-${{ github.ref }}",
    "cancel-in-progress": true,
  });
  assert.deepEqual(Object.keys(workflow.jobs), ["cluster-tests"]);
  const { steps, ...job } = workflow.jobs["cluster-tests"];
  // No environment or secrets of the job's own, and it can only read.
  assert.deepEqual(Object.keys(job).sort(), ["permissions", "runs-on", "timeout-minutes"]);
  assert.deepEqual(job.permissions, { contents: "read" });
  // Expressions are the only way to a secret: only the job's own token, once.
  assert.deepEqual(
    [...text.matchAll(/\$\{\{(.*?)\}\}/gs)]
      .map((match) => match[1].trim())
      .sort(),
    ["github.ref", "github.sha", "github.token"],
  );
  // No action but checkout, so nothing uploads, caches or logs in.
  const [checkout, command, ...rest] = steps;
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.deepEqual(checkout.with, { "persist-credentials": false });
  assert.deepEqual(command, {
    name: "Build this commit and run the cluster tests",
    env: { CLUSTER_GITHUB_TOKEN: "${{ github.token }}" },
    run: "tests/cluster/run-on-throwaway-machine.sh --throwaway-machine",
  });
  assert.deepEqual(
    rest.map((step) => Object.keys(step).sort()),
    [["if", "name", "run"]],
  );
});
