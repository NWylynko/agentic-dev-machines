#!/usr/bin/env node
// Runs suites of dejavu.json through Déjà vu, which leaves out the tests that
// already passed on this commit (ADM-242). Without the `dejavu` command, a
// login or the service, every test runs.
//   node scripts/run-suites.mjs [--rerun | --no-skip] SUITE...
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const { suites } = JSON.parse(readFileSync(`${root}/dejavu.json`, "utf8"));
const options = process.argv.slice(2).filter((argument) => argument.startsWith("--"));
const names = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
for (const name of names) if (!suites[name]) throw new Error(`dejavu.json has no suite ${name}`);

for (const name of names) {
  console.log(`\n==> suite ${name}`);
  const { status, signal } = spawnSync("scripts/dejavu", ["run", "--suite", name, ...options, "--", ...suites[name].command], { cwd: root, stdio: "inherit" });
  if (status !== 0) {
    console.error(`suite ${name} failed (${signal ?? `exit ${status}`})`);
    process.exit(status || 1);
  }
}
