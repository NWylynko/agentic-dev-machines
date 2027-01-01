import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import YAML from "yaml";
import { neededGlibc, oldestGlibc, tooNew } from "../scripts/check-glibc.mjs";

const workflow = YAML.parse(await readFile(new URL("../.github/workflows/build.yml", import.meta.url), "utf8"));
const execute = promisify(execFile);
const assetNames = [
  "adm-linux-amd64.tar.gz", "adm-linux-arm64.tar.gz", "adm-darwin-amd64.tar.gz", "adm-darwin-arm64.tar.gz",
  "install.sh", "LICENSE", "adm-linux-amd64", "adm-linux-arm64", "adm-darwin-amd64", "adm-darwin-arm64",
  "adm-repositories-linux-amd64", "adm-repositories-linux-arm64", "SHA256SUMS", "CHANGELOG.md",
];
// History is oldest first. newerCommit is the later main commit, but its prefix
// sorts before olderCommit, so hexadecimal order cannot choose the default download.
const newerCommit = "0123456789ab" + "1".repeat(28);
const olderCommit = "fedcba987654" + "2".repeat(28);
const unrelatedCommit = "999999999999" + "9".repeat(28);
const roles = ["adm-bot", "adm-code", "adm-control", "adm-dev", "adm-repositories", "adm-workspace"];
const digestsOf = (commit) => Object.fromEntries(roles.map((role) => [role, `sha256:${createHash("sha256").update(role + commit).digest("hex")}`]));

async function assertFailure(promise, pattern) {
  const error = await promise.then(
    () => assert.fail("expected publish to fail"),
    (value) => value,
  );
  assert.match(error.stderr ?? "", pattern);
  return error;
}

