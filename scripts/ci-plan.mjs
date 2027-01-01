#!/usr/bin/env node
// Decides what a run of build.yml has to do (ADM-191, ADM-305), as job outputs:
//   image, binaries, verify, cluster   whether those jobs run
//   commit    a release run's commit, which scripts/release-pick.mjs picked
//   tree      the Git tree under test
//   dejavu    the switch below
//   dev-image the image verify runs in, as .dev-image names it (ADM-303)
//
// A pull request runs what its changes can affect. A merge to main only pushes
// its images. A release run tests everything on the picked commit, with the
// images that its merge pushed. Version tags and manual runs do everything.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The one switch for Déjà vu (ADM-242). false: nothing asks it or tells it anything,
// in CI or in a workspace, whatever tokens there are, so every test runs. verify then
// tests a pull request's merge with main. adm-dev, the bot that merges, decides on it.
export const useDejavu = true;

// The one line of .dev-image: this repository's own image, by digest. A pull request
// can change the file, so nothing else gets through, and an error doesn't quote it.
export function readDevImage(text) {
  if (!/^ghcr\.io\/nwylynko\/agentic-dev-machines\/adm-dev:sha-[0-9a-f]{12}@sha256:[0-9a-f]{64}\n?$/.test(text))
    throw new Error(".dev-image must be one line: ghcr.io/nwylynko/agentic-dev-machines/adm-dev:sha-COMMIT@sha256:DIGEST, with the whole digest");
  return text.trimEnd();
}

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

export function plan({ event, ref, files, release, commit }) {
  if (event === "pull_request") {
    const build = needsBuild(files);
    return { image: build, binaries: build, verify: build, cluster: needsCluster(files) };
  }
  if (release) {
    const tests = Boolean(commit);
    return { image: false, binaries: tests, verify: tests, cluster: tests };
  }
  const tests = event !== "push" || ref !== "refs/heads/main";
  return { image: true, binaries: tests, verify: tests, cluster: tests };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20 }).trimEnd();
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, RELEASE: release, RELEASE_COMMIT: commit = "" } = process.env;
  let files;
  if (event === "pull_request") files = run("git", "diff", "--name-only", "--no-renames", "HEAD^1", "HEAD").split("\n").filter(Boolean);
  const outputs = { commit, tree: run("git", "rev-parse", `${commit || "HEAD"}^{tree}`), ...plan({ event, ref, files, release: release === "true", commit }), dejavu: useDejavu };
  if (outputs.verify) {
    // From the commit that verify checks out: with Déjà vu, a branch's own.
    const ownCommit = useDejavu && event === "pull_request";
    let text;
    try {
      text = execFileSync("git", ["show", `${ownCommit ? "HEAD^2" : commit || "HEAD"}:.dev-image`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      throw new Error(`There is no .dev-image in the commit that verify tests${ownCommit ? ". If the branch is older than that file, merge main into it" : ""}`);
    }
    outputs["dev-image"] = readDevImage(text);
  }
  const lines = Object.entries(outputs).map(([name, value]) => `${name}=${value}`).join("\n");
  console.log(lines);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`);
}
