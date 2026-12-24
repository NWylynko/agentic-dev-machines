// Pull requests run the cluster tests, and main releases a tree that they
// tested without testing it again (ADM-191).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { dejavuInCi, needsBuild, needsCluster, plan, recordName, testedBy } from "../scripts/ci-plan.mjs";

const { jobs, concurrency, on } = YAML.parse(await readFile(".github/workflows/build.yml", "utf8"));
const main = { event: "push", ref: "refs/heads/main" };

// GitHub's `if`, for the operators these jobs use.
function runs(job, { event_name, ref = "refs/heads/main", outputs, results, cancelled = false }) {
  const needs = Object.fromEntries(
    [jobs[job].needs].flat().map((name) => [name, { result: results[name] ?? "success", outputs: name === "plan" ? outputs : {} }]),
  );
  const names = ["github", "needs", "cancelled", "always", "startsWith"];
  const values = [{ event_name, ref }, needs, () => cancelled, () => true, (value, prefix) => value.startsWith(prefix)];
  return new Function(...names, `return Boolean(${jobs[job].if});`)(...values);
}
const text = (outputs) => Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, String(value)]));

test("a pull request runs what its changes can affect", () => {
  const pull = (...files) => plan({ event: "pull_request", ref: "refs/pull/1/merge", files });
  assert.deepEqual(pull("README.md", "docs/operations.md"), { build: false, verify: false, cluster: false });
  assert.deepEqual(pull("tests/cli.rs", "image/browser.test.mjs", "packages/runner/test/x.test.mjs", "changes/A.md"), {
    build: true, verify: true, cluster: false,
  });
  for (const path of [
    "src/main.rs", "image/Dockerfile", "image/adm-claude", "packages/runner/src/a.ts", "deploy/lifecycle/a.yaml",
    "tests/cluster/up.sh", ".github/workflows/build.yml", "package-lock.json", "something-new",
  ])
    assert.deepEqual(pull("tests/cli.rs", path), { build: true, verify: true, cluster: true }, path);
  assert.equal(needsBuild(["docs/images/a.png"]), true);
});

// The switch is one committed value, and both workflows read it (ADM-242).
test("both workflows get the Déjà vu switch from scripts/ci-plan.mjs", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "adm-ci-plan-"));
  t.after(() => rm(folder, { recursive: true }));
  const deleted = YAML.parse(await readFile(".github/workflows/deleted-branches.yml", "utf8")).jobs;
  const steps = [
    [jobs.plan, jobs.plan.steps.find((step) => step.id === "plan")],
    [deleted.switch, deleted.switch.steps.find((step) => step.id === "switch")],
  ];
  assert.equal(typeof dejavuInCi, "boolean");
  for (const [job, { id, run }] of steps) {
    const output = join(folder, id);
    const { status, stderr } = spawnSync("bash", ["-e", "-c", run], { encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "workflow_dispatch" } });
    assert.equal(status, 0, stderr);
    assert.match(await readFile(output, "utf8"), new RegExp(`^dejavu=${dejavuInCi}$`, "m"));
    assert.equal(job.outputs.dejavu, `\${{ steps.${id}.outputs.dejavu }}`);
  }
});

test("everything the cluster tests import counts as a cluster change", async () => {
  let imports = 0;
  for (const name of await readdir("tests/cluster")) {
    if (!name.endsWith(".mjs")) continue;
    const source = await readFile(join("tests/cluster", name), "utf8");
    for (const [, path] of source.matchAll(/(?:from |import\()"(\.[^"]+)"/g)) {
      imports++;
      assert.equal(needsCluster([normalize(join("tests/cluster", path))]), true, `${name} imports ${path}`);
    }
  }
  assert.ok(imports >= 2, dirname("tests/cluster/x"));
});

test("main skips its tests only for a tree that a run of this repository tested", () => {
  const url = "https://github.com/o/r/actions/runs/7";
  const artifact = { name: recordName("abc"), expired: false, workflow_run: { id: 7, head_repository_id: 1 } };
  const run = () => ({ path: ".github/workflows/build.yml", html_url: url });
  assert.equal(testedBy("abc", 1, [artifact], run), url);
  assert.equal(testedBy("abd", 1, [artifact], run), undefined, "another tree");
  assert.equal(testedBy("abc", 1, [{ ...artifact, expired: true }], run), undefined, "expired");
  assert.equal(testedBy("abc", 1, [{ ...artifact, workflow_run: { id: 7, head_repository_id: 2 } }], run), undefined, "a fork");
  assert.equal(testedBy("abc", 1, [{ ...artifact, workflow_run: undefined }], run), undefined, "no run");
  assert.equal(testedBy("abc", 1, [artifact], () => ({ path: ".github/workflows/other.yml" })), undefined, "another workflow");

  assert.deepEqual(plan({ ...main, testedRun: url }), { build: true, verify: false, cluster: false });
  assert.deepEqual(plan(main), { build: true, verify: true, cluster: true });
  for (const other of [{ event: "push", ref: "refs/tags/v1.0.0" }, { event: "workflow_dispatch", ref: "refs/heads/main" }])
    assert.deepEqual(plan({ ...other, testedRun: url }), { build: true, verify: true, cluster: true }, "always tests");
});

