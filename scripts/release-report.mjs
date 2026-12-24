#!/usr/bin/env node
// Says how a release run of build.yml ended (ADM-305): released, nothing to
// release, or which jobs and tests stopped it. It writes annotations, because
// `gh run view RUN` prints those. It only reads.
//   NEEDS  toJSON(needs) of the job that runs it
import { appendFileSync } from "node:fs";

const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GH_TOKEN: token } = process.env;
const { plan, release } = JSON.parse(process.env.NEEDS);
const { commit } = plan.outputs;

function say(kind, text) {
  const escaped = text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  console.log(`::${kind}::${escaped}`);
}
const stopped = (text) => say("error", `Nothing was released. ${text}`);
const get = (path) => fetch(`${api}/repos/${repo}/actions/${path}`, { headers: { authorization: `Bearer ${token}` } });

// How Node, cargo-nextest and Go print a failed test, after the log's time.
const failure = /^(?:✖ (.+) \([\d.]+ms\)|\s*FAIL \[[^\]]*\](?: \([^)]*\))? (.+)|\s*--- FAIL: (\S+) \([\d.]+s\))$/;
function failedTests(log) {
  const names = new Set();
  for (const line of log.split("\n")) {
    const [, ...found] = line.replace(/\r$/, "").replace(/^\S+Z /, "").replace(/\u001b\[[\d;]*m/g, "").match(failure) ?? [];
    const name = found.find(Boolean);
    if (name) names.add(name);
  }
  return [...names];
}

if (release.result === "success") {
  say("notice", `Released ${commit ? `sha-${commit.slice(0, 12)}` : process.env.GITHUB_REF_NAME}`);
} else if (plan.result === "success" && !commit && process.env.GITHUB_EVENT_NAME !== "push") {
  say("notice", "Nothing to release");
} else {
  const answer = await get(`runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for this run's jobs`);
  const red = (await answer.json()).jobs.filter(({ conclusion }) => ["failure", "cancelled", "timed_out"].includes(conclusion));
  // The job `tested` fails because another one did, so it is left out beside one.
  const others = red.filter(({ name }) => !/^tested( \(|$)/.test(name));
  const jobs = others.length ? others : red;
  const summary = [];
  for (const { id, name, conclusion, html_url: url } of jobs) {
    if (conclusion !== "failure") {
      stopped(`${name} was cancelled or ran into its time limit: ${url}`);
      continue;
    }
    const log = await get(`jobs/${id}/logs`);
    const tests = log.ok ? failedTests(await log.text()) : [];
    summary.push(...tests.map((test) => `    ${name}: ${test}`));
    // One line per job, because GitHub keeps only ten of a step.
    if (tests.length) stopped(`${name}: ${tests.slice(0, 5).join(" | ")}${tests.length > 5 ? ` | and ${tests.length - 5} more` : ""} ${url}`);
    else stopped(`${name} failed, and its log ${log.ok ? "names no test" : `couldn't be read (${log.status})`}: ${url}`);
  }
  if (summary.length && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Nothing was released. Failed tests:\n\n${summary.join("\n")}\n`);
  if (!jobs.length) {
    stopped("No job failed, but verify or a cluster part didn't say that it ran every test on this commit.");
    process.exitCode = 1;
  }
}
