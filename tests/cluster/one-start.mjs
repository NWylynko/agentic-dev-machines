// A cluster part gets one try on its cluster: what its tests leave there would
// fail them the second time (ADM-242). When `dejavu` breaks, it or scripts/dejavu
// runs the command again, so each start is noted in the file that
// scripts/run-cluster-suite.mjs names, and the second one stops here.
import { appendFileSync, readFileSync } from "node:fs";

const starts = process.env.ADM_CLUSTER_TEST_STARTS;
if (starts) {
  appendFileSync(starts, "started\n");
  if (readFileSync(starts, "utf8") !== "started\n") throw new Error("the cluster tests had already started on this cluster");
}
