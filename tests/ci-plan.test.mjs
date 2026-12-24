// Pull requests run the cluster tests, and main releases a tree that they
// tested without testing it again (ADM-191).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { clusterSuites } from "../scripts/ci.mjs";
import { useDejavu, needsBuild, needsCluster, plan, readDevImage, recordName, testedBy } from "../scripts/ci-plan.mjs";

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

// The switch is one committed value, and every workflow reads it (ADM-242).
test("every workflow gets the Déjà vu switch from scripts/ci-plan.mjs", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "adm-ci-plan-"));
  t.after(() => rm(folder, { recursive: true }));
  const deleted = YAML.parse(await readFile(".github/workflows/deleted-branches.yml", "utf8")).jobs;
  const cluster = YAML.parse(await readFile(".github/workflows/cluster-tests.yml", "utf8")).jobs["cluster-tests"];
  const steps = [
    [jobs.plan, jobs.plan.steps.find((step) => step.id === "plan")],
    [deleted.switch, deleted.switch.steps.find((step) => step.id === "switch")],
    [undefined, cluster.steps.find((step) => step.id === "switch")],
  ];
  assert.equal(typeof useDejavu, "boolean");
  for (const [job, { id, run }] of steps) {
    const output = join(folder, id);
    const { status, stderr } = spawnSync("bash", ["-e", "-c", run], { encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "workflow_dispatch" } });
    assert.equal(status, 0, stderr);
    assert.match(await readFile(output, "utf8"), new RegExp(`^dejavu=${useDejavu}$`, "m"));
    if (job) assert.equal(job.outputs.dejavu, `\${{ steps.${id}.outputs.dejavu }}`);
  }
});

const pinned = (character) => `ghcr.io/nwylynko/agentic-dev-machines/adm-dev:sha-${character.repeat(12)}@sha256:${character.repeat(64)}`;

test(".dev-image is one line that names this repository's adm-dev by its whole digest", async () => {
  assert.equal(readDevImage(await readFile(".dev-image", "utf8")), (await readFile(".dev-image", "utf8")).trimEnd());
  assert.equal(readDevImage(pinned("a")), pinned("a"));
  for (const text of [
    "", "\n", `${pinned("a")}\n\n`, `${pinned("a")}\n${pinned("b")}\n`, `\n${pinned("a")}\n`, `# the image\n${pinned("a")}\n`,
    ` ${pinned("a")}`, `${pinned("a")} `, `${pinned("a")}\r\n`, pinned("a").slice(0, -1), `${pinned("a")}a`, pinned("a").split("@")[0],
    pinned("a").replace("/adm-dev", "/adm-code"), pinned("a").replace("ghcr.io/", "ghcr.io.example.com/"), pinned("a").replace("nwylynko", "someone"),
    pinned("a").replace(":sha-aaaaaaaaaaaa", ""), pinned("a").replace("sha-", "$(id)"), `x\ndejavu=true\n${pinned("a")}`,
  ])
    assert.throws(() => readDevImage(text), (error) => /must be one line/.test(error.message) && !error.message.includes("\n"), JSON.stringify(text));
});

