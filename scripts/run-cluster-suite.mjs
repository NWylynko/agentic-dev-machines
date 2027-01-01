#!/usr/bin/env node
// Runs one suite of dejavu.json that a workflow's job has to prepare: a cluster
// suite on the cluster that tests/cluster/up.sh brought up, in build.yml and in
// cluster-tests.yml (ADM-242), or one that tests what the job built (ADM-304). With the switch
// useDejavu it leaves out what has passed on this commit, unless --no-skip.
// If every test ran and passed, it hands on the tree they ran on as the output
// `SUITE=TREE`. Anything less certain hands on nothing.
//   node scripts/run-cluster-suite.mjs SUITE [--no-skip]
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jobSuites, login, watchDejavu } from "./ci.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const [suite, ...options] = process.argv.slice(2);
if (!jobSuites.includes(suite)) throw new Error(`${suite} is not a suite of a job: ${jobSuites.join(", ")}`);

const env = { ...process.env };
// Running a test many times to find a flake says nothing new about the code:
// without the login nothing is recorded.
if (Number(env.KUEUE_QUEUE_RUNS) > 1) for (const name of login) delete env[name];

const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();
// tests/cluster/one-start.mjs notes each start of the tests here, and stops the second.
const folder = mkdtempSync(join(tmpdir(), "adm-cluster-suite-"));
const starts = join(folder, "starts");
env.ADM_CLUSTER_TEST_STARTS = starts;
const dejavu = watchDejavu(env);
try {
  const { status } = spawnSync("node", ["scripts/run-suites.mjs", ...options, suite], { cwd: root, stdio: "inherit", env: dejavu.env });
  process.exitCode = status ?? 1;
  if (status === 0 && dejavu.leftNothingOut(1)) {
    console.log(`\n${suite}: every test ran`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${suite}=${tree}\n`);
  }
  if (existsSync(starts) && readFileSync(starts, "utf8") !== "started\n")
    console.error(
      `::error::${suite}: its tests had already started on this cluster when dejavu broke, so they weren't run again on it. Their first result is in the log above. If a test failed there, look at that first. Otherwise use "Re-run failed jobs", which takes a new cluster.`,
    );
} finally {
  dejavu.stop();
  rmSync(folder, { recursive: true, force: true });
}
