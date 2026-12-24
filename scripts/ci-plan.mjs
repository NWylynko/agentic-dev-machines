#!/usr/bin/env node
// Decides what a run of build.yml has to do (ADM-191), as job outputs:
//   build     false for a pull request that changes only Markdown
//   verify    false for a main commit whose tree a green run already tested
//   cluster   false for the same main commit, and for a pull request that can't
//             change what the cluster tests see (needsCluster)
//   dejavu    the switch below
//   dev-image the image verify runs in, as .dev-image names it (ADM-303)
//
// A run that passed everything, cluster tests included, leaves an artifact
// named after the Git tree it tested. A pull request's run has the merge of the
// pull request and main, so its tree is the one main gets if main hasn't moved.
// Any other tree has no artifact, and main tests it before releasing it. So has
// one whose tests didn't all run in verify, because Déjà vu knew that some had
// passed, or whose branch isn't up to date with main: verify tests the branch's
// own commit (ADM-242).
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The one switch for Déjà vu (ADM-242). false: nothing asks it or tells it anything,
// in CI or in a workspace, whatever tokens there are, so every test runs. verify then
// tests a pull request's merge with main. adm-dev, the bot that merges, decides on it.
export const useDejavu = false;

// The one line of .dev-image: this repository's own image, by digest. A pull request
// can change the file, so nothing else gets through, and an error doesn't quote it.
export function readDevImage(text) {
  if (!/^ghcr\.io\/nwylynko\/agentic-dev-machines\/adm-dev:sha-[0-9a-f]{12}@sha256:[0-9a-f]{64}\n?$/.test(text))
    throw new Error(".dev-image must be one line: ghcr.io/nwylynko/agentic-dev-machines/adm-dev:sha-COMMIT@sha256:DIGEST, with the whole digest");
  return text.trimEnd();
}

export const recordName = (tree) => `tested-tree-${tree}`;

const markdown = (path) => path.endsWith(".md");

// The cluster tests install the shipped CLI and images and run tests/cluster,
// which also uses packages/external-mcp/test. Other test files change neither.
// An unknown path needs the cluster.
const testOnly = (path) =>
  /^tests\/(?!cluster\/)/.test(path) ||
  /^packages\/(?!external-mcp\/)[^/]+\/test\//.test(path) ||
  /^image\/[^/]+\.test\.mjs$/.test(path);

export const needsBuild = (files) => !files.every(markdown);
export const needsCluster = (files) => !files.every((path) => markdown(path) || testOnly(path));

// Only this repository's own runs of build.yml count: a fork's pull request can
// run a changed workflow and upload any artifact it likes.
export function testedBy(tree, repositoryId, artifacts, runOf) {
  for (const artifact of artifacts) {
    if (artifact.name !== recordName(tree) || artifact.expired) continue;
    if (artifact.workflow_run?.head_repository_id !== repositoryId) continue;
    const run = runOf(artifact.workflow_run.id);
    if (run.path?.split("@")[0] === ".github/workflows/build.yml") return run.html_url;
  }
}

export function plan({ event, ref, files, testedRun }) {
  if (event === "pull_request") {
    const build = needsBuild(files);
    return { build, verify: build, cluster: needsCluster(files) };
  }
  // Tags and manual runs always test.
  const tested = event === "push" && ref === "refs/heads/main" && Boolean(testedRun);
  return { build: true, verify: !tested, cluster: !tested };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20 }).trimEnd();
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REPOSITORY: repo } = process.env;
  const tree = run("git", "rev-parse", "HEAD^{tree}");
  let files, testedRun;
  if (event === "pull_request") files = run("git", "diff", "--name-only", "--no-renames", "HEAD^1", "HEAD").split("\n").filter(Boolean);
  if (event === "push" && ref === "refs/heads/main") {
    const api = (path) => JSON.parse(run("gh", "api", `repos/${repo}/${path}`));
    try {
      const { artifacts } = api(`actions/artifacts?name=${recordName(tree)}&per_page=100`);
      testedRun = testedBy(tree, Number(process.env.GITHUB_REPOSITORY_ID), artifacts, (id) => api(`actions/runs/${id}`));
    } catch (error) {
      console.log(`Could not look up the tested tree, so this run tests it: ${error.message}`);
    }
  }
  const outputs = { tree, ...plan({ event, ref, files, testedRun }), dejavu: useDejavu };
  if (outputs.verify) {
    // From the commit that verify checks out: with Déjà vu, the branch's own.
    const ownCommit = useDejavu && event === "pull_request";
    let text;
    try {
      text = ownCommit
        ? execFileSync("git", ["show", "HEAD^2:.dev-image"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        : readFileSync(".dev-image", "utf8");
    } catch {
      throw new Error(`There is no .dev-image in the commit that verify tests${ownCommit ? ". If the branch is older than that file, merge main into it" : ""}`);
    }
    outputs["dev-image"] = readDevImage(text);
  }
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}`);
  console.log([...lines, testedRun ? `Tree tested by ${testedRun}` : `No earlier test of tree ${tree} is used`].join("\n"));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  if (testedRun && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Tests skipped: this exact tree passed them in ${testedRun}\n`);
}
