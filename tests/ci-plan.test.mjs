// What each run of build.yml does: a pull request tests, a merge to main only
// pushes images, and a release run tests everything first (ADM-191, ADM-305).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { clusterSuites } from "../scripts/ci.mjs";
import { useDejavu, needsBuild, needsCluster, plan, readDevImage } from "../scripts/ci-plan.mjs";

const { jobs, concurrency, on } = YAML.parse(await readFile(".github/workflows/build.yml", "utf8"));
const main = { event: "push", ref: "refs/heads/main" };
const everything = { image: true, binaries: true, verify: true, cluster: true };
const nothing = { image: false, binaries: false, verify: false, cluster: false };

// GitHub's expressions, for the operators this workflow uses. A value that is
// missing equals an empty text there, and format() fills in {0}.
const expression = (text, names) =>
  new Function(...names, "startsWith", "format", `return (${text.replace(/\.((?:[a-z]+-)+[a-z]+)/g, '["$1"]').replaceAll(" == ", " === ").replaceAll(" != ", " !== ")});`);
const starts = (value, prefix) => value.startsWith(prefix);
const format = (text, value) => text.replace("{0}", value);

// Whether GitHub starts a job. Every test ran on the planned tree, unless `named` says otherwise.
function runs(job, { event_name, ref = "refs/heads/main", reason = "", planned, outputs, results = {}, named = {}, cancelled = false }) {
  const plan = { tree: "", commit: "", digests: "", ...outputs };
  const full = { verify: { "fully-tested-tree": plan.tree }, repositories: { "fully-tested-tree": plan.tree }, cluster: { workspaces: plan.tree, queue: plan.tree, storage: plan.tree } };
  const needs = Object.fromEntries(
    [jobs[job].needs].flat().map((name) => [name, { result: results[name] ?? "success", outputs: name === "plan" ? plan : { ...full[name], ...named[name] } }]),
  );
  const names = ["github", "inputs", "needs", "cancelled", "always"];
  const values = [{ event_name, ref }, { "release-reason": reason, "planned-window": planned }, needs, () => cancelled, () => true];
  return Boolean(expression(jobs[job].if, names)(...values, starts, format));
}
const text = (outputs) => Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, String(value)]));