test("a job left out by plan doesn't hold up a release, and any other missing job does", () => {
  const event_name = "push";
  const fresh = text(plan(main)), known = text(plan({ ...main, testedRun: "x" }));
  const skipped = { verify: "skipped", cluster: "skipped" };
  assert.equal(runs("promote", { event_name, outputs: fresh, results: {} }), true);
  assert.equal(runs("release", { event_name, outputs: fresh, results: {} }), true);
  assert.equal(runs("cluster", { event_name, outputs: fresh, results: {} }), true);
  assert.equal(runs("promote", { event_name, outputs: known, results: skipped }), true);
  assert.equal(runs("release", { event_name, outputs: known, results: skipped }), true);
  assert.equal(runs("cluster", { event_name, outputs: known, results: skipped }), false);
  // A failed plan has no outputs.
  for (const outputs of [fresh, {}]) {
    assert.equal(runs("promote", { event_name, outputs, results: skipped }), false);
    assert.equal(runs("release", { event_name, outputs, results: skipped }), false);
  }
  for (const result of ["failure", "cancelled", "skipped"]) {
    assert.equal(runs("promote", { event_name, outputs: known, results: { ...skipped, image: result } }), false);
    for (const job of ["promote", "binaries"])
      assert.equal(runs("release", { event_name, outputs: known, results: { ...skipped, [job]: result } }), false);
    if (result !== "skipped") {
      assert.equal(runs("promote", { event_name, outputs: known, results: { verify: result } }), false);
      assert.equal(runs("release", { event_name, outputs: known, results: { cluster: result } }), false);
    }
  }
  assert.equal(runs("release", { event_name, outputs: fresh, results: {}, cancelled: true }), false);
});

test("a manual run tests everything and publishes nothing, on main too", () => {
  const event_name = "workflow_dispatch";
  for (const ref of ["refs/heads/main", "refs/heads/feature"]) {
    const outputs = text(plan({ event: event_name, ref }));
    assert.equal(runs("cluster", { event_name, ref, outputs, results: {} }), true);
    for (const job of ["promote", "release"]) assert.equal(runs(job, { event_name, ref, outputs, results: {} }), false, `${job} ${ref}`);
  }
});

