#!/usr/bin/env node
// Runs suites of dejavu.json through Déjà vu, which leaves out the tests that
// already passed on this commit (ADM-242). Without the `dejavu` command, a
// login or the service, every test runs. With the switch useDejavu off, in
// scripts/ci-plan.mjs, the plain commands run, without the login.
//
// Before a suite whose results are going to be recorded, it makes target/debug/adm
// and node_modules/ again if the suite uses them: Git ignores both, so Déjà vu
// can't see that they are of older code (ADM-332).
//   node scripts/run-suites.mjs [--rerun | --no-skip] SUITE...
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { builtSuites, jobSuites, packageSuites, programSuites } from "./ci.mjs";
import { useDejavu } from "./ci-plan.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { suites } = JSON.parse(readFileSync(`${root}/dejavu.json`, "utf8"));
const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const names = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
for (const name of names) if (!suites[name]) throw new Error(`dejavu.json has no suite ${name}`);

const withoutLogin = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DEJAVU_|ACTIONS_ID_TOKEN_)/.test(name)));

// Without the command scripts/dejavu says nothing; the other reasons it names (ADM-318).
// Only looks for it: scripts/dejavu copes with a `dejavu` that hangs, and this wouldn't.
const hasDejavu = spawnSync("sh", ["-c", "command -v dejavu"]).status === 0;
if (useDejavu && !hasDejavu)
  console.error("The dejavu command isn't installed, so every test runs, and nothing is recorded.");

// As `dejavu` looks for them.
const { DEJAVU_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN } = process.env;
const hasLogin = Boolean(DEJAVU_TOKEN || (ACTIONS_ID_TOKEN_REQUEST_URL && ACTIONS_ID_TOKEN_REQUEST_TOKEN));

// As scripts/dejavu compares them, which says so when they differ: on another build it
// records nothing, so nothing has to be made again either (ADM-303).
const digest = (text) => /^[^ \t\n@]+@(sha256:[0-9a-f]{64})\n?$/.exec(text)?.[1];
const devImageFile = `${root}/.dev-image`;
const named = existsSync(devImageFile) && digest(readFileSync(devImageFile, "utf8"));
const inDevImage = !existsSync(devImageFile) || (named !== undefined && named === digest(process.env.DEV_IMAGE ?? ""));

/** The committed tree, or nothing if a file isn't as committed: then `dejavu` records nothing. */
function committedTree() {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return git("--no-optional-locks", "status", "--porcelain", "--untracked-files=normal") ? undefined : git("rev-parse", "HEAD^{tree}");
}

const make = {
  // Cargo compares the times of files, and one moved into place keeps its old time.
  // A new time on main.rs makes it start rustc, which compares what is in the files.
  // `cargo clean --workspace` would do too, but takes 26 s instead of 4.
  "target/debug/adm"() {
    rmSync(`${root}/target/debug/adm`, { force: true });
    const now = new Date();
    utimesSync(`${root}/src/main.rs`, now, now);
    execFileSync("cargo", ["build", "--target-dir", "target"], { cwd: root, stdio: "inherit", env: withoutLogin });
  },
  // npm ci deletes the tools in node_modules/.cache too, such as the Claude that
  // scripts/pinned-claude.mjs has just put on PATH.
  "node_modules/"() {
    const cache = `${root}/node_modules/.cache`, aside = `${root}/target/node_modules-cache`;
    const hasCache = existsSync(cache);
    if (hasCache) {
      mkdirSync(`${root}/target`, { recursive: true });
      rmSync(aside, { recursive: true, force: true });
      renameSync(cache, aside);
    }
    try {
      execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: root, stdio: "inherit", env: withoutLogin });
    } finally {
      if (hasCache) {
        mkdirSync(`${root}/node_modules`, { recursive: true });
        renameSync(aside, cache);
      }
    }
  },
};
const madeFrom = {};

function makeAgain(name, tree) {
  const uses = [...(programSuites.includes(name) ? ["target/debug/adm"] : []), ...(packageSuites.includes(name) ? ["node_modules/"] : [])];
  const old = uses.filter((what) => madeFrom[what] !== tree);
  if (old.length === 0) return;
  const start = Date.now();
  for (const what of old) make[what]();
  if (committedTree() !== tree) throw new Error(`The code changed while ${old.join(" and ")} was being made, so no test ran. Run it again.`);
  for (const what of old) madeFrom[what] = tree;
  console.log(`==> made again in ${Math.round((Date.now() - start) / 1000)} s, because the results are going to be recorded: ${old.join(", ")}`);
}

for (const name of names) {
  // A job's suites never run in the image that .dev-image names, not even in CI.
  // A suite has this option always or never, or its results would mix (ADM-303).
  const outside = jobSuites.includes(name) ? ["--outside-dev-image"] : [];
  console.log(`\n==> suite ${name}`);
  // Outside a workflow nothing says that the image here is this commit's (ADM-304).
  const asks = useDejavu && (!builtSuites.includes(name) || process.env.GITHUB_ACTIONS === "true");
  const env = { ...(asks ? process.env : withoutLogin) };
  const records = asks && hasDejavu && hasLogin && (outside.length > 0 || inDevImage);
  const tree = records ? committedTree() : undefined;
  if (tree) {
    makeAgain(name, tree);
    delete env.ADM_BIN; // Tests would start that program instead.
  }
  const [command, ...args] = [...(asks ? ["scripts/dejavu", "run", "--suite", name, ...options, ...outside, "--"] : []), ...suites[name].command];
  const { status, signal } = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (status !== 0) {
    console.error(`suite ${name} failed (${signal ?? `exit ${status}`})`);
    process.exit(status || 1);
  }
}
