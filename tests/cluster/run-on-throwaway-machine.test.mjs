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

// The rest of the script needs a machine to wreck, so these run its own
// functions with other commands.
const source = readFileSync(script, "utf8");
const functions = (...names) =>
  names.map((name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n[^]*?^\\}$`, "m"))[0]).join("\n");

test("only a run of the tests can count as one: when the build or the cluster fails, no test starts", (t) => {
  const { home } = machine(t);
  const order = [...source.matchAll(/^ *phase (\S+) (\w+)/gm)].map(([, name, command]) => [name, command]);
  assert.deepEqual(order.slice(-2), [["cluster", "bring_up_built_cluster"], ['"$part-tests"', "run_tests"]]);
  assert.equal(source.match(/run-cluster-suite\.mjs/g).length, 1, "only run_tests records anything");
  for (const [broken, status] of [["images", 3], ["cluster", 3], ["storage-tests", 1], ["", 0]]) {
    const ran = spawnSync(
      "bash",
      ["-uc", `set -o pipefail; logs=$PWD; summary=$PWD/summary; ${functions("finish", "phase")}
       step() { [ "$1" != "${broken}" ] || false; echo "did $1"; }
       for name in images cluster storage-tests; do phase $name step $name; done; finish 0 PASSED`],
      { cwd: mkdtempSync(join(home, "run-")), encoding: "utf8" },
    );
    assert.equal(ran.status, status, ran.stdout + ran.stderr);
    assert.equal(ran.stdout.includes("did storage-tests"), broken === "", ran.stdout);
  }
});

test("only the tests' step gets the login to Déjà vu, and the storage tests get Longhorn", (t) => {
  const { home } = machine(t);
  const taken = source.match(/^declare -A login\nfor name in [^]*?^done$/m)[0];
  const run = (part, env) =>
    spawnSync(
      "bash",
      ["-euc", `part=${part}; built=$PWD; ADM_RELEASE_BASE_URL=x; ${taken}
       sudo() { cat; }; up_cluster() { echo "cluster on $CLUSTER_STORAGE"; env; }
       node() { echo "node $*"; env; }
       ${functions("bring_up_built_cluster", "run_tests").replace("tests/cluster/registry.sh", ":")}
       (bring_up_built_cluster); echo TESTS; (run_tests)`],
      { cwd: home, encoding: "utf8", env: { PATH: process.env.PATH, ...env } },
    );
  const login = { ACTIONS_ID_TOKEN_REQUEST_URL: "the-login", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "the-login" };
  for (const part of ["workspaces", "queue", "storage"]) {
    const { status, stdout, stderr } = run(part, login);
    assert.equal(status, 0, stderr);
    const [before, tests] = stdout.split("TESTS\n");
    assert.match(before, new RegExp(`^cluster on ${part === "storage" ? "longhorn" : "light"}$`, "m"));
    assert.doesNotMatch(before, /the-login/);
    assert.match(tests, new RegExp(`^node scripts/run-cluster-suite.mjs ${part}$`, "m"));
    assert.equal(tests.match(/the-login/g).length, 2);
  }
  assert.doesNotMatch(run("queue", {}).stdout, /ACTIONS_ID_TOKEN|DEJAVU_TOKEN/, "no login, no empty one");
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
  const { status, stderr } = run(["--throwaway-machine", "--part", "queue"], {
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
    ["--release", "sha-0123456789ab", "--part", "queue"],
    ["--built", home],
    ["--part", "everything"],
    ["--part"],
    [],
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
  const { status, stdout, stderr } = run(["--throwaway-machine", "--part", "queue"], {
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
  assert.deepEqual(Object.keys(job).sort(), ["name", "permissions", "runs-on", "strategy", "timeout-minutes"]);
  assert.deepEqual(job.permissions, { contents: "read", "id-token": "write" });
  // The same parts, on the same storage, as in build.yml, or a pass here would
  // mean something else there.
  const { cluster } = YAML.parse(readFileSync(new URL("../../.github/workflows/build.yml", import.meta.url), "utf8")).jobs;
  const parts = cluster.strategy.matrix.include;
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { part: parts.map(({ part }) => part) } });
  for (const { part, storage } of parts) assert.equal(storage, part === "storage" ? "longhorn" : "light");
  // Expressions are the only way to a secret: only the job's own token, once.
  assert.deepEqual(
    [...text.matchAll(/\$\{\{(.*?)\}\}/gs)]
      .map((match) => match[1].trim())
      .sort(),
    ["github.ref", "github.sha", "github.token", "matrix.part", "matrix.part", "matrix.part"],
  );
  // No action but checkout and Déjà vu's, so nothing uploads or caches.
  const [checkout, read, ask, command, diagnose, ...rest] = steps;
  assert.deepEqual(rest, []);
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.deepEqual(checkout.with, { "persist-credentials": false });
  assert.deepEqual([read.id, ask.id], ["switch", "ask"]);
  assert.equal(ask.if, "steps.switch.outputs.dejavu == 'true'", "with the switch off, nothing is asked");
  assert.match(ask.uses, /^NWylynko\/deja-vu@/);
  assert.deepEqual(ask.with, { suites: "${{ matrix.part }}" });
  assert.deepEqual(command, {
    name: "Build this commit and run its cluster tests",
    if: "steps.ask.outputs.answer != 'passed'",
    env: { CLUSTER_GITHUB_TOKEN: "${{ github.token }}", PART: "${{ matrix.part }}" },
    run: 'tests/cluster/run-on-throwaway-machine.sh --throwaway-machine --part "$PART"',
  });
  assert.equal(diagnose.if, "failure() && steps.ask.outcome != 'failure'");
});
