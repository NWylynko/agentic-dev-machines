// What a release run says when it is over (ADM-305): scripts/release-report.mjs
// against a stand-in for GitHub, with lines as CI's logs have them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
const at = "2026-12-24T03:55:34.1045135Z ";
const log = (...lines) => lines.map((line) => `${at}${line}\n`).join("");
const node = log(
  "\u001b[31m✖ a stop waits for a turn (15349.426844ms)\u001b[39m",
  "ℹ fail 2",
  "✖ failing tests:",
  "\u001b[31m✖ a stop waits for a turn (15349.426844ms)\u001b[39m",
  "✖ 100% of it%0A::warning::x (3.5ms)",
  "##[error]Process completed with exit code 1.",
);
const rust = log("        PASS [   0.004s] ( 1/90) adm::cli fine", "\u001b[31;1m        FAIL\u001b[0m [  10.201s] (12/90) adm::lifecycle restarts_replay", "        FAIL [  10.201s] (12/90) adm::lifecycle restarts_replay");
const go = log("--- FAIL: TestCatalogRename (0.31s)", "    --- FAIL: TestCatalogRename/over_open_file (0.10s)");

async function report(t, { jobs = [], logs = {}, results = {}, commit = "0123456789abcdef", event = "schedule", attempt = "1" }) {
  const folder = await mkdtemp(join(tmpdir(), "adm-release-report-"));
  const server = createServer((request, response) => {
    if (request.headers.authorization !== "Bearer the-token") response.statusCode = 401;
    else if (request.url === `/repos/o/r/actions/runs/7/attempts/${attempt}/jobs?per_page=100`)
      return response.end(JSON.stringify({ jobs: jobs.map(([name, conclusion], index) => ({ id: index, name, conclusion, html_url: `https://github.com/o/r/job/${index}` })) }));
    else {
      const text = logs[jobs[request.url.match(/^\/repos\/o\/r\/actions\/jobs\/(\d+)\/logs$/)?.[1]]?.[0]];
      if (text) return response.end(text);
      response.statusCode = 404;
    }
    response.end();
  });
  t.after(async () => {
    server.close();
    await rm(folder, { recursive: true });
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const summary = join(folder, "summary");
  await writeFile(summary, "");
  const needs = { plan: { result: "success", outputs: { commit } }, release: { result: "skipped", outputs: {} }, ...Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result, outputs: name === "plan" ? { commit } : {} }])) };
  const result = await execute(process.execPath, ["scripts/release-report.mjs"], {
    env: {
      PATH: process.env.PATH, NEEDS: JSON.stringify(needs), GH_TOKEN: "the-token", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_REPOSITORY: "o/r",
      GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: attempt, GITHUB_EVENT_NAME: event, GITHUB_STEP_SUMMARY: summary,
    },
  }).catch((error) => error);
  return { status: result.code ?? 0, said: `${result.stdout}${result.stderr}`, summary: await readFile(summary, "utf8") };
}

test("a red release run names each failed job and test, where `gh run view` shows it", async (t) => {
  const jobs = [["plan", "success"], ["verify", "failure"], ["cluster (queue)", "failure"], ["repositories", "failure"], ["binaries (linux-amd64)", "failure"], ["cluster (storage)", "cancelled"], ["release", "skipped"], ["release-report", null]];
  const red = await report(t, { jobs, logs: { verify: node, "cluster (queue)": rust, repositories: go, "binaries (linux-amd64)": log("error: linking failed") }, results: { verify: "failure" } });
  // The run is red already, and this job adds nothing to that.
  assert.equal(red.status, 0, red.said);
  const errors = red.said.split("\n").filter((line) => line.startsWith("::error"));
  assert.deepEqual(errors, [
    "::error::Nothing was released. verify: a stop waits for a turn | 100%25 of it%250A::warning::x https://github.com/o/r/job/1",
    "::error::Nothing was released. cluster (queue): adm::lifecycle restarts_replay https://github.com/o/r/job/2",
    "::error::Nothing was released. repositories: TestCatalogRename | TestCatalogRename/over_open_file https://github.com/o/r/job/3",
    "::error::Nothing was released. binaries (linux-amd64) failed, and its log names no test: https://github.com/o/r/job/4",
    "::error::Nothing was released. cluster (storage) was cancelled or ran into its time limit: https://github.com/o/r/job/5",
  ]);
  assert.match(red.summary, /a stop waits for a turn/);
});

test("many failed tests don't push each other out, and an unreadable log still names its job", async (t) => {
  const many = log(...Array.from({ length: 30 }, (_, index) => `✖ test ${index} (1.5ms)`));
  const { said, summary } = await report(t, { jobs: [["verify", "failure"], ["repositories", "failure"]], logs: { verify: many }, results: { verify: "failure" } });
  // GitHub keeps ten of a step.
  const errors = said.split("\n").filter((line) => line.startsWith("::error"));
  assert.equal(errors.length, 2);
  assert.match(errors[0], /released\. verify: test 0 \| .*and 25 more/);
  assert.match(errors[1], /repositories.*404.*\/job\/1/);
  assert.match(summary, /test 29/);
});

test("the job tested is reported only when no other job says what went wrong", async (t) => {
  const errors = async (jobs) => (await report(t, { jobs, logs: { verify: node } })).said.split("\n").filter((line) => line.startsWith("::error"));
  const tested = ["tested (manual run)", "failure"];
  for (const other of [["verify", "failure"], ["cluster (queue)", "cancelled"], ["binaries (linux-amd64)", "timed_out"]]) {
    for (const jobs of [[other, tested], [tested, other]]) {
      const said = await errors(jobs);
      assert.equal(said.length, 1, said.join("\n"));
      assert.ok(said[0].includes(`released. ${other[0]}`), said[0]);
    }
  }
  // Alone, it is all there is to say about a red run.
  const alone = await errors([["verify", "success"], ["cluster (queue)", "skipped"], tested]);
  assert.equal(alone.length, 1);
  assert.match(alone[0], /released\. tested \(manual run\) failed.*\/job\/2/);
});

test("a release and an empty window say so, and a green run that released nothing is red", async (t) => {
  const released = await report(t, { results: { release: "success" } });
  assert.equal(released.status, 0);
  assert.match(released.said, /^::notice.*sha-0123456789ab/m);
  const empty = await report(t, { commit: "" });
  assert.equal(empty.status, 0);
  assert.match(empty.said, /^::notice.*[Nn]othing to release/m);
  // Some job didn't say that it ran every test of this commit.
  const silent = await report(t, { jobs: [["verify", "success"], ["release", "skipped"]] });
  assert.notEqual(silent.status, 0);
  assert.match(silent.said, /^::error.*every test/m);
  // A version tag has no picked commit, and is never an empty window.
  assert.notEqual((await report(t, { event: "push", commit: "", jobs: [["verify", "success"]] })).status, 0);
  const refused = await report(t, { event: "workflow_dispatch", commit: "", jobs: [["plan", "failure"]], results: { plan: "failure" } });
  assert.match(refused.said, /^::error.*plan failed/m);
});
