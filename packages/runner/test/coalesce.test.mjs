// adm prompt --wait re-checks a turn on every Durable commit (TASK-244).
// Commits can come much faster than one check, so checks are coalesced: at
// most one runs and at most one is queued, never a backlog per commit.
import "./host-environment.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { coalesced } from "../src/coalesce.ts";

test("a burst of triggers during one check runs exactly one more check", async () => {
  let calls = 0;
  let release;
  const check = () => {
    calls += 1;
    return new Promise((resolve) => (release = resolve));
  };
  const trigger = coalesced(check, (error) => assert.fail(error));
  trigger();
  for (let i = 0; i < 1000; i += 1) trigger();
  assert.equal(calls, 1, "one check in flight");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, "the burst became one follow-up check");
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2, "nothing stale left to run");
  trigger();
  assert.equal(calls, 3, "an idle trigger checks at once");
  release();
});

test("a failing check is reported once and stops nothing else", async () => {
  const errors = [];
  const trigger = coalesced(
    async () => {
      throw new Error("boom");
    },
    (error) => errors.push(error.message),
  );
  trigger();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(errors, ["boom"]);
});