test("a pull request runs what its changes can affect", () => {
  const pull = (...files) => plan({ event: "pull_request", ref: "refs/pull/1/merge", files });
  assert.deepEqual(pull("README.md", "docs/operations.md"), nothing);
  assert.deepEqual(pull("tests/cli.rs", "image/browser.test.mjs", "packages/runner/test/x.test.mjs", "changes/A.md"), { ...everything, cluster: false });
  for (const path of [
    "src/main.rs", "image/Dockerfile", "image/adm-claude", "packages/runner/src/a.ts", "deploy/lifecycle/a.yaml",
    "tests/cluster/up.sh", ".github/workflows/build.yml", "package-lock.json", "something-new",
  ])
    assert.deepEqual(pull("tests/cli.rs", path), everything, path);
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

const tree = "abc", picked = { tree, commit: "def", digests: '{"adm-code":"sha256:1"}' };
const release = (run) => ({ outputs: { ...text(plan({ event: run.event_name, ref: "refs/heads/main", release: true, commit: "def" })), ...picked }, ...run });
const window = release({ event_name: "schedule" });
// The same window, started by hand (ADM-346).
const planned = release({ event_name: "workflow_dispatch", planned: true });
const urgent = release({ event_name: "workflow_dispatch", reason: "agents can't start" });
const tag = { event_name: "push", ref: "refs/tags/v1.0.0", outputs: { ...text(plan({ event: "push", ref: "refs/tags/v1.0.0" })), tree } };
// GitHub's result for a job that plan left out.
const left = (run) => Object.fromEntries(["image", "binaries", "verify", "cluster"].filter((name) => run.outputs[name] === "false").flatMap((name) => (name === "verify" ? ["verify", "repositories"] : name === "image" ? ["image", "promote"] : [name]).map((job) => [job, "skipped"])));

test("a merge to main pushes its images and does nothing else", () => {
  assert.deepEqual(plan(main), { ...nothing, image: true });
  const merge = { event_name: "push", outputs: { ...text(plan(main)), tree } };
  const results = { ...left(merge), promote: "success" };
  assert.equal(runs("promote", { ...merge, results }), true);
  for (const job of ["cluster", "release", "release-report"]) assert.equal(runs(job, { ...merge, results }), false, job);
  // Not even if every other job had run.
  assert.equal(runs("release", merge), false);
  for (const result of ["failure", "cancelled", "skipped"]) assert.equal(runs("promote", { ...merge, results: { ...results, image: result } }), false, result);
});

test("a window and an urgent release test everything on the picked commit, build no images, and an empty window does nothing", () => {
  for (const run of [window, planned, urgent]) {
    assert.deepEqual(plan({ event: run.event_name, ref: "refs/heads/main", release: true, commit: "def" }), { ...everything, image: false });
    const results = left(run);
    assert.deepEqual(results, { image: "skipped", promote: "skipped" });
    assert.equal(runs("cluster", { ...run, results }), true);
    assert.equal(runs("promote", { ...run, results }), false);
    assert.equal(runs("release", { ...run, results }), true);

    const empty = { ...run, outputs: { ...text(plan({ event: run.event_name, ref: "refs/heads/main", release: true, commit: "" })), tree, digests: "{}" } };
    assert.deepEqual([empty.outputs.verify, empty.outputs.binaries, empty.outputs.cluster, empty.outputs.image], ["false", "false", "false", "false"]);
    assert.equal(runs("release", { ...empty, results: left(empty) }), false);
    assert.equal(runs("release", empty), false);
  }
});

// The images are on GHCR before anything has tested them, so this is what keeps
// a red commit from being released.
test("a release needs this run's own tests, each on the whole of that commit", () => {
  for (const [name, run] of Object.entries({ window, planned, urgent, tag })) {
    const results = left(run);
    assert.equal(runs("release", { ...run, results }), true, name);
    for (const job of ["plan", "verify", "repositories", "binaries", "cluster", ...(run === tag ? ["promote"] : [])])
      for (const result of ["failure", "cancelled", "skipped"])
        assert.equal(runs("release", { ...run, results: { ...results, [job]: result } }), false, `${name}: ${job} ${result}`);
    // One that left a test out, or can't say, names no tree. Another tree is another commit.
    for (const said of ["", undefined, "abd"]) {
      assert.equal(runs("release", { ...run, results, named: { verify: { "fully-tested-tree": said } } }), false, `${name}: verify said ${said}`);
      assert.equal(runs("release", { ...run, results, named: { repositories: { "fully-tested-tree": said } } }), false, `${name}: repositories said ${said}`);
      for (const part of clusterSuites)
        assert.equal(runs("release", { ...run, results, named: { cluster: { [part]: said } } }), false, `${name}: ${part} said ${said}`);
    }
    assert.equal(runs("release", { ...run, results, outputs: { ...run.outputs, tree: "" }, named: { verify: { "fully-tested-tree": "" } } }), false, "nothing equals nothing");
    assert.equal(runs("release", { ...run, results, cancelled: true }), false);
    assert.equal(runs("release-report", { ...run, results, cancelled: true }), true, "someone is told");
  }
  assert.equal(runs("release", { ...window, results: left(window), ref: "refs/heads/feature" }), false);
  assert.equal(runs("release", { ...planned, results: left(planned), ref: "refs/heads/feature" }), false);
  assert.equal(runs("release", { ...urgent, results: left(urgent), ref: "refs/heads/feature" }), false);
  assert.equal(runs("release", { ...urgent, results: left(urgent), reason: "" }), false);
  // A version tag's images wait for verify.
  for (const job of ["verify", "repositories", "image"])
    assert.equal(runs("promote", { ...tag, results: { [job]: "failure" } }), false, job);
});

test("a planned window starts the same jobs as a scheduled one", () => {
  for (const cancelled of [false, true])
    for (const [job, { if: condition }] of Object.entries(jobs)) {
      if (!condition) continue;
      const [byHand, scheduled] = [planned, window].map((run) => runs(job, { ...run, results: left(run), cancelled }));
      assert.equal(byHand, scheduled, job);
    }
  const input = on.workflow_dispatch.inputs["planned-window"];
  assert.deepEqual([input.type, input.default, input.required], ["boolean", false, false]);
  // Any other manual run still scans and reports.
  for (const job of ["secrets", "tested"]) assert.equal(runs(job, { ...urgent, planned: false, results: left(urgent) }), true, job);
});

test("every job of a release run takes the picked commit, and its names", async () => {
  const at = (text, github, commit) =>
    text.replace(/\$\{\{(.*?)\}\}/g, (_, inner) => expression(inner, ["github", "needs"])(github, { plan: { outputs: { dejavu: "true", commit } } }, starts, format) ?? "");
  const schedule = { event_name: "schedule", sha: "newest", event: { pull_request: { head: {} } } };
  for (const name of ["verify", "repositories", "binaries", "cluster", "release"]) {
    const checkout = jobs[name].steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(at(checkout.with.ref, schedule, "def"), "def", name);
    assert.equal(at(checkout.with.ref, { ...schedule, event_name: "push" }, ""), "", `${name}: checkout's default`);
  }
  for (const name of ["binaries", "cluster", "release"]) {
    assert.equal(at(jobs[name].env.COMMIT, schedule, "def"), "def");
    assert.equal(at(jobs[name].env.COMMIT, schedule, ""), "newest");
    assert.doesNotMatch(JSON.stringify(jobs[name].steps), /GITHUB_SHA|github\.sha/, name);
  }
});

test("four windows a day, one release run at a time, and no merge loses its images to a later one", () => {
  assert.deepEqual(on.schedule, [{ cron: "15 5,11,17,23 * * *" }]);
  const values = ({ event_name, ref = "refs/heads/main", sha = "abc", reason = "", planned }) => [{ workflow: "Build", event_name, ref, sha }, { "release-reason": reason, "planned-window": planned }];
  const group = (run) => concurrency.group.replace(/\$\{\{(.*?)\}\}/g, (_, inner) => expression(inner, ["github", "inputs"])(...values(run), starts, format));
  const release = group({ event_name: "schedule" });
  assert.equal(group({ event_name: "workflow_dispatch", reason: "x" }), release);
  assert.equal(group({ event_name: "workflow_dispatch", planned: true }), release);
  const others = [
    { event_name: "push" }, { event_name: "push", sha: "abd" }, { event_name: "push", ref: "refs/tags/v1.0.0" }, { event_name: "workflow_dispatch" },
    { event_name: "workflow_dispatch", ref: "refs/heads/feature", reason: "x" }, { event_name: "pull_request", ref: "refs/pull/1/merge" },
  ].map(group);
  assert.equal(group({ event_name: "workflow_dispatch", ref: "refs/heads/feature", planned: true }), group({ event_name: "workflow_dispatch", ref: "refs/heads/feature" }));
  assert.equal(new Set([release, ...others]).size, others.length + 1, [release, ...others].join(" "));
  assert.equal(concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

// The pick script checks the reason and the branch before any other job starts,
// also when rerun-release.yml starts the run a second time.
test("a reason is refused before anything else runs, and an urgent release only takes main", async () => {
  const pick = jobs.plan.steps.find((step) => step.id === "pick");
  const picks = (event_name, reason, planned) => Boolean(expression(pick.if, ["github", "inputs"])({ event_name }, { "release-reason": reason, "planned-window": planned }, starts, format));
  assert.deepEqual([picks("schedule", ""), picks("workflow_dispatch", "x"), picks("workflow_dispatch", " "), picks("workflow_dispatch", "", true)], [true, true, true, true]);
  for (const event_name of ["push", "pull_request", "workflow_dispatch"]) assert.equal(picks(event_name, ""), false, event_name);
  assert.deepEqual(
    [pick.run, pick["continue-on-error"], pick.env.RELEASE_REASON, pick.env.RELEASE_PLANNED],
    ["node scripts/release-pick.mjs", undefined, "${{ inputs.release-reason }}", "${{ inputs.planned-window }}"],
  );
  assert.ok(jobs.plan.steps.indexOf(pick) < jobs.plan.steps.findIndex((step) => step.id === "plan"));
  assert.equal(jobs.plan.outputs.digests, "${{ steps.pick.outputs.digests }}");
  // The history and tags it needs. The number 0 would be false, as here.
  const depth = jobs.plan.steps[0].with["fetch-depth"].match(/^\$\{\{(.*)\}\}$/)[1];
  const deep = (event_name, reason = "", planned) => Number(expression(depth, ["github", "inputs"])({ event_name }, { "release-reason": reason, "planned-window": planned }, starts, format));
  assert.deepEqual([deep("schedule"), deep("workflow_dispatch", "", true), deep("workflow_dispatch", "x"), deep("pull_request"), deep("push"), deep("workflow_dispatch")], [0, 0, 0, 2, 2, 2]);
  // Whatever plan refuses, no job but the two scans and the report starts.
  for (const [name, job] of Object.entries(jobs))
    if (!["plan", "workflows-reviewed", "secrets", "tested", "release-report"].includes(name)) assert.ok([job.needs].flat().includes("plan"), name);
  for (const job of ["cluster", "promote", "release"])
    assert.equal(runs(job, { ...urgent, outputs: {}, results: { plan: "failure", verify: "skipped", repositories: "skipped", image: "skipped", promote: "skipped", binaries: "skipped", cluster: "skipped" } }), false, job);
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
  assert.ok(jobs.cluster.steps.some((step) => step.with?.name === uploaded.with.name && step.if === "env.LEFT_OUT != 'true' && needs.plan.outputs.commit == ''"));
  const start = jobs.image.steps.find((step) => step.run?.includes("tests/cluster/registry.sh"));
  assert.equal(start.if, "github.event_name != 'pull_request' || needs.plan.outputs.cluster == 'true'");
});

// ADM-243: the parts are one matrix job, whose result is a success only when
// every part's is, so tested and release need all of them.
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

  assert.equal(steps.length, 1);
});

// GitHub's part in a job: which steps run after each step's outcome, with the
// login in every step's environment. A step in `answers` ends as given there,
// and any other command isn't run, except the one that leaves the part out.
async function walk(t, { job = "cluster", event_name, dejavu, commit = "", answers = {} }) {
  const folder = await mkdtemp(join(tmpdir(), "adm-cluster-job-"));
  t.after(() => rm(folder, { recursive: true }));
  const variables = join(folder, "env");
  const env = {}, steps = {}, ran = [];
  let failed = false;
  for (const { id, name = "", uses, run, if: condition = "success()" } of jobs[job].steps) {
    const names = ["github", "needs", "inputs", "matrix", "env", "steps", "success", "failure"];
    const github = { event_name }, inputs = { "cluster-test": "", "repositories-runs": "1" };
    const values = [github, { plan: { outputs: { dejavu, commit } } }, inputs, { part: "storage" }, env, steps, () => !failed, () => failed];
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
  // A release run takes its images from GHCR, not from an artifact, and never leaves a part out.
  const fromGhcr = inFull.filter((_, at) => at !== 4);
  assert.deepEqual((await walk(t, { event_name: "schedule", dejavu: "true", commit: "def", answers: answered("passed") })).ran, [checkout, ask, ...fromGhcr.slice(1)]);
});

test("a release run's clusters get exactly the picked images, by digest", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "adm-cluster-images-"));
  t.after(() => rm(folder, { recursive: true }));
  const step = jobs.cluster.steps.find((step) => step.name === "Serve this build's images on this runner");
  assert.deepEqual(step.env, { DIGESTS: "${{ needs.plan.outputs.digests || '{}' }}" });
  const serve = async (digests, there = "") => {
    await rm(join(folder, "registry"), { recursive: true, force: true });
    await writeFile(join(folder, "calls"), "");
    await mkdir(join(folder, "tests/cluster"), { recursive: true });
    await writeFile(join(folder, "tests/cluster/registry.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(folder, "sudo"), `#!/bin/sh\necho "sudo $*" >> ${folder}/calls\n[ "$1" != tee ] || cat >/dev/null\n`, { mode: 0o755 });
    // Answers with the digest that was asked for, unless the test says another.
    await writeFile(join(folder, "docker"), `#!/bin/sh\necho "$*" >> ${folder}/calls\n[ "$3" != inspect ] || echo "\${THERE:-$(grep 'imagetools create' ${folder}/calls | tail -1 | cut -d@ -f2)}"\n`, { mode: 0o755 });
    const { status, stderr, stdout } = spawnSync("bash", ["-e", "-c", step.run], {
      cwd: folder, encoding: "utf8",
      env: { PATH: `${folder}:${process.env.PATH}`, RUNNER_TEMP: folder, GITHUB_REPOSITORY: "NWylynko/agentic-dev-machines", COMMIT: "0123456789abcdef", DIGESTS: JSON.stringify(digests), THERE: there },
    });
    return { status, said: stderr + stdout, calls: (await readFile(join(folder, "calls"), "utf8")).split("\n") };
  };
  const digests = { "adm-code": `sha256:${"a".repeat(64)}`, "adm-control": `sha256:${"b".repeat(64)}` };
  const served = await serve(digests);
  assert.equal(served.status, 0, served.said);
  assert.deepEqual(
    served.calls.filter((call) => call.includes("imagetools create")),
    Object.entries(digests).map(([role, digest]) => `buildx imagetools create --tag localhost:5000/nwylynko/agentic-dev-machines/${role}:sha-0123456789ab ghcr.io/nwylynko/agentic-dev-machines/${role}@${digest}`),
  );
  assert.ok(!served.calls.some((call) => call.includes("images.tar")));
  assert.notEqual((await serve(digests, "sha256:other")).status, 0);
  await writeFile(join(folder, "images.tar"), "");
  const artifact = await serve({});
  assert.equal(artifact.status, 0, artifact.said);
  assert.ok(artifact.calls.some((call) => call.includes("images.tar")));
  assert.ok(!artifact.calls.some((call) => call.includes("imagetools")));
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