test("plan names the image of the commit that verify checks out, and fails without a usable one", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "adm-dev-image-"));
  t.after(() => rm(folder, { recursive: true }));
  const source = await readFile("scripts/ci-plan.mjs", "utf8");
  let made = 0;
  // As GitHub does it: a branch, main, and their trial merge, detached.
  const project = async ({ dejavu, main, branch }) => {
    const at = join(folder, String(made++));
    await mkdir(join(at, "scripts"), { recursive: true });
    const git = (...args) => {
      const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: at, encoding: "utf8" });
      assert.equal(status, 0, stderr);
      return stdout.trim();
    };
    const commit = async (name, files) => {
      for (const [path, text] of Object.entries(files)) if (text !== undefined) await writeFile(join(at, path), text);
      git("add", "-A");
      git("commit", "-q", "--allow-empty", "-m", name);
    };
    git("init", "-q", "-b", "main");
    await commit("start", { "scripts/ci-plan.mjs": source.replace(/^export const useDejavu = .*;$/m, `export const useDejavu = ${dejavu};`) });
    git("switch", "-q", "-c", "agent/x");
    await commit("branch", { "a.rs": "", ".dev-image": branch });
    git("switch", "-q", "main");
    await commit("main", { "b.rs": "", ".dev-image": main });
    git("switch", "-q", "--detach");
    git("merge", "-q", "--no-edit", "-X", "ours", "agent/x");
    return at;
  };
  const run = async (at, event) => {
    const output = join(at, ".git/output");
    await writeFile(output, "");
    const { status, stderr } = spawnSync(process.execPath, ["scripts/ci-plan.mjs"], {
      cwd: at, encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event, GITHUB_REF: "refs/pull/1/merge" },
    });
    return { status, stderr, image: /^dev-image=(.*)$/m.exec(await readFile(output, "utf8"))?.[1] };
  };
  const [ours, theirs] = [`${pinned("a")}\n`, `${pinned("b")}\n`];
  for (const [dejavu, event, image] of [
    [true, "pull_request", pinned("b")], [false, "pull_request", pinned("a")],
    [true, "workflow_dispatch", pinned("a")], [false, "workflow_dispatch", pinned("a")],
  ]) {
    const result = await run(await project({ dejavu, main: ours, branch: theirs }), event);
    assert.deepEqual([result.status, result.image], [0, image], `${dejavu} ${event} ${result.stderr}`);
  }
  for (const [dejavu, main, branch, says] of [
    [true, ours, undefined, /merge main into it/], [true, ours, "secret-text\n", /must be one line/],
    [false, undefined, undefined, /no \.dev-image/], [false, "secret-text\n", undefined, /must be one line/],
  ]) {
    const { status, stderr, image } = await run(await project({ dejavu, main, branch }), "pull_request");
    assert.deepEqual([status, image], [1, undefined], stderr);
    assert.match(stderr, says);
    assert.doesNotMatch(stderr, /secret-text/);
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
  const skipped = { verify: "skipped", repositories: "skipped", cluster: "skipped" };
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
      for (const job of ["verify", "repositories"])
        assert.equal(runs("promote", { event_name, outputs: known, results: { ...skipped, [job]: result } }), false, `${job} ${result}`);
      assert.equal(runs("release", { event_name, outputs: known, results: { cluster: result } }), false);
    }
  }
  for (const result of ["failure", "cancelled", "skipped"])
    assert.equal(runs("promote", { event_name, outputs: fresh, results: { repositories: result } }), false, `repositories ${result}`);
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
  assert.ok(jobs.cluster.steps.some((step) => step.with?.name === uploaded.with.name && step.if === "env.LEFT_OUT != 'true'"));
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
  assert.ok(steps.some((step) => step.run === 'node scripts/run-cluster-suite.mjs "$SUITE" $NO_SKIP'));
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
  assert.equal(check(documents, skip("verify", "repositories", "image", "change-note", "binaries", "cluster")), true);
  assert.equal(check(tests, skip("cluster")), true);
  assert.equal(check(all, skip("change-note", "workflows-reviewed"), "workflow_dispatch"), true);
  assert.equal(check({}, { plan: "failure", ...skip("verify", "repositories", "image", "change-note", "binaries", "cluster") }), false);
  for (const name of ["verify", "repositories", "image", "change-note", "binaries", "cluster"])
    for (const result of ["failure", "cancelled", "skipped"]) assert.equal(check(all, { [name]: result }), false, `${name} ${result}`);

  for (const planned of [all, documents, tests])
    for (const name of ["workflows-reviewed", "secrets"])
      for (const result of ["failure", "cancelled", "skipped"]) {
        const left = planned === documents ? skip("verify", "repositories", "image", "change-note", "binaries", "cluster") : planned === tests ? skip("cluster") : {};
        assert.equal(check(planned, { ...left, [name]: result }), false, `${name} ${result}`);
      }
  assert.equal(check(all, skip("change-note", "workflows-reviewed", "secrets"), "workflow_dispatch"), false);

  // Only a run that passed the cluster tests records its tree, after that check.
  const record = steps.findIndex((step) => step.with?.name === "tested-tree-${{ env.TREE }}");
  assert.ok(record > steps.findIndex((step) => step.name === "Require every planned job"));
  // And only for the very tree that verify ran in full: it tests the branch's own
  // commit, and may leave out what passed in a workspace, which releases nothing.
  const everyTestRan = jobs.tested.env.EVERY_TEST_RAN.match(/^\$\{\{(.*)\}\}$/s)[1].replaceAll(".fully-tested-tree", '["fully-tested-tree"]');
  // GitHub takes a missing value for an empty text.
  const records = (needs) => new Function("needs", `return ${everyTestRan.replaceAll(" == ", " === ")};`)(needs);
  const full = { workspaces: "abc", queue: "abc", storage: "abc" };
  const needs = ({ cluster = "success", parts = full, verify = "success", ran = "abc", repositories = "abc" } = {}) => ({
    plan: { result: "success", outputs: { tree: "abc" } },
    cluster: { result: cluster, outputs: parts },
    verify: { result: verify, outputs: { "fully-tested-tree": ran } },
    repositories: { result: "success", outputs: { "fully-tested-tree": repositories } },
  });
  for (const step of [steps[record - 1], steps[record]]) assert.equal(step.if, "env.EVERY_TEST_RAN == 'true'");
  assert.equal(records(needs()), true);
  for (const left of [{ ran: "" }, { ran: null }, { ran: "abd" }, { cluster: "skipped", parts: {} }, { cluster: "failure" }, { verify: "skipped", ran: "" }, { parts: {} }, { repositories: "" }, { repositories: null }, { repositories: "abd" }])
    assert.equal(records(needs(left)), false, JSON.stringify(left));
  // One part was left out, said nothing, or ran on other code, and the others ran in full.
  for (const part of Object.keys(full))
    for (const said of ["", null, "abd"]) assert.equal(records(needs({ parts: { ...full, [part]: said } })), false, `${part} ${said}`);
});

