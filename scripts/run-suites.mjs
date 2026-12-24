#!/usr/bin/env node
// Runs suites of dejavu.json through Déjà vu, which leaves out the tests that
// already passed on this commit (ADM-242). Without the `dejavu` command, a
// login or the service, every test runs. With the switch useDejavu off, in
// scripts/ci-plan.mjs, the plain commands run, without the login.
//   node scripts/run-suites.mjs [--rerun | --no-skip] SUITE...
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { clusterSuites } from "./ci.mjs";
import { useDejavu } from "./ci-plan.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const { suites } = JSON.parse(readFileSync(`${root}/dejavu.json`, "utf8"));
const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const names = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
for (const name of names) if (!suites[name]) throw new Error(`dejavu.json has no suite ${name}`);

const env = useDejavu
  ? process.env
  : Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(DEJAVU_|ACTIONS_ID_TOKEN_)/.test(name)));

for (const name of names) {
  // The cluster suites never run in the image that .dev-image names, not even in
  // CI. A suite has this option always or never, or its results would mix (ADM-303).
  const outside = clusterSuites.includes(name) ? ["--outside-dev-image"] : [];
  console.log(`\n==> suite ${name}`);
  const [command, ...args] = [...(useDejavu ? ["scripts/dejavu", "run", "--suite", name, ...options, ...outside, "--"] : []), ...suites[name].command];
  const { status, signal } = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (status !== 0) {
    console.error(`suite ${name} failed (${signal ?? `exit ${status}`})`);
    process.exit(status || 1);
  }
}
