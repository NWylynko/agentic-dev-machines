#!/usr/bin/env node
// Picks the commit that a release is made of (ADM-305): the newest one on main
// that has all of ADM's images, if anything that ships changed since the last
// release. It only reads. Run it in a full checkout with tags.
//   RELEASE_REASON  why an urgent release can't wait for the next window. Empty
//                   for a window.
//   RELEASE_PLANNED "true" for a window that was started by hand (ADM-346)
// A window has at most one release: started again after one, it releases nothing.
// Outputs `commit` (empty: nothing to release) and `digests`, the images' by role.
//
// The images are the ones that the merge pushed as `sha-<commit>`. A release
// tests and tags those, by digest, and builds none.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const roles = ["adm-bot", "adm-code", "adm-control", "adm-dev", "adm-repositories", "adm-workspace"];

// What a user never gets. An unknown path ships.
const staysHere = (path) =>
  path.endsWith(".md") || path === ".dev-image" || /^(docs|changes|tests|\.github)\//.test(path) || /^packages\/[^/]+\/test\//.test(path) || /^image\/[^/]+\.test\.mjs$/.test(path);

const run = (command, ...args) => execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 << 20 }).trimEnd();
const lines = (text) => text.split("\n").filter(Boolean);
const short = (commit) => commit.slice(0, 12);
const ships = (from, to) => lines(run("git", "diff", "--name-only", "--no-renames", from, to)).some((path) => !staysHere(path));

function output(values) {
  const text = Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");
  process.stdout.write(text);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, text);
}
function summary(text) {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// It opens the public release notes, so it is plain text that can't notify
// anyone or draw anything. An error doesn't repeat it.
function checkedReason(reason) {
  if (!reason) return "";
  if (!reason.trim() || reason.length > 200 || /[\p{Cc}\u2028\u2029@<>`[\]]/u.test(reason))
    throw new Error("The reason must be one plain line of at most 200 characters, without @ < > ` [ ]");
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("An urgent release is made only from main");
  return reason.trim();
}

// When the window began that is open now. The times are build.yml's schedule:
// every 6 hours, 05:15 UTC first.
function windowBegan() {
  const hour = 3_600_000, first = 5.25 * hour, length = 6 * hour;
  return Math.floor((Date.now() - first) / length) * length + first;
}

/** The digest of each role's image of `commit`, or nothing if one is missing. */
async function imagesOf(commit) {
  const registry = process.env.ADM_GHCR_URL ?? "https://ghcr.io";
  const digests = {};
  for (const role of roles) {
    const image = `${process.env.GITHUB_REPOSITORY.toLowerCase()}/${role}`;
    const login = await fetch(`${registry}/token?service=ghcr.io&scope=repository:${image}:pull`);
    if (!login.ok) throw new Error(`The registry answered ${login.status} for a login to read ${role}`);
    const { token } = await login.json();
    const answer = await fetch(`${registry}/v2/${image}/manifests/sha-${short(commit)}`, {
      method: "HEAD",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json",
      },
    });
    if (answer.status === 404) return;
    if (!answer.ok) throw new Error(`The registry answered ${answer.status} for ${role}:sha-${short(commit)}`);
    digests[role] = answer.headers.get("docker-content-digest");
    if (!/^sha256:[0-9a-f]{64}$/.test(digests[role])) throw new Error(`The registry named no digest for ${role}:sha-${short(commit)}`);
  }
  return digests;
}

if (process.env.RELEASE_PLANNED === "true") {
  if (process.env.RELEASE_REASON) throw new Error("planned-window and release-reason exclude each other: a planned window is not an urgent release");
  if (process.env.GITHUB_REF !== "refs/heads/main") throw new Error("A release window is started only on main");
}
const reason = checkedReason(process.env.RELEASE_REASON);
const main = run("git", "rev-parse", "origin/main^{commit}");
const [lastTag, published] = lines(run("gh", "api", `repos/${process.env.GITHUB_REPOSITORY}/releases/latest`, "--jq", ".tag_name, .published_at"));
const publishedAt = Date.parse(published);
if (Number.isNaN(publishedAt)) throw new Error(`GitHub doesn't say when ${lastTag} was published`);
const last = run("git", "rev-parse", `refs/tags/${lastTag}^{commit}`);
if (run("git", "rev-list", "--count", `${main}..${last}`) !== "0") throw new Error(`The latest release, ${lastTag}, is not on main`);

const began = windowBegan();
if (!reason && publishedAt >= began) {
  const done = `Nothing to release: ${lastTag} was published at ${published}, in the window that began at ${new Date(began).toISOString()}. The next one takes what was merged since.`;
  summary(done);
  console.log(`::notice::${done}`);
  output({ commit: "", digests: "{}" });
  process.exit();
}

let commit, digests;
const leftBehind = [];
for (const candidate of lines(run("git", "rev-list", "--first-parent", `${last}..${main}`))) {
  digests = await imagesOf(candidate);
  if (digests) {
    commit = candidate;
    break;
  }
  // A merge that ships nothing may have no images: Markdown alone starts no build.
  if (ships(`${candidate}^1`, candidate)) leftBehind.push(candidate);
}
if (leftBehind.length) {
  const names = leftBehind.map(short).join(", ");
  if (reason) throw new Error(`No images yet of ${names}. An urgent release takes main's newest commit: wait for its build, or see why it failed`);
  console.log(`::warning::Left for the next window, because their images aren't there: ${names}`);
  summary(`Left for the next window, because their images aren't there: ${names}\n`);
}
if (!commit || !ships(last, commit)) {
  const nothing = `Nothing to release: nothing that ships has changed since ${lastTag}${leftBehind.length ? " in a commit with images" : ""}.`;
  if (reason) throw new Error(nothing);
  summary(nothing);
  console.log(`::notice::${nothing}`);
  output({ commit: "", digests: "{}" });
} else {
  if (reason) summary(`**Urgent release:** ${reason}\n`);
  summary(`Release of ${short(commit)}, after ${lastTag}. It brings:\n`);
  // In a code block, so a commit's text draws nothing.
  summary(run("git", "log", "--first-parent", "--format=    %h %s", `${last}..${commit}`));
  output({ commit, digests: JSON.stringify(digests) });
}