async function releaseFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-publish-"));
  t.after(() => rm(directory, { recursive: true }));
  const commands = join(directory, "commands"),
    statePath = join(directory, "github.json");
  await mkdir(commands);
  await mkdir(join(directory, "dist"));
  // The release job runs in a full checkout of the build's commit: a git
  // repository with the release-notes script and the change notes it collects.
  const git = (...args) =>
    execute("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: directory });
  await mkdir(join(directory, "scripts"));
  await writeFile(join(directory, "scripts/release-notes.mjs"), await readFile("scripts/release-notes.mjs"));
  await mkdir(join(directory, "changes"));
  await writeFile(join(directory, "changes/TASK-1.md"), "feature\nRelease notes say what changed.\n");
  await writeFile(join(directory, ".gitignore"), "dist/\ncommands/\ngithub.json\nrelease-notes.md\n");
  await git("init", "-q", "-b", "main");
  await git("add", "-A");
  await git("commit", "-q", "-m", "fixture");
  await writeFile(
    statePath,
    JSON.stringify({ releases: {}, latest: null, commits: [olderCommit, newerCommit], creations: 0, images: {} }),
  );
  const gh = join(commands, "gh");
  await writeFile(
    gh,
    String.raw`#!/usr/bin/env python3
import json, os, pathlib, sys
arguments = sys.argv[1:]
state_path = pathlib.Path(os.environ["ADM_PUBLISH_STATE"])
state = json.loads(state_path.read_text())
def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)
def option(name):
    for index, argument in enumerate(arguments):
        if argument == name and index + 1 < len(arguments):
            return arguments[index + 1]
        if argument.startswith(name + "="):
            return argument.split("=", 1)[1]
    return None
def missing():
    print("gh: Not Found (HTTP 404)", file=sys.stderr)
    sys.exit(1)
if not arguments:
    fail("missing gh command")
if arguments[0] == "api":
    if state.get("apiFailure"):
        fail("GitHub API authentication failed (HTTP 403)")
    endpoint = arguments[1]
    expression = option("--jq")
    prefix = "repos/" + os.environ["GITHUB_REPOSITORY"] + "/"
    if not endpoint.startswith(prefix):
        fail("unexpected API repository: " + endpoint)
    path = endpoint[len(prefix):]
    if path == "releases/latest":
        if expression != ".tag_name":
            fail("unexpected latest jq: " + str(expression))
        tag = state.get("latest")
        release = None if tag is None else state["releases"].get(tag)
        if release is None:
            missing()
        print(tag)
    elif path.startswith("releases/tags/"):
        if expression != ".draft":
            fail("unexpected tag jq: " + str(expression))
        release = state["releases"].get(path[len("releases/tags/"):])
        if release is None:
            missing()
        print("true" if release.get("draft") else "false")
    elif path.startswith("compare/"):
        if expression != ".status":
            fail("unexpected compare jq: " + str(expression))
        base, head = path[len("compare/"):].split("...")
        commits = state["commits"]
        def resolve(ref):
            if ref == "main":
                return commits[-1]
            if ref in commits:
                return ref
            release = state["releases"].get(ref)
            if release is None:
                return None
            commit = release.get("commit", release.get("target"))
            return commit if commit in commits else None
        base_commit, head_commit = resolve(base), resolve(head)
        if base_commit is None or head_commit is None:
            print("diverged")
        elif commits.index(head_commit) > commits.index(base_commit):
            print("ahead")
        elif commits.index(head_commit) < commits.index(base_commit):
            print("behind")
        else:
            print("identical")
    else:
        fail("unexpected API endpoint: " + endpoint)
elif arguments[:2] == ["release", "create"]:
    if option("--repo") != os.environ["GITHUB_REPOSITORY"]:
        fail("release create requires explicit --repo without checkout")
    tag = arguments[2]
    if tag in state["releases"]:
        fail("release already exists; immutable assets cannot be replaced")
    target = option("--target")
    notes = option("--notes-file")
    latest = option("--latest")
    if not target:
        fail("release create requires --target")
    if not notes:
        fail("release create requires --notes-file")
    if latest not in ("true", "false"):
        fail("release must choose latest explicitly")
    assets = {pathlib.Path(argument).name: pathlib.Path(argument).read_text() for argument in arguments[3:] if argument.startswith("dist/")}
    state["releases"][tag] = {"target": target, "commit": target, "assets": assets, "body": pathlib.Path(notes).read_text(), "prerelease": "--prerelease" in arguments, "draft": "--draft" in arguments, "latestFlag": latest}
    state["creations"] += 1
    if latest == "true":
        state["latest"] = tag
    state_path.write_text(json.dumps(state))
    print("https://github.com/" + os.environ["GITHUB_REPOSITORY"] + "/releases/tag/" + tag)
else:
    fail("unexpected gh command: " + " ".join(arguments))
`,
  );
  await chmod(gh, 0o755);
  // Notes each tag that an image gets, and of which one.
  const docker = join(commands, "docker");
  await writeFile(
    docker,
    String.raw`#!/usr/bin/env python3
import json, os, pathlib, sys
arguments = sys.argv[1:]
if arguments[:3] != ["buildx", "imagetools", "create"] or "--tag" not in arguments:
    sys.exit("unexpected docker command: " + " ".join(arguments))
state_path = pathlib.Path(os.environ["ADM_PUBLISH_STATE"])
state = json.loads(state_path.read_text())
for index, argument in enumerate(arguments):
    if argument == "--tag":
        state["images"][arguments[index + 1].split("/")[-1]] = arguments[-1].split("/")[-1]
state_path.write_text(json.dumps(state))
`,
  );
  await chmod(docker, 0o755);
  const environment = {
    ...process.env,
    PATH: `${commands}:${process.env.PATH}`,
    ADM_PUBLISH_STATE: statePath,
    GITHUB_REPOSITORY: "NWylynko/agentic-dev-machines",
    GITHUB_EVENT_NAME: "push",
    GH_TOKEN: "fixture-token",
  };
  delete environment.GH_REPO;
  delete environment.GITHUB_TOKEN;
  const steps = ["Decide whether this build becomes latest", "Tag the released role images", "Publish GitHub release"].map((name) => {
    const step = workflow.jobs.release.steps.find((entry) => entry.name === name);
    assert.ok(step, `the release job has a step "${name}"`);
    return step;
  });
  return {
    async artifacts(label) {
      for (const platform of ["linux-amd64", "linux-arm64", "darwin-amd64", "darwin-arm64"]) {
        const platformDir = join(directory, "dist", `adm-${platform}`);
        await mkdir(platformDir, { recursive: true });
        for (const name of [`adm-${platform}.tar.gz`, `adm-${platform}`])
          await writeFile(join(platformDir, name), `${label}: ${name}\n`);
        if (platform.startsWith("linux-"))
          await writeFile(join(platformDir, `adm-repositories-${platform}`), `${label}: adm-repositories-${platform}\n`);
      }
      await writeFile(join(directory, "dist/adm-linux-amd64/install.sh"), `${label}: install.sh\n`);
      await writeFile(join(directory, "dist/adm-linux-amd64/LICENSE"), `${label}: LICENSE\n`);
      await execute(process.execPath, [resolve("scripts/assemble-release.mjs"), "--dist", join(directory, "dist")]);
    },
    async state(update) {
      const value = JSON.parse(await readFile(statePath, "utf8"));
      if (update) {
        update(value);
        await writeFile(statePath, JSON.stringify(value));
      }
      return value;
    },
    /** What the release job does for a commit, whose newest commit on main is another one. */
    async publish(commit, ref = "refs/heads/main", reason = "") {
      const output = join(directory, "commands/output");
      await writeFile(output, "");
      for (const step of steps) {
        const latest = (await readFile(output, "utf8")).match(/^latest=(.*)$/m)?.[1] ?? "";
        const values = { "${{ steps.latest.outputs.latest }}": latest, "${{ inputs.release-reason }}": reason, "${{ needs.plan.outputs.digests || needs.image.outputs.digests }}": JSON.stringify(digestsOf(commit)) };
        const env = Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => [name, values[value] ?? value]));
        await execute("bash", ["-e", "-o", "pipefail", "-c", step.run], {
          cwd: directory,
          env: {
            ...environment,
            ...env,
            GH_TOKEN: "fixture-token",
            GITHUB_OUTPUT: output,
            COMMIT: commit,
            GITHUB_SHA: "f".repeat(40),
            GITHUB_REF: ref,
            GITHUB_REF_NAME: basename(ref),
            GITHUB_REF_TYPE: ref.startsWith("refs/tags/") ? "tag" : "branch",
          },
        });
      }
    },
  };
}

test("every workflow action is pinned to a full commit SHA", async () => {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const files = (await readdir(directory)).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.includes("build.yml"));
  let count = 0;
  for (const file of files) {
    const { jobs } = YAML.parse(await readFile(new URL(file, directory), "utf8"));
    for (const [name, job] of Object.entries(jobs))
      for (const { uses } of [job, ...(job.steps ?? [])]) {
        if (!uses) continue;
        count += 1;
        assert.match(uses, /^[\w.-]+(\/[\w.-]+)+@[0-9a-f]{40}$/, `${file} job ${name}: pin ${uses} to a commit SHA`);
      }
  }
  assert.ok(count > 0, "the workflows use actions");
});