// GitHub's part in a job: which steps run after each step's outcome, with the
// login in every step's environment. A step in `answers` ends as given there,
// and any other command isn't run, except the one that leaves the part out.
async function walk(t, { job = "cluster", event_name, dejavu, answers = {} }) {
  const folder = await mkdtemp(join(tmpdir(), "adm-cluster-job-"));
  t.after(() => rm(folder, { recursive: true }));
  const variables = join(folder, "env");
  const env = {}, steps = {}, ran = [];
  let failed = false;
  for (const { id, name = "", uses, run, if: condition = "success()" } of jobs[job].steps) {
    const names = ["github", "needs", "inputs", "matrix", "env", "steps", "success", "failure"];
    const github = { event_name }, inputs = { "cluster-test": "", "repositories-runs": "1" };
    const values = [github, { plan: { outputs: { dejavu } } }, inputs, { part: "storage" }, env, steps, () => !failed, () => failed];
    // Without a word about it, GitHub adds success().
    const whole = /\b(success|failure|always|cancelled)\(\)/.test(condition) ? condition : `success() && (${condition})`;
    const optional = whole.replace(/steps\.(\w+)\./g, "steps.$1?.").replace(".outputs.answer", ".outputs?.answer").replace(/inputs\.([a-z]+-[a-z]+)/g, 'inputs["$1"]');
    const runs = Boolean(new Function(...names, `return ${optional};`)(...values));
    const step = { outcome: runs ? "success" : "skipped", outputs: {} };
    if (runs) {
      const label = name || uses.split("@")[0];
      ran.push(label);
      Object.assign(step, answers[label]);
      if (/^Leave .* out$/.test(name)) {
        const { status, stderr } = spawnSync("bash", ["-e", "-c", run], { encoding: "utf8", env: { PATH: process.env.PATH, GITHUB_ENV: variables } });
        assert.equal(status, 0, stderr);
        for (const line of (await readFile(variables, "utf8")).trim().split("\n")) env[line.split("=")[0]] = line.split("=")[1];
      }
      if (step.outcome === "failure") failed = true;
    }
    if (id) steps[id] = step;
  }
  return { ran, failed };
}

