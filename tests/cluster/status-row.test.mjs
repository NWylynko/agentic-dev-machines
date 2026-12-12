// The cluster tests read `adm status` rows by column name (tests/cluster/status-row.mjs).
// These are the exact rows of main's cluster job 150777274456 (9b85999): its regexes
// assumed PHASE came right after ROLE, and TASK-240 added HARNESS between them.
import assert from "node:assert/strict";
import test from "node:test";
import { statusRow } from "./status-row.mjs";

const output = (name, role, disk) =>
  `NAME        ROLE${role === "bot" ? "  " : "    "}HARNESS  PHASE  AGENT CONFIG  RUNTIME  ACTIVITY     DISK   RELEASE           NODE           ID                              \n` +
  `${name}  ${role}${role === "bot" ? "   " : "  "}pi       ready  enabled       Ready    needs_model  0.1Gi  sha-9b85999912cc  runnervmdxvd2  f080412cfbb64c39a5c413079c2cce92\n` +
  `Disk ${disk}: repos 0 B, agent history 152.7Ki, Docker 0 B, caches 20.3Mi, other 65.5Mi\nGitHub: connected as adm-ci\n`;

test("a status row is read by column name, whatever columns come before it", () => {
  for (const [name, role] of [["ci-old-bot", "bot"], ["ci-forward", "coding"]]) {
    const row = statusRow(output(name, role, "85.9Mi"), name);
    assert.deepEqual(
      [row.NAME, row.ROLE, row.HARNESS, row.PHASE, row["AGENT CONFIG"], row.RUNTIME, row.ACTIVITY, row.RELEASE],
      [name, role, "pi", "ready", "enabled", "Ready", "needs_model", "sha-9b85999912cc"],
    );
  }
});

test("a missing row or header says so instead of matching nothing", () => {
  assert.throws(() => statusRow(output("ci-old-bot", "bot", "1Mi"), "other"), /no row for other/);
  assert.throws(() => statusRow("Workspace failure\n", "ci-old-bot"), /no NAME header/);
});