// ADM-208. A job's permissions can't depend on the event, so a job that may
// write must not run at all for a pull request or a trial: promote only for a push
// to main or a version tag, release as tests/ci-plan.test.mjs goes through.
// The jobs with tests and the one for deleted branches also log in to Déjà vu, which changes
// nothing in this repository (ADM-242).
test("only promote and release may publish, only rerun may start jobs again, only the jobs named here may log in to Déjà vu, and every job names its permissions", async () => {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const writers = {};
  for (const file of (await readdir(directory)).filter((name) => /\.ya?ml$/.test(name))) {
    const { jobs, on, permissions } = YAML.parse(await readFile(new URL(file, directory), "utf8"));
    assert.ok(!JSON.stringify(on).includes("pull_request_target"), `${file}: a stranger's code would get this repository's login`);
    assert.deepEqual(permissions, {}, `${file}: a job gets only what it asks for`);
    for (const [name, job] of Object.entries(jobs)) {
      assert.equal(typeof job.permissions, "object", `${file} job ${name} names its permissions`);
      const writes = Object.entries(job.permissions).filter(([, access]) => access !== "read" && access !== "none");
      if (writes.length) writers[`${file} ${name}`] = Object.fromEntries(writes);
      for (const step of job.steps)
        if (step.uses?.startsWith("actions/checkout@"))
          assert.equal(step.with?.["persist-credentials"], false, `${file} job ${name}: the checkout keeps no token`);
    }
  }
  assert.deepEqual(writers, {
    "build.yml verify": { "id-token": "write" },
    "build.yml cluster": { "id-token": "write" },
    "build.yml repositories": { "id-token": "write" },
    "build.yml image": { "id-token": "write" },
    "cluster-tests.yml cluster-tests": { "id-token": "write" },
    "deleted-branches.yml report": { "id-token": "write" },
    "build.yml promote": { packages: "write" },
    "build.yml release": { contents: "write", packages: "write" },
    "rerun-release.yml rerun": { actions: "write" },
  });
  assert.match(workflow.jobs.promote.if, /^!cancelled\(\) && github\.event_name == 'push' &&/);
  assert.deepEqual(Object.keys(workflow.on).sort(), ["pull_request", "push", "schedule", "workflow_dispatch"]);
  const { report, ...others } = YAML.parse(await readFile(new URL("deleted-branches.yml", directory), "utf8")).jobs;
  assert.deepEqual(Object.keys(others), ["switch"]);
  assert.deepEqual([report.needs, report.if], ["switch", "needs.switch.outputs.dejavu == 'true'"], "with the switch off, nothing is reported");
  assert.deepEqual(report.steps.map((step) => step.uses?.split("@")[0]), ["NWylynko/deja-vu/deleted-branch"], "it runs none of this repository's code");
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.push.tags, ["v[0-9]*"]);
});