test("a cluster part asks Déjà vu before a cluster comes up, and only a pull request leaves it out", async (t) => {
  const [checkout, ask, leaveOut] = jobs.cluster.steps.map((step) => step.name ?? step.uses.split("@")[0]);
  assert.deepEqual([checkout, ask, leaveOut], ["actions/checkout", "Ask Déjà vu", "Leave this part out"]);
  assert.equal(jobs.cluster.steps[1].with.suites, "${{ matrix.part }}");
  const inFull = [
    checkout, "actions/setup-node", "actions/download-artifact", "Serve this build's release assets", "actions/download-artifact",
    "Serve this build's images on this runner", "Bring up a cluster and ADM", "Test",
  ];
  const events = ["pull_request", "push", "workflow_dispatch"];
  const answered = (answer, outcome = "success") => ({ [ask]: { outcome, outputs: { answer } } });
  for (const event_name of events) {
    for (const dejavu of ["false", "", undefined])
      assert.deepEqual(await walk(t, { event_name, dejavu }), { ran: inFull, failed: false }, "with the switch off, as before ADM-242");
    // No answer, or one that nobody knows, is no reason to leave anything out.
    for (const answer of ["run", "", undefined, "odd"])
      assert.deepEqual((await walk(t, { event_name, dejavu: "true", answers: answered(answer) })).ran, [checkout, ask, ...inFull.slice(1)], `${event_name} ${answer}`);
    assert.deepEqual(
      await walk(t, { event_name, dejavu: "true", answers: answered("passed") }),
      { ran: event_name === "pull_request" ? [checkout, ask, leaveOut] : [checkout, ask, ...inFull.slice(1)], failed: false },
      event_name,
    );
    assert.deepEqual(await walk(t, { event_name, dejavu: "true", answers: answered("failed", "failure") }), { ran: [checkout, ask], failed: true });
    // Nothing was tested, and only the step Test records anything.
    for (const dejavu of ["true", "false"]) {
      const { ran, failed } = await walk(t, { event_name, dejavu, answers: { "Bring up a cluster and ADM": { outcome: "failure" } } });
      assert.deepEqual([ran.includes("Test"), ran.at(-1), failed], [false, "Diagnose", true]);
    }
  }
});

test("only a pull request leaves out the /repos tests, and then builds nothing for them", async (t) => {
  const job = "repositories", ask = "Ask Déjà vu", leaveOut = "Leave the tests out";
  const inFull = ["actions/checkout", "actions/setup-node", "docker/setup-buildx-action", "docker/bake-action", "Run the /repos tests"];
  const asked = [inFull[0], ask, ...inFull.slice(1)];
  for (const event_name of ["pull_request", "push", "workflow_dispatch"]) {
    assert.deepEqual(await walk(t, { job, event_name, dejavu: "false" }), { ran: inFull, failed: false });
    for (const answer of ["run", "", undefined, "odd", "passed"]) {
      const { ran, failed } = await walk(t, { job, event_name, dejavu: "true", answers: { [ask]: { outcome: "success", outputs: { answer } } } });
      const left = answer === "passed" && event_name === "pull_request";
      assert.deepEqual([ran, failed], [left ? [inFull[0], ask, leaveOut] : asked, false], `${event_name} ${answer}`);
    }
  }
  assert.equal(jobs[job].outputs["fully-tested-tree"], "${{ steps.test.outputs.repositories }}");
});

