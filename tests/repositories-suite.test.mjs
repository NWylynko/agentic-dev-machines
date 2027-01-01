// The /repos file system tests in CI (ADM-288): the job `repositories` of
// build.yml, its image, and packages/repositories/test.sh, which runs them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";

const { jobs, on } = YAML.parse(
  await readFile(".github/workflows/build.yml", "utf8"),
);
const { suites } = JSON.parse(await readFile("dejavu.json", "utf8"));
const bake = await readFile("image/docker-bake.hcl", "utf8");
const dockerfile = await readFile("image/Dockerfile", "utf8");

// Runs test.sh with the real Go on a package with these tests.
async function suite(t, tests, { runs = "1", device = "/dev/null" } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "adm-repositories-suite-"));
  t.after(() => rm(folder, { recursive: true }));
  await copyFile("packages/repositories/test.sh", join(folder, "test.sh"));
  await writeFile(
    join(folder, "go.mod"),
    "module example.invalid/suite\n\ngo 1.26\n",
  );
  await writeFile(
    join(folder, "suite_test.go"),
    `package suite\n\nimport "testing"\n\n${tests}\n`,
  );
  const { status, stdout, stderr } = spawnSync(
    "bash",
    [join(folder, "test.sh"), "--every-test", runs],
    {
      encoding: "utf8",
      env: { ...process.env, FUSE_DEVICE: device },
    },
  );
  return { status, output: stdout + stderr };
}
const passes = "func TestPasses(t *testing.T) {}\n";

test("in CI the /repos suite fails for a failed test, a skipped one, none at all, and a missing FUSE device", async (t) => {
  const passed = await suite(t, passes, { runs: "2" });
  assert.equal(passed.status, 0, passed.output);
  assert.match(
    passed.output,
    /run 1 of 2 passed in \d+ s: 1 tests\n[^]*run 2 of 2 passed/,
  );

  const failed = await suite(
    t,
    `${passes}func TestFails(t *testing.T) { t.Error("broken") }`,
    { runs: "2" },
  );
  assert.notEqual(failed.status, 0);
  assert.match(failed.output, /broken/);
  assert.doesNotMatch(
    failed.output,
    /run 2 of 2/,
    "a failure is not run again",
  );

  // Go itself calls both of these a pass.
  const skipped = await suite(
    t,
    `${passes}func TestSkips(t *testing.T) { t.Run("inner", func(t *testing.T) { t.Skip("no device") }) }`,
  );
  assert.notEqual(skipped.status, 0);
  assert.match(skipped.output, /skipped a test:\n.*--- SKIP: TestSkips\/inner/);
  const none = await suite(t, "func helper(*testing.T) {}");
  assert.notEqual(none.status, 0);
  assert.match(none.output, /no test ran/);

  const absent = await suite(t, passes, { device: "/dev/no-such-device" });
  assert.notEqual(absent.status, 0);
  assert.match(absent.output, /can't open \/dev\/no-such-device/);
  assert.doesNotMatch(absent.output, /TestPasses/);
});

test("the number of runs is a whole number from 1 to 30", () => {
  for (const runs of [
    "",
    "0",
    "31",
    "100",
    "-1",
    "1.5",
    "2 ",
    "01",
    "x",
    "1; id",
    "$(id)",
    "1\n2",
  ]) {
    const { status, stderr } = spawnSync(
      "bash",
      ["packages/repositories/test.sh", "--every-test", runs],
      { encoding: "utf8" },
    );
    assert.equal(status, 2, JSON.stringify(runs));
    assert.match(stderr, /whole number from 1 to 30/);
  }
});

test("the repositories job runs the /repos suite as UID 1000 on every run that verify is planned for", () => {
  const job = jobs.repositories;
  assert.equal(job.if, "needs.plan.outputs.verify == 'true'");
  assert.equal(job.needs, "plan");
  assert.equal(job.container, undefined, "only the tests are privileged");
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|github\.token/);
  assert.deepEqual(
    job.steps.map((step) => step.uses?.split("@")[0] ?? step.name),
    [
      "actions/checkout",
      "NWylynko/deja-vu",
      "Leave the tests out",
      "actions/setup-node",
      "docker/setup-buildx-action",
      "docker/bake-action",
      "Run the /repos tests",
      "Repeat the /repos tests",
    ],
  );
  // The merge with main, also with Déjà vu: a pass counts for that same merge only.
  // A release run names its commit.
  assert.deepEqual(job.steps[0].with, { ref: "${{ needs.plan.outputs.commit }}", "persist-credentials": false });
  assert.equal(job.steps[5].with.targets, "repositories-test");
  for (const step of job.steps)
    assert.equal(step["continue-on-error"], undefined);
  assert.equal(
    job.steps[6].run,
    "node scripts/run-cluster-suite.mjs repositories $NO_SKIP",
  );
  // The input reaches the shell only as a variable.
  const run = job.steps[7];
  assert.equal(
    run.if,
    "github.event_name == 'workflow_dispatch' && inputs.repositories-runs != '1'",
  );
  assert.deepEqual(run.env, { RUNS: "${{ inputs.repositories-runs || '1' }}" });
  assert.equal(
    run.run,
    'docker run --rm --init --privileged --device /dev/fuse --user 1000:1000 repositories-test:ci "$RUNS"',
  );
  // The suite is the same command, once.
  assert.equal(
    suites.repositories.command.join(" "),
    run.run.replace('"$RUNS"', "1"),
  );
  assert.equal(on.workflow_dispatch.inputs["repositories-runs"].default, "1");
  // A manual run has room for 20. A planned window is no such run.
  assert.equal(
    job["timeout-minutes"],
    "${{ github.event_name == 'workflow_dispatch' && !inputs.planned-window && 75 || 15 }}",
  );
});

test("the image with the /repos tests is no role: nothing builds on it, publishes it or keeps a cache for it", () => {
  const stages = [...dockerfile.matchAll(/^FROM (\S+) AS (\S+)$/gm)].map(
    ([, base, name]) => ({ base, name }),
  );
  assert.equal(
    stages.find(({ name }) => name === "repositories-test").base,
    "adm-repositories",
    "the tests use what the sidecar ships",
  );
  assert.notEqual(
    stages.at(-1).name,
    "repositories-test",
    "a build without a target must not make it",
  );
  assert.doesNotMatch(
    dockerfile,
    /--from=repositories-test|^FROM repositories-test/m,
  );
  assert.match(bake, /^group "default" \{\n {2}targets = \["roles"\]\n\}$/m);
  assert.doesNotMatch(
    bake.match(/^target "roles" \{.*?^\}/ms)[0],
    /repositories-test/,
  );
  const target = bake.match(/^target "repositories-test" \{.*?^\}/ms)[0];
  assert.match(target, /cache-from/);
  assert.doesNotMatch(target, /cache-to|PUSH_REPO|push/);
});

test("npm run test:repositories runs the same script", async () => {
  assert.equal(
    JSON.parse(await readFile("package.json", "utf8")).scripts[
      "test:repositories"
    ],
    "packages/repositories/test.sh",
  );
});