// ADM-305. The workflow runs for every run of Build that ends, a pull request's
// too, and with a login that may start jobs. So the condition is what protects it.
test("a failed release run of main is started again once, and no other run ever is", async () => {
  const file = YAML.parse(await readFile(".github/workflows/rerun-release.yml", "utf8"));
  assert.deepEqual(file.on, { workflow_run: { workflows: [workflow.name], types: ["completed"] } });
  assert.deepEqual(Object.keys(file.jobs), ["rerun"]);
  const { rerun } = file.jobs;

  const repository = { id: 7 };
  const failed = {
    id: 42, path: ".github/workflows/build.yml", event: "schedule", head_branch: "main", conclusion: "failure",
    run_attempt: 1, display_title: "Build", repository, head_repository: { id: 7 },
  };
  const urgent = { ...failed, event: "workflow_dispatch", display_title: "Urgent release: agents can't start" };
  // The same window, started by hand (ADM-346).
  const planned = { ...failed, event: "workflow_dispatch", display_title: "Release window" };
  const condition = new Function("github", "startsWith", `return (${rerun.if});`);
  const starts = (run, run_attempt = "1") =>
    condition({ event: { workflow_run: run, repository }, run_attempt }, (text, start) => text.toLowerCase().startsWith(start.toLowerCase()));
  assert.equal(starts(failed), true);
  assert.equal(starts(urgent), true);
  assert.equal(starts(planned), true);
  // The name that build.yml gives a run. GitHub makes up its own for an empty one.
  const title = ({ event_name, ref = "refs/heads/main", reason = "", planned }) =>
    new Function("github", "inputs", "format", `return ${workflow["run-name"].match(/^\$\{\{(.*)\}\}$/s)[1].replace(/inputs\.([a-z]+-[a-z]+)/g, 'inputs["$1"]')};`)(
      { event_name, ref }, { "release-reason": reason, "planned-window": planned }, (text, value) => text.replace("{0}", value),
    );
  assert.equal(title({ event_name: "workflow_dispatch", reason: "agents can't start" }), urgent.display_title);
  assert.equal(title({ event_name: "schedule" }), "Release window");
  assert.equal(title({ event_name: "workflow_dispatch", planned: true }), planned.display_title);
  for (const other of [{ event_name: "push" }, { event_name: "pull_request" }, { event_name: "workflow_dispatch" }, { event_name: "workflow_dispatch", ref: "refs/heads/feature", reason: "x" }, { event_name: "workflow_dispatch", ref: "refs/heads/feature", planned: true }])
    assert.equal(title(other), "", JSON.stringify(other));
  for (const [why, run] of Object.entries({
    "a second failure": { ...failed, run_attempt: 2 },
    "a second failure of an urgent release": { ...urgent, run_attempt: 2 },
    "a second failure of a planned window": { ...planned, run_attempt: 2 },
    "a planned window outside main": { ...planned, head_branch: "feature" },
    "a pull request with a window's title": { ...planned, event: "pull_request" },
    "a merge with a window's title": { ...planned, event: "push" },
    "a cancelled run": { ...failed, conclusion: "cancelled" },
    "a green run": { ...failed, conclusion: "success" },
    "a skipped run": { ...failed, conclusion: "skipped" },
    "a pull request": { ...failed, event: "pull_request", head_branch: "feature" },
    "a pull request from a fork's main": { ...failed, event: "pull_request", head_repository: { id: 8 } },
    "a pull request with a release's title": { ...urgent, event: "pull_request" },
    "a fork's run": { ...failed, head_repository: { id: 8 } },
    "a merge": { ...failed, event: "push" },
    "a manual run without a reason": { ...urgent, display_title: "Build" },
    "a trial on a branch": { ...urgent, head_branch: "feature" },
    "another workflow with the same name": { ...failed, path: ".github/workflows/other.yml" },
  }))
    assert.equal(starts(run), false, why);
  assert.equal(starts(failed, "2"), false, "starting this job again doesn't give the release a third try");

  // It runs none of the repository's code, and the run's texts reach no shell.
  assert.deepEqual(rerun.steps.map((step) => step.uses), [undefined]);
  const [{ run, env }] = rerun.steps;
  assert.deepEqual(env, { GH_TOKEN: "${{ github.token }}", REPO: "${{ github.repository }}", RUN_ID: "${{ github.event.workflow_run.id }}" });
  assert.doesNotMatch(run, /\$\{\{/);
  assert.match(run, /gh api --method POST "repos\/\$REPO\/actions\/runs\/\$RUN_ID\/rerun-failed-jobs"/);
});

test("promote runs no code of the repository, and says so when the run's images have expired", async () => {
  const { steps } = workflow.jobs.promote;
  for (const step of steps) {
    assert.doesNotMatch(step.uses ?? "", /^actions\/checkout@|^\.\//);
    assert.doesNotMatch(step.run ?? "", /\b(npm|npx|node)\b|scripts\/|tests\/|\$\{\{/);
  }
  const uploaded = workflow.jobs.image.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@")).with;
  const download = steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"));
  assert.deepEqual(steps[download].with, { name: uploaded.name, path: "${{ runner.temp }}" }, "only this run's own artifact");
  assert.equal(steps[download + 1].if, `failure() && steps.${steps[download].id}.outcome == 'failure'`);
  assert.match(steps[download + 1].run, /::error::.*7 days/s);
  assert.match(uploaded["retention-days"], /== 'push' && 7 \|\| 1/);
  // The same registry that the image job filled.
  const pinned = /docker\.io\/library\/registry:\S+/;
  assert.equal(
    pinned.exec(steps.map((step) => step.run ?? "").join("\n"))[0],
    pinned.exec(await readFile("tests/cluster/registry.sh", "utf8"))[0],
  );
  const names = steps.map((step) => step.name);
  assert.ok(names.indexOf("Check the images against their digests") < names.indexOf("Log in to GHCR"));
  assert.ok(names.indexOf("Log in to GHCR") < names.indexOf("Push and tag the tested images"));
});

test("promote pushes exactly the images the image job recorded, and nothing when anything differs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-promote-"));
  t.after(() => rm(directory, { recursive: true }));
  const repository = "nwylynko/agentic-dev-machines", tag = "sha-0123456789ab";
  const fake = (name, source) => writeFile(join(directory, name), `#!/usr/bin/env python3\n${source}`, { mode: 0o755 });
  // The registry with the artifact's files: a catalog, and a manifest per role.
  await fake("curl", `import json, os, sys
state = json.loads(os.environ["REGISTRY"])
path = sys.argv[-1].split("/v2/", 1)[1]
if path == "": sys.exit(0)
if path.startswith("_catalog"): print(json.dumps({"repositories": sorted("${repository}/" + role for role in state)})); sys.exit(0)
role = path.split("/")[2]
assert path == "${repository}/" + role + "/manifests/${tag}", path
sys.stdout.write(state[role])
`);
  await fake("docker", `import os, sys
arguments = sys.argv[1:]
open(os.environ["CALLS"], "a").write(" ".join(arguments) + "\\n")
if arguments[:3] == ["buildx", "imagetools", "inspect"]:
    made = [call for call in open(os.environ["CALLS"]).read().splitlines() if "imagetools create" in call and " " + arguments[3] + " " in call]
    if made: print(os.environ.get("PUBLISHED") or made[-1].split("@")[1])
    elif os.environ.get("THERE"): print(os.environ["THERE"])
    else: sys.exit(os.environ.get("REGISTRY_SAYS") or "ERROR: " + arguments[3] + ": not found")
`);
  await fake("sudo", "");
  const digestOf = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const images = Object.fromEntries(roles.map((role) => [role, `manifest of ${role}`]));
  const digests = Object.fromEntries(roles.map((role) => [role, digestOf(images[role])]));
  const step = (name) => workflow.jobs.promote.steps.find((entry) => entry.name === name).run;
  let runs = 0;
  const promote = async (registry, recorded, published = "", more = {}) => {
    const temporary = join(directory, `run-${++runs}`);
    await mkdir(temporary);
    const calls = join(temporary, "calls");
    await writeFile(calls, "");
    await writeFile(join(temporary, "images.tar"), "");
    const env = {
      PATH: `${directory}:${process.env.PATH}`, RUNNER_TEMP: temporary, GITHUB_STEP_SUMMARY: join(temporary, "summary"),
      GITHUB_REPOSITORY: "NWylynko/agentic-dev-machines", GITHUB_SHA: newerCommit,
      REGISTRY: JSON.stringify(registry), DIGESTS: JSON.stringify(recorded), CALLS: calls, PUBLISHED: published, GITHUB_REF_TYPE: "branch", ...more,
    };
    let result;
    for (const name of ["Check the images against their digests", "Push and tag the tested images"]) {
      result = spawnSync("bash", ["-e", "-c", step(name)], { env, encoding: "utf8" });
      if (result.status !== 0) break;
    }
    const pushed = (await readFile(calls, "utf8")).split("\n").filter((call) => call.includes("imagetools create"));
    return { ...result, pushed };
  };

  const good = await promote(images, digests);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(
    good.pushed.sort(),
    roles.map((role) => `buildx imagetools create --tag ghcr.io/${repository}/${role}:${tag} localhost:5000/${repository}/${role}@${digests[role]}`),
  );

  const { "adm-dev": _, ...five } = images;
  const { "adm-dev": __, ...fiveDigests } = digests;
  for (const [what, registry, recorded] of [
    ["another image under a role's tag", { ...images, "adm-code": "something else" }, digests],
    ["an image nobody recorded", { ...images, extra: "manifest" }, digests],
    ["a missing image", five, digests],
    ["a role without a digest", images, fiveDigests],
    ["no digests", images, {}],
  ]) {
    const refused = await promote(registry, recorded);
    assert.notEqual(refused.status, 0, what);
    assert.match(refused.stdout, /^::error::/m, what);
    assert.deepEqual(refused.pushed, [], `${what}: nothing is pushed`);
  }
  // The release of this commit names its images by this tag, and a rebuild was
  // tested by nobody. A version tag's run tests its own before they replace them.
  const again = await promote(images, digests, "", { THERE: digestOf("released") });
  assert.notEqual(again.status, 0);
  assert.match(again.stdout, /^::error::.*already/m);
  assert.deepEqual(again.pushed, []);
  assert.equal((await promote(images, digests, "", { THERE: digestOf("released"), GITHUB_REF_TYPE: "tag" })).status, 0);
  const down = await promote(images, digests, "", { REGISTRY_SAYS: "ERROR: 502 Bad Gateway" });
  assert.notEqual(down.status, 0, "no answer is not a free tag");
  assert.deepEqual(down.pushed, []);
  const altered = await promote(images, digests, digestOf("altered"));
  assert.notEqual(altered.status, 0);
  assert.match(altered.stdout, /::error::/);
});

test("a pull request that changes how CI decides needs the workflows-reviewed label", async (t) => {
  const job = workflow.jobs["workflows-reviewed"];
  assert.equal(job.if, "github.event_name == 'pull_request'");
  assert.equal(job.needs, undefined, "what plan answers can't leave it out");
  assert.deepEqual(job.permissions, { contents: "read", "pull-requests": "read" });
  assert.deepEqual(job.steps.map((step) => step.uses?.split("@")[0]), ["actions/checkout", undefined]);
  assert.equal(job.steps[0].with["fetch-depth"], 2);

  const directory = await mkdtemp(join(tmpdir(), "adm-reviewed-"));
  t.after(() => rm(directory, { recursive: true }));
  const commands = join(directory, "commands"), repository = join(directory, "repository");
  await mkdir(commands);
  await mkdir(repository);
  await writeFile(
    join(commands, "gh"),
    `#!/bin/sh\n[ "$2" = "repos/o/r/issues/7/labels?per_page=100" ] || exit 9\n[ "$LABELS" = down ] && exit 1\nprintf '%s\\n' $LABELS\n`,
    { mode: 0o755 },
  );
  const git = (...args) =>
    execute("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: repository });
  await git("init", "-q", "-b", "main");
  const change = async (path) => {
    await mkdir(join(repository, path, ".."), { recursive: true });
    await writeFile(join(repository, path), `${Math.random()}\n`);
  };
  await change("README.md");
  await change(".github/workflows/old.yml");
  await git("add", "-A");
  await git("commit", "-q", "-m", "main");
  const check = (labels) =>
    spawnSync("bash", ["-e", "-c", job.steps[1].run], {
      cwd: repository, encoding: "utf8",
      env: { PATH: `${commands}:${process.env.PATH}`, LABELS: labels, REPO: "o/r", PR: "7" },
    });
  const commit = async (edit) => {
    await git("reset", "-q", "--hard", "main");
    await git("switch", "-q", "--detach", "main");
    await edit();
    await git("add", "-A");
    await git("commit", "-q", "-m", "pull request");
  };
  await commit(() => change("src/main.rs"));
  assert.equal(check("down").status, 0, "other changes need no label");
  for (const path of [
    ".github/workflows/build.yml", ".github/workflows/new.yaml", ".github/actions/setup/action.yml",
    ".gitleaks.toml", ".gitleaksignore", "scripts/ci-plan.mjs", ".dev-image",
  ]) {
    await commit(() => change(path));
    const refused = check("bug workflows-reviewed-not");
    assert.equal(refused.status, 1, path);
    assert.match(refused.stdout, /::error::.*workflows-reviewed/, path);
    assert.ok(refused.stdout.includes(path));
    assert.equal(check("bug workflows-reviewed").status, 0, path);
    assert.notEqual(check("down").status, 0, `${path}: GitHub didn't answer`);
  }
  await commit(() => git("mv", ".github/workflows/old.yml", "old.yml"));
  assert.equal(check("").status, 1, "a workflow moved away");
});

test("gitleaks, pinned by checksum, scans the full history of every pull request", async () => {
  const job = workflow.jobs.secrets;
  assert.equal(job.if, "github.event_name != 'push' && github.event_name != 'schedule' && !inputs.planned-window");
  assert.equal(job.needs, undefined, "what plan answers can't leave it out");
  assert.deepEqual(job.permissions, { contents: "read" });
  assert.equal(job.steps[0].with["fetch-depth"], 0);
  const scripts = job.steps.map((step) => step.run ?? "").join("\n");
  assert.match(job.env.GITLEAKS_SHA256, /^[0-9a-f]{64}$/);
  assert.match(scripts, /sha256sum --check/);
  // Merges by what they add themselves: a finding in a commit is then never
  // repeated under the pull request's temporary merge commit.
  assert.match(scripts, /gitleaks" git .*--redact=100 .*--ignore-gitleaks-allow .*--log-opts="--diff-merges=remerge HEAD"/);
  assert.doesNotMatch(scripts, /\|\| true/);
  // Single findings only, each in one commit: no path or rule is let off.
  const ignored = (await readFile(".gitleaksignore", "utf8")).split("\n").filter((line) => line && !line.startsWith("#"));
  assert.equal(ignored.length, 4);
  for (const line of ignored) assert.match(line, /^[0-9a-f]{40}:[^:*]+:generic-api-key:\d+$/);
});

test("Linux release binaries ask for no glibc newer than ADM supports, weak versions included", async () => {
  // `readelf --version-info` of adm linked on ubuntu-24.04 (ADM-222).
  const linkedOnTheRunner = `Version needs section '.gnu.version_r' contains 2 entries:
  0x0010:   Name: GCC_3.0  Flags: none  Version: 12
  0x0040:   Name: GLIBC_2.39  Flags: WEAK  Version: 9
  0x0050:   Name: GLIBC_2.4  Flags: none  Version: 3
  0x0060:   Name: GLIBC_2.34  Flags: none  Version: 4
  0x0070:   Name: GLIBC_2.2.5  Flags: none  Version: 2`;
  assert.deepEqual(neededGlibc(linkedOnTheRunner), ["2.2", "2.4", "2.34", "2.39"]);
  assert.deepEqual(tooNew(neededGlibc(linkedOnTheRunner)), ["2.39"]);
  assert.deepEqual(tooNew(["2.4", oldestGlibc]), []);
  // The binary that is checked is the one that is packaged.
  const steps = workflow.jobs.binaries.steps.map((step) => step.run ?? "");
  const build = steps.findIndex((run) => run.includes("node scripts/check-glibc.mjs target/release/adm\n"));
  const packaged = steps.findIndex((run) => run.includes("--adm target/release/adm"));
  assert.ok(build >= 0 && packaged > build);
  // The installation guide names the same version.
  assert.ok((await readFile("docs/installation.md", "utf8")).includes(`glibc ${oldestGlibc} or newer`));
});

// ADM-311: until adm leaves an installation made by Helm alone (ADM-312), one could
// meet an adm setup that overwrites it. ADM-313 publishes the chart and changes this.
test("the Helm chart is built with every release and published nowhere", async () => {
  const chart = '--chart "$RUNNER_TEMP/adm-chart" \\';
  assert.ok(workflow.jobs.binaries.steps.some(({ run }) => run?.includes(chart)));
  // Not in dist, the folder that the job uploads.
  const folder = new URL("../.github/workflows/", import.meta.url);
  const mentions = [];
  for (const file of await readdir(folder))
    for (const line of (await readFile(new URL(file, folder), "utf8")).split("\n"))
      if (/chart|helm/i.test(line) && !line.trim().startsWith("#")) mentions.push(line.trim());
  assert.deepEqual(mentions, [chart]);
});

test("the release job reads the whole history and writes notes from scripts/release-notes.mjs", () => {
  const steps = workflow.jobs.release.steps;
  const checkout = steps.find((entry) => entry.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with?.["fetch-depth"], 0, "previous release tags must be in the checkout");
  const publish = steps.find((entry) => entry.name === "Publish GitHub release").run;
  const notes = publish.indexOf('node scripts/release-notes.mjs --tag "$tag" --reason="$REASON" > release-notes.md');
  const install = publish.indexOf("## Install or update");
  assert.ok(notes >= 0 && install > notes, "What's new is written before the install section");
  assert.match(publish, /cat >> release-notes\.md <<EOF/);
  assert.match(publish, /node scripts\/release-notes\.mjs --all --tag "\$tag" > dist\/release\/CHANGELOG\.md/);
  assert.match(publish, /dist\/release\/CHANGELOG\.md/);
});

test("pull requests, and only pull requests, must add a change note when they touch shipped code", () => {
  const job = workflow.jobs["change-note"];
  assert.ok(job, "a change-note job exists");
  assert.equal(job.if, "github.event_name == 'pull_request' && needs.plan.outputs.image == 'true'");
  assert.equal(job.needs, "plan");
  const checkout = job.steps.find((entry) => entry.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with?.["fetch-depth"], 0);
  const run = job.steps.map((entry) => entry.run ?? "").join("\n");
  assert.match(run, /node scripts\/release-notes\.mjs --check "\$BASE" --shipped src\/,packages\/,image\/,deploy\/,install\.sh/);
  const step = job.steps.find((entry) => entry.run?.includes("--check"));
  assert.equal(step.env?.BASE, "${{ github.event.pull_request.base.sha }}");
  for (const name of ["release", "promote", "cluster"])
    assert.ok(!(workflow.jobs[name].needs ?? []).includes("change-note"), `${name} does not wait for a PR-only job`);
});

test("only the release job tags latest, after every test, with one decision for the images and the GitHub release", () => {
  const release = workflow.jobs.release;
  // tests/ci-plan.test.mjs goes through its condition.
  assert.deepEqual(release.needs, ["plan", "verify", "repositories", "image", "promote", "binaries", "cluster"]);
  assert.deepEqual(workflow.jobs.promote.needs, ["plan", "verify", "repositories", "image"]);
  assert.deepEqual(workflow.jobs.cluster.needs, ["plan", "image", "binaries"]);
  const promoteScript = workflow.jobs.promote.steps.map((entry) => entry.run ?? "").join("\n");
  assert.doesNotMatch(promoteScript, /tags=.*latest/, "only a cluster-tested build is tagged latest");
  const releaseSteps = release.steps.map((entry) => entry.name);
  const order = ["Decide whether this build becomes latest", "Tag the released role images", "Publish GitHub release"].map((name) => releaseSteps.indexOf(name));
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], "one decision, for the images and the GitHub release");
  const imageSteps = workflow.jobs.image.steps.map((entry) => entry.name);
  assert.ok(
    imageSteps.indexOf("Build role images") < imageSteps.indexOf("Inspect role images") &&
      imageSteps.indexOf("Inspect role images") < imageSteps.indexOf("Smoke test role images") &&
      imageSteps.indexOf("Smoke test role images") < imageSteps.indexOf("Record the tested images by digest"),
    "the image job hands on only images that passed the smoke tests",
  );
  assert.ok(
    imageSteps.indexOf("Name the release the images are labelled with") < imageSteps.indexOf("Build role images"),
    "the tested images carry the same release label as the pushed ones",
  );
  const platforms = workflow.jobs.binaries.strategy.matrix.include.map((entry) => entry.platform).sort();
  assert.deepEqual(platforms, ["darwin-amd64", "darwin-arm64", "linux-amd64", "linux-arm64"]);
  assert.ok(release.steps.some((entry) => entry.name === "Assemble all platform assets and checksums"));
});

test("main publishes a complete immutable release and rerunning keeps its existing assets", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("first build");
  await fixture.publish(newerCommit);
  let state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  const release = state.releases[state.latest];
  assert.equal(release.target, newerCommit);
  assert.equal(release.latestFlag, "true");
  assert.equal(release.prerelease, false);
  assert.equal(release.draft, false);
  assert.deepEqual(Object.keys(release.assets).sort(), [...assetNames].sort());
  for (const role of ["adm-control", "adm-repositories", "adm-workspace", "adm-code", "adm-bot", "adm-dev"])
    assert.match(release.body, new RegExp(`agentic-dev-machines/${role}:sha-0123456789ab`));
  assert.match(release.body, /releases\/download\/sha-0123456789ab\/install\.sh/);
  // What's new comes first, above the install section, and the full changelog
  // is attached as an asset (never committed by CI).
  assert.match(release.body, /^## What's new\n\n### New\n\n- Release notes say what changed\.\n\n## Install or update\n/);
  assert.match(release.assets["CHANGELOG.md"], /^# Changelog\n\n## sha-0123456789ab \(\d{4}-\d{2}-\d{2}\)\n\n### New\n\n- Release notes say what changed\.\n/);
  await fixture.artifacts("rerun must not replace published bytes");
  await fixture.publish(newerCommit);
  state = await fixture.state();
  assert.equal(state.creations, 1);
  assert.deepEqual(state.releases[state.latest], release);
});

test("an urgent release's notes open with its reason, and the reason reaches no command", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("urgent");
  const reason = '--all $(touch ran) "agents" can\'t start; \\';
  await fixture.publish(newerCommit, "refs/heads/main", reason);
  const { body } = (await fixture.state()).releases["sha-0123456789ab"];
  assert.ok(body.startsWith(`**Urgent release:** ${reason}\n\n## What's new\n`), body);
  for (const job of Object.values(workflow.jobs))
    for (const { run } of job.steps) assert.doesNotMatch(run ?? "", /inputs\.(release-reason|planned-window)/);
});

test("a later main build becomes the default download without changing the previous release", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("older");
  await fixture.publish(olderCommit);
  const previous = (await fixture.state()).releases["sha-fedcba987654"];
  await fixture.artifacts("newer");
  await fixture.publish(newerCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.releases["sha-0123456789ab"].latestFlag, "true");
  assert.equal(state.releases["sha-0123456789ab"].target, newerCommit);
  assert.equal(state.releases["sha-0123456789ab"].assets["install.sh"], "newer: install.sh\n");
  assert.deepEqual(state.releases["sha-fedcba987654"], previous);
});

test("an older main build keeps its own release without moving the newer default download", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("newer");
  await fixture.publish(newerCommit);
  await fixture.artifacts("older");
  await fixture.publish(olderCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.creations, 2);
  assert.equal(state.releases["sha-fedcba987654"].latestFlag, "false");
  assert.equal(state.releases["sha-fedcba987654"].target, olderCommit);
  assert.match(state.releases["sha-fedcba987654"].assets.SHA256SUMS, /adm-darwin-arm64\.tar\.gz/);
  assert.match(state.releases["sha-0123456789ab"].assets.SHA256SUMS, /adm-darwin-arm64\.tar\.gz/);
  assert.notEqual(
    state.releases["sha-fedcba987654"].assets.SHA256SUMS,
    state.releases["sha-0123456789ab"].assets.SHA256SUMS,
  );
});