// ADM-304. Whatever Déjà vu knows, the images are built: the cluster and main need them.
test("the job image asks about its smoke tests, and only they can be left out", () => {
  const { steps } = jobs.image;
  const ask = steps.find((step) => step.name === "Ask Déjà vu");
  assert.deepEqual([ask.with.suites, ask.if, ask.id], ["images", "needs.plan.outputs.dejavu == 'true'", undefined], "no step can depend on the answer");
  for (const step of steps) assert.equal(step["continue-on-error"], undefined);
  assert.match(steps.find((step) => step.name === "Inspect role images").run, /dev\.adm\.release[^]*node image\/scan-secrets\.mjs/);
});

for (const [job, testStep, suite] of [["repositories", "Run the /repos tests", "repositories"], ["image", "Smoke test role images", "images"]])
  test(`in the job ${job} only the step that runs the tests gets Déjà vu's login`, () => {
    assert.deepEqual(stepsWithLogin(jobs[job]), [testStep]);
    const { run, env } = jobs[job].steps.find((step) => step.name === testStep);
    assert.equal(run, `node scripts/run-cluster-suite.mjs ${suite} $NO_SKIP`);
    assert.equal(env.NO_SKIP, "${{ github.event_name != 'pull_request' && '--no-skip' || '' }}");
  });

// It builds what is released, so it gets no login (ADM-304).
test("the job binaries has nothing to do with Déjà vu", () => {
  assert.deepEqual(jobs.binaries.permissions, { contents: "read" });
  assert.equal(jobs.binaries.defaults, undefined);
  assert.doesNotMatch(JSON.stringify(jobs.binaries.steps), /deja-vu|run-(cluster-)?suites?\.mjs/);
});

function stepsWithLogin({ defaults, steps }) {
  const login = { ACTIONS_ID_TOKEN_REQUEST_URL: "the-login", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "the-login" };
  const withLogin = [];
  for (const { name, run, shell = defaults.run.shell } of steps) {
    if (!run) continue;
    const [command, ...args] = shell.replace("{0}", "").trim().split(" ");
    const { status, stdout, stderr } = spawnSync(command, [...args, "-c", "env"], { encoding: "utf8", env: { PATH: process.env.PATH, KEPT: "1", ...login } });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^KEPT=1$/m);
    if (stdout.includes("the-login")) withLogin.push(name);
  }
  return withLogin;
}

test("in a cluster job only the step that runs the tests gets Déjà vu's login, and only through scripts/dejavu", () => {
  const { steps, outputs } = jobs.cluster;
  assert.deepEqual(stepsWithLogin(jobs.cluster), ["Test"]);
  const test = steps.find((step) => step.name === "Test");
  assert.equal(test.env.NO_SKIP, "${{ github.event_name != 'pull_request' && '--no-skip' || '' }}");
  assert.deepEqual(outputs, Object.fromEntries(clusterSuites.map((part) => [part, `\${{ steps.${test.id}.outputs.${part} }}`])));
  assert.deepEqual(jobs.cluster.strategy.matrix.include.map(({ part }) => part), clusterSuites);
});

// The suite's command is what counts as the same test, so nothing else may run under its name.
test("each cluster suite is the test file of its part, and its passes don't last", async () => {
  const { suites } = JSON.parse(await readFile("dejavu.json", "utf8"));
  for (const { part, tests } of jobs.cluster.strategy.matrix.include) {
    assert.deepEqual(suites[part].command, ["node", "--test", "--test-concurrency=1", tests]);
    assert.equal(suites[part].max_age_hours, 24, "they clone from github.com and pull images that aren't pinned");
  }
  // Tests there need the ones before them: the shared node cache, and Kueue once it is installed.
  for (const part of ["workspaces", "queue"]) assert.equal(suites[part].one_result, true, part);
});
