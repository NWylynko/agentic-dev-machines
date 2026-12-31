// tests/cluster/up.sh waits on k3s and Longhorn objects through tests/cluster/wait.sh.
// `kubectl wait --all` fails at once while nothing matches (ADM-190, main run
// 49718421506: k3s had not registered its node yet), so up.sh first waits, bounded,
// for the node to exist. These run the real shell against a fake kubectl whose
// `get nodes` lists nothing for its first calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const waitScript = new URL("./wait.sh", import.meta.url).pathname;

// A kubectl that has no node for its first `emptyCalls` calls, then one Ready node,
// which has its Pod range after `rangeAfter` calls.
function fakeKubectl(emptyCalls, rangeAfter = emptyCalls) {
  const dir = mkdtempSync(join(tmpdir(), "adm-wait-"));
  writeFileSync(
    join(dir, "kubectl"),
    `#!/bin/sh
n=$(cat "${dir}/calls" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${dir}/calls"
registered=$([ "$n" -gt ${emptyCalls} ] && echo yes)
case "$*" in
  "get nodes -o name") [ -n "$registered" ] && echo node/runner; exit 0 ;;
  *podCIDR*) [ "$n" -gt ${rangeAfter} ] && echo "10.42.0.0/24"; exit 0 ;;
  "wait --for=condition=Ready node --all"*)
    [ -n "$registered" ] && { echo "node/runner condition met"; exit 0; }
    echo "error: no matching resources found" >&2; exit 1 ;;
esac
echo "unexpected kubectl $*" >&2; exit 2
`,
  );
  chmodSync(join(dir, "kubectl"), 0o755);
  return dir;
}

const sh = (dir, script) =>
  spawnSync("sh", ["-eu", "-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });

test("waiting for Ready before the node registered fails at once, as main's cluster job did", () => {
  const run = sh(fakeKubectl(3), "kubectl wait --for=condition=Ready node --all --timeout=300s");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /no matching resources found/);
});

test("up.sh's node wait waits for the node to register, then for it to be Ready", () => {
  const run = sh(fakeKubectl(3), `. "${waitScript}"; wait_for_node_ready 120`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /node\/runner condition met/);
});

test("up.sh's node wait gives up with a clear message when no node ever registers", () => {
  const run = sh(fakeKubectl(1000), `. "${waitScript}"; wait_for_node_ready 2`);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /no k3s node registered within 2 s/);
});

test("up.sh's node wait also waits for the node's Pod range, which adm setup needs", () => {
  const run = sh(fakeKubectl(1, 6), `. "${waitScript}"; wait_for_node_ready 120; kubectl get nodes -o podCIDR`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /10\.42\.0\.0\/24/);

  const never = sh(fakeKubectl(1, 1000), `. "${waitScript}"; wait_for_node_ready 2`);
  assert.equal(never.status, 1);
  assert.match(never.stderr, /k3s gave its node no Pod range within 2 s/);
});