// ADM-305: re-running an old main run used to move the images back, because only
// the GitHub release looked at which commit is newer. A v* tag moved them too.
test("the images' latest moves only together with the default download, never back and never for a version tag", async (t) => {
  const fixture = await releaseFixture(t);
  const tagsOf = async () => (await fixture.state()).images;
  await fixture.artifacts("newer");
  await fixture.publish(newerCommit);
  const image = (role, commit) => `${role}@${digestsOf(commit)[role]}`;
  const newest = Object.fromEntries(roles.map((role) => [`${role}:latest`, image(role, newerCommit)]));
  assert.deepEqual(await tagsOf(), newest);

  await fixture.artifacts("an old run, started again");
  await fixture.publish(olderCommit);
  assert.deepEqual(await tagsOf(), newest);

  await fixture.artifacts("version");
  await fixture.publish(olderCommit, "refs/tags/v1.2.3");
  const version = roles.flatMap((role) => [[`${role}:1.2.3`, image(role, olderCommit)], [`${role}:v1.2.3`, image(role, olderCommit)]]);
  assert.deepEqual(await tagsOf(), { ...newest, ...Object.fromEntries(version) });
  assert.equal((await fixture.state()).latest, "sha-0123456789ab");

  await fixture.artifacts("a run of the newest commit, started again");
  await fixture.publish(newerCommit);
  assert.deepEqual(await tagsOf(), { ...newest, ...Object.fromEntries(version) });
});

