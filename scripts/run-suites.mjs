#!/usr/bin/env node
// Runs suites of dejavu.json through Déjà vu, which leaves out the tests that
// already passed on this commit (ADM-242). Without the `dejavu` command, a
// login or the service, every test runs. With the switch useDejavu off, in
// scripts/ci-plan.mjs, the plain commands run, without the login.
//   node scripts/run-suites.mjs [--rerun | --no-skip] SUITE...
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { builtSuites, clusterSuites } from "./ci.mjs";
import { useDejavu } from "./ci-plan.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { suites } = JSON.parse(readFileSync(`${root}/dejavu.json`, "utf8"));
const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const names = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
for (const name of names) if (!suites[name]) throw new Error(`dejavu.json has no suite ${name}`);

const withoutLogin = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DEJAVU_|ACTIONS_ID_TOKEN_)/.test(name)));

// Without the command scripts/dejavu says nothing; the other reasons it names (ADM-318).
// Only looks for it: scripts/dejavu copes with a `dejavu` that hangs, and this wouldn't.
if (useDejavu && spawnSync("sh", ["-c", "command -v dejavu"]).status !== 0)
  console.error("The dejavu command isn't installed, so every test runs, and nothing is recorded.");

for (const name of names) {
  // The cluster suites never run in the image that .dev-image names, not even in
  // CI. A suite has this option always or never, or its results would mix (ADM-303).
  const outside = clusterSuites.includes(name) ? ["--outside-dev-image"] : [];
  console.log(`\n==> suite ${name}`);
  // Outside a workflow nothing says that the image here is this commit's (ADM-304).
  const asks = useDejavu && (!builtSuites.includes(name) || process.env.GITHUB_ACTIONS === "true");
  const env = asks ? process.env : withoutLogin;
  const [command, ...args] = [...(asks ? ["scripts/dejavu", "run", "--suite", name, ...options, ...outside, "--"] : []), ...suites[name].command];
  const { status, signal } = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (status !== 0) {
    console.error(`suite ${name} failed (${signal ?? `exit ${status}`})`);
    process.exit(status || 1);
  }
}