test("a pull request tests its own images on the cluster and publishes nothing", () => {
  const event_name = "pull_request", ref = "refs/pull/1/merge";
  const outputs = text(plan({ event: event_name, files: ["src/main.rs"] }));
  assert.equal(runs("cluster", { event_name, ref, outputs, results: {} }), true);
  for (const job of ["image", "binaries"])
    for (const result of ["failure", "cancelled", "skipped"])
      assert.equal(runs("cluster", { event_name, ref, outputs, results: { [job]: result } }), false, `${job} ${result}`);
  assert.equal(runs("promote", { event_name, ref, outputs, results: {} }), false);
  assert.equal(runs("release", { event_name, ref, outputs, results: {} }), false);

  // One way for the images on every event: the run's own artifact (ADM-208).
  assert.doesNotMatch(JSON.stringify([jobs.image, jobs.cluster]), /docker\/login-action|docker login|IMAGE_REPO=ghcr/);
  const uploaded = jobs.image.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.ok(jobs.cluster.steps.some((step) => step.with?.name === uploaded.with.name && !step.if));
  const start = jobs.image.steps.find((step) => step.run?.includes("tests/cluster/registry.sh"));
  assert.equal(start.if, "github.event_name != 'pull_request' || needs.plan.outputs.cluster == 'true'");
  assert.deepEqual(concurrency, {
    group: "build-${{ github.workflow }}-${{ github.ref }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  });
});

// ADM-243: the parts are one matrix job, whose result is a success only when
// every part's is, so tested, the tested tree and release need all of them.
test("the cluster job runs every cluster test file once, without waiting for verify, and stops none early", async () => {
  const { strategy, needs, steps } = jobs.cluster;
  assert.deepEqual(needs, ["plan", "image", "binaries"]);
  assert.equal(strategy["fail-fast"], false);
  const files = [];
  for (const name of await readdir("tests/cluster")) {
    if (!name.endsWith(".test.mjs")) continue;
    // The others test the helpers, with no cluster, and run in npm test.
    if (/^import .* from "\.\/helpers\.mjs";$/m.test(await readFile(join("tests/cluster", name), "utf8"))) files.push(`tests/cluster/${name}`);
  }
  assert.ok(files.length >= 3, files.join(" "));
  assert.deepEqual(strategy.matrix.include.map((part) => part.tests).sort(), files.sort());
  assert.equal(strategy.matrix.include.find((part) => part.tests.endsWith("/storage.test.mjs")).storage, "longhorn");
  assert.ok(steps.some((step) => step.run === 'node --test --test-concurrency=1 "$TESTS"'));
  for (const step of steps) assert.equal(step["continue-on-error"], undefined);
});

test("the tested check passes only when every planned job passed, and always reports on a pull request", () => {
  assert.equal(on.pull_request, null, "a path filter would leave a required check waiting for ever");
  // The name main requires belongs to a pull request's run.
  assert.equal(jobs.tested.name, "${{ github.event_name == 'pull_request' && 'tested' || 'tested (manual run)' }}");
  const { steps } = jobs.tested;
  const script = steps.find((step) => step.name === "Require every planned job").run;
  const check = (outputs, results, event = "pull_request") => {
    const needs = Object.fromEntries(jobs.tested.needs.map((name) => [name, { result: results[name] ?? "success", outputs: {} }]));
    needs.plan.outputs = text(outputs);
    return spawnSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs), EVENT: event } }).status === 0;
  };
  const all = plan({ event: "pull_request", files: ["src/main.rs"] });
  const documents = plan({ event: "pull_request", files: ["README.md"] });
  const tests = plan({ event: "pull_request", files: ["tests/cli.rs"] });
  const skip = (...names) => Object.fromEntries(names.map((name) => [name, "skipped"]));
  assert.equal(check(all, {}), true);
  assert.equal(check(documents, skip("verify", "image", "change-note", "binaries", "cluster")), true);
  assert.equal(check(tests, skip("cluster")), true);
  assert.equal(check(all, skip("change-note", "workflows-reviewed"), "workflow_dispatch"), true);
  assert.equal(check({}, { plan: "failure", ...skip("verify", "image", "change-note", "binaries", "cluster") }), false);
  for (const name of ["verify", "image", "change-note", "binaries", "cluster"])
    for (const result of ["failure", "cancelled", "skipped"]) assert.equal(check(all, { [name]: result }), false, `${name} ${result}`);

  for (const planned of [all, documents, tests])
    for (const name of ["workflows-reviewed", "secrets"])
      for (const result of ["failure", "cancelled", "skipped"]) {
        const left = planned === documents ? skip("verify", "image", "change-note", "binaries", "cluster") : planned === tests ? skip("cluster") : {};
        assert.equal(check(planned, { ...left, [name]: result }), false, `${name} ${result}`);
      }
  assert.equal(check(all, skip("change-note", "workflows-reviewed", "secrets"), "workflow_dispatch"), false);

  // Only a run that passed the cluster tests records its tree, after that check.
  const record = steps.findIndex((step) => step.with?.name === "tested-tree-${{ env.TREE }}");
  assert.ok(record > steps.findIndex((step) => step.name === "Require every planned job"));
  // And only for the very tree that verify ran in full: it tests the branch's own
  // commit, and may leave out what passed in a workspace, which releases nothing.
  const records = (needs) => new Function("needs", `return Boolean(${steps[record].if.replaceAll(".fully-tested-tree", '["fully-tested-tree"]')});`)(needs);
  const needs = ({ cluster = "success", verify = "success", ran = "abc" } = {}) => ({
    plan: { result: "success", outputs: { tree: "abc" } },
    cluster: { result: cluster, outputs: {} },
    verify: { result: verify, outputs: ran === undefined ? {} : { "fully-tested-tree": ran } },
  });
  assert.equal(steps[record - 1].if, steps[record].if);
  assert.equal(records(needs()), true);
  for (const left of [{ ran: "" }, { ran: null }, { ran: "abd" }, { cluster: "skipped" }, { cluster: "failure" }, { verify: "skipped", ran: "" }])
    assert.equal(records(needs(left)), false, JSON.stringify(left));
});