test("a main build unrelated to the current default publishes without replacing it", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("current");
  await fixture.publish(newerCommit);
  await fixture.artifacts("unrelated");
  await fixture.publish(unrelatedCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.releases["sha-999999999999"].latestFlag, "false");
  assert.equal(state.releases["sha-999999999999"].target, unrelatedCommit);
});

test("a main build replaces a default download whose commit was rewritten out of main", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("rewritten");
  await fixture.publish(unrelatedCommit);
  await fixture.state((state) => {
    state.latest = "sha-999999999999";
  });
  await fixture.artifacts("main");
  await fixture.publish(newerCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.releases["sha-0123456789ab"].latestFlag, "true");
});

test("version tags stay pinned and never replace the default download", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("version before any main release");
  await fixture.publish(newerCommit, "refs/tags/v1.2.3");
  let state = await fixture.state();
  assert.equal(state.latest, null);
  assert.equal(state.releases["v1.2.3"].latestFlag, "false");
  assert.equal(state.releases["v1.2.3"].target, newerCommit);
  assert.match(state.releases["v1.2.3"].body, /releases\/download\/v1\.2\.3\/install\.sh/);
  assert.match(state.releases["v1.2.3"].body, /agentic-dev-machines\/adm-code:sha-0123456789ab/);

  await fixture.artifacts("older main");
  await fixture.publish(olderCommit);
  assert.equal((await fixture.state()).latest, "sha-fedcba987654");

  await fixture.artifacts("newer version");
  await fixture.publish(newerCommit, "refs/tags/v1.2.4");
  const pinned = (await fixture.state()).releases["v1.2.4"];
  assert.equal(pinned.latestFlag, "false");
  assert.equal(pinned.target, newerCommit);
  assert.equal((await fixture.state()).latest, "sha-fedcba987654");

  await fixture.artifacts("version rerun must not replace published bytes");
  await fixture.publish(newerCommit, "refs/tags/v1.2.4");
  state = await fixture.state();
  assert.equal(state.creations, 3);
  assert.deepEqual(state.releases["v1.2.4"], pinned);
});

test("a main build of the same commit becomes the default download", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.state((state) => {
    state.releases["v9.9.9"] = {
      target: newerCommit,
      assets: {},
      body: "pinned",
      prerelease: false,
      draft: false,
      latestFlag: "true",
    };
    state.latest = "v9.9.9";
  });
  await fixture.artifacts("main");
  await fixture.publish(newerCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.releases["sha-0123456789ab"].latestFlag, "true");
  assert.equal(state.releases["v9.9.9"].body, "pinned");
});

test("a draft release fails instead of being treated as published", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("partial");
  await fixture.state((state) => {
    state.releases["sha-0123456789ab"] = {
      target: newerCommit,
      assets: {},
      body: "",
      prerelease: false,
      draft: true,
      latestFlag: "false",
    };
  });
  await assertFailure(fixture.publish(newerCommit), /draft/);
  const state = await fixture.state();
  assert.equal(state.creations, 0);
  assert.equal(state.latest, null);
});

test("a latest release recorded on a branch name still yields to a later main commit", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.state((state) => {
    state.releases["v0.1.0"] = {
      target: "main",
      commit: olderCommit,
      assets: {},
      body: "tagged",
      prerelease: false,
      draft: false,
      latestFlag: "true",
    };
    state.latest = "v0.1.0";
  });
  await fixture.artifacts("later main");
  await fixture.publish(newerCommit);
  const state = await fixture.state();
  assert.equal(state.latest, "sha-0123456789ab");
  assert.equal(state.releases["v0.1.0"].body, "tagged");
});

test("a GitHub API failure stops publication before a release is created", async (t) => {
  const fixture = await releaseFixture(t);
  await fixture.artifacts("build");
  await fixture.state((state) => {
    state.apiFailure = true;
  });
  await assertFailure(fixture.publish(newerCommit), /HTTP 403/);
  const state = await fixture.state();
  assert.equal(state.creations, 0);
  assert.equal(state.latest, null);
});
