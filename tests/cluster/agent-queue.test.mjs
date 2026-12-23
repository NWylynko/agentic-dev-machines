// ADM-184: coding agents wait in line for a slot through Kueue. Runs after
// cluster.test.mjs on the same throwaway cluster (tests/cluster/up.sh), which
// has no Kueue: every agent there starts straight away. This file checks that
// once more, then installs Kueue with a 2-slot ClusterQueue and two project
// weights, and drives real agents through `adm` and kubectl only. Priority
// comes from the fake Tracker in outside-services.mjs, reached through an
// installation MCP connector named tracker. Then the queue takes its slots
// from ADM's Cohort and a made-up node dies (ADM-250). Last, it removes the ClusterQueue:
// agents start straight away again with Kueue still installed.
// Run: node --test tests/cluster/agent-queue.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const KUEUE_VERSION = "v0.21.1";
const run = promisify(execFile);
const admBin = process.env.ADM_BIN ?? join(homedir(), ".local/bin/adm");
const adm = async (...args) => {
  try {
    return (await run(admBin, args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
  } catch (error) {
    throw new Error(`adm ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? error.message}`);
  }
};
const kubectl = async (...args) => {
  try {
    return (await run("kubectl", args, { maxBuffer: 64 << 20, timeout: 600_000 })).stdout;
  } catch (error) {
    throw new Error(`kubectl ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? error.message}`);
  }
};
const kubectlApply = async (yaml) => {
  const child = execFile("kubectl", ["apply", "-f", "-"]);
  child.stdin.end(yaml);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const code = await new Promise((resolve) => child.on("exit", resolve));
  if (code !== 0) throw new Error(`kubectl apply failed: ${output}`);
};
async function eventually(what, check, ms = 180_000) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`${what} within ${ms / 1000} s: ${last?.message}`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
const small = ["--no-attach", "--no-repositories", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi"];
// small with another --memory (clap refuses a repeated option).
const withMemory = (memory) => small.map((arg, i) => (small[i - 1] === "--memory" ? memory : arg));
const listed = async () => JSON.parse(await adm("list", "--json"));
const agent = async (name) => (await listed()).find((workspace) => workspace.name === name);
const destroy = async (...names) => {
  for (const name of names) await adm("destroy", name);
};
const workspacePod = async (namespace) =>
  JSON.parse(await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm,adm.dev/role=coding", "-o", "json")).items;

test("with no Kueue in the cluster a coding agent with a ticket starts straight away", async () => {
  await assert.rejects(kubectl("get", "crd", "clusterqueues.kueue.x-k8s.io"), /NotFound/);
  const created = JSON.parse(await adm("create", "--json", "ci-q-none", "--ticket", "LOW-1", ...small));
  assert.equal(created.phase, "ready", JSON.stringify(created));
  assert.equal(created.queue, undefined);
  assert.equal(created.ticket, "LOW-1");
  assert.doesNotMatch(await adm("status", "ci-q-none"), /Queued:|Queue:/);
  await destroy("ci-q-none");
});

test("Kueue installs with a 2-slot ClusterQueue for coding agents", async () => {
  await kubectl("apply", "--server-side", "-f", `https://github.com/kubernetes-sigs/kueue/releases/download/${KUEUE_VERSION}/manifests.yaml`);
  await kubectl("-n", "kueue-system", "rollout", "status", "deploy/kueue-controller-manager", "--timeout=300s");
  // Kueue's webhooks answer a little after the controller is up.
  await eventually("the ClusterQueue accepted", () =>
    kubectlApply(`
apiVersion: kueue.x-k8s.io/v1beta2
kind: ResourceFlavor
metadata: {name: default-flavor}
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: ClusterQueue
metadata: {name: coding-agents}
spec:
  namespaceSelector: {}
  resourceGroups:
  - coveredResources: [cpu, memory, claude-slots]
    flavors:
    - name: default-flavor
      resources:
      - {name: cpu, nominalQuota: "100"}
      - {name: memory, nominalQuota: 1000Gi}
      - {name: claude-slots, nominalQuota: 2}
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata: {name: project-low}
value: 1
---
apiVersion: kueue.x-k8s.io/v1beta2
kind: WorkloadPriorityClass
metadata: {name: project-high}
value: 5
`),
  );
});

// KUEUE_QUEUE_RUNS repeats this test on the same Kueue (a manual CI run's
// kueue-runs input), since freeing a slot once proves little about a race.
const queueRuns = Number(process.env.KUEUE_QUEUE_RUNS || 1);
for (let run = 1; run <= queueRuns; run++)
test(`a full queue holds new agents in priority order, a freed slot admits the highest, and nothing running is preempted${queueRuns > 1 ? ` (run ${run} of ${queueRuns})` : ""}`, async () => {
  // The installation's tracker connector, signed in, pointing at the fake
  // Tracker on the runner host (what `adm mcp add` + login would store).
  const nodeIp = (await kubectl("get", "nodes", "-o", "jsonpath={.items[0].status.addresses[?(@.type==\"InternalIP\")].address}")).trim();
  await kubectl(
    "-n", "adm-system", "exec", "deploy/adm-lifecycle", "-c", "provider-auth", "--", "node", "--input-type=module", "-e",
    `import { readFileSync, writeFileSync } from 'node:fs';
     const file = '/var/lib/adm/provider-auth/connectors.json';
     let state = { connectors: {} };
     try { state = JSON.parse(readFileSync(file, 'utf8')); } catch {}
     state.connectors.tracker = { url: 'http://${nodeIp}:8080/tracker/mcp', addedAt: Date.now(), revision: 1, signedInAt: Date.now(),
       oauth: { tokens: { access_token: 'tracker-ci-token', token_type: 'Bearer' } } };
     writeFileSync(file, JSON.stringify(state), { mode: 0o600 });`,
  );
  await kubectl("-n", "adm-system", "rollout", "restart", "deploy/adm-lifecycle");
  await kubectl("-n", "adm-system", "rollout", "status", "deploy/adm-lifecycle", "--timeout=300s");
  // Its Pod is ready before its provider auth answers (TASK-94).
  await eventually("provider auth answers", () => adm("mcp", "list"));

  // Two agents take both slots and start as usual.
  for (const name of ["ci-q-run-a", "ci-q-run-b"]) {
    const created = JSON.parse(await adm("create", "--json", name, "--ticket", name === "ci-q-run-a" ? "LOW-1" : "LOW-2", ...small));
    assert.equal(created.phase, "ready", JSON.stringify(created));
    assert.equal(created.queue.clusterQueue, "coding-agents");
  }
  const running = await agent("ci-q-run-b");
  const [runningPod] = await workspacePod(running.namespace);

  // Three more wait, created lowest priority first:
  //   HIGH-2: not in Tracker → project-high's plain weight 5
  //   HIGH-1: Tracker says high → 5 × 4 = 20
  //   LOW-3:  Tracker says urgent → beats everything
  for (const [name, ticket] of [["ci-q-weight", "HIGH-2"], ["ci-q-high", "HIGH-1"], ["ci-q-urgent", "LOW-3"]]) {
    const created = JSON.parse(await adm("create", "--json", name, "--ticket", ticket, ...small));
    assert.equal(created.phase, "queued", JSON.stringify(created));
  }
  const queue = async () => {
    const workspaces = await listed();
    return Object.fromEntries(
      workspaces.filter((w) => w.name.startsWith("ci-q-")).map((w) => [w.name, { phase: w.phase, ...w.activity, priority: w.queue?.priority }]),
    );
  };
  await eventually("three agents in line by priority", async () => {
    const line = await queue();
    assert.deepEqual(
      ["ci-q-urgent", "ci-q-high", "ci-q-weight"].map((name) => [name, line[name].phase, line[name].place, line[name].waiting]),
      [["ci-q-urgent", "queued", 1, 3], ["ci-q-high", "queued", 2, 3], ["ci-q-weight", "queued", 3, 3]],
      JSON.stringify(line),
    );
  });
  const line = await queue();
  assert.deepEqual([line["ci-q-urgent"].priority, line["ci-q-high"].priority, line["ci-q-weight"].priority], [1_000_000, 20, 5]);
  const status = await adm("status", "ci-q-high");
  assert.match(status, /Queued: waiting for a slot in Kueue ClusterQueue coding-agents \(estimated place 2 of 3 waiting\)/, status);
  assert.match(status, /Queue: ticket HIGH-1, LocalQueue high, priority 20 \(HIGH-1 priority high \(×4\) × project weight 5 \(project-high\)\)/, status);
  assert.match(await adm("status", "ci-q-weight"), /priority 5 \(project weight 5 \(project-high\); Tracker unavailable: .*HIGH-2/);
  assert.match(await adm("list"), /ci-q-urgent .*queued ~1 of 3/);
  // Nothing of a queued agent runs: no Pods, Deployments at 0.
  const waiting = await agent("ci-q-urgent");
  assert.deepEqual(await workspacePod(waiting.namespace), []);
  await assert.rejects(adm("prompt", "ci-q-urgent", "hi"), /queued|not ready|not started/i);
  // ADM-172: a queued agent can't be resized (its Workload asks Kueue for
  // the create-time size), and a size no node can hold is refused before
  // anything is queued.
  await assert.rejects(adm("resize", "ci-q-urgent", "--memory", "3Gi"), /ci-q-urgent is queued; only a ready workspace can be resized/);
  await assert.rejects(adm("create", "ci-q-huge", "--ticket", "LOW-4", ...withMemory("100000Gi")), /more than any node can hold/);
  assert.equal(await agent("ci-q-huge"), undefined);

  // ADM-197: only agents a bot created or that have a ticket wait. A person's
  // own starts at once although the queue is full, and so does --skip-queue.
  for (const [name, args, reason] of [
    ["ci-q-mine", [], /outside it.*no ticket and no manager bot/],
    ["ci-q-skip", ["--ticket", "LOW-9", "--skip-queue"], /outside it.*--skip-queue/],
  ]) {
    const created = JSON.parse(await adm("create", "--json", name, ...args, ...small));
    assert.equal(created.phase, "ready", JSON.stringify(created));
    await assert.rejects(kubectl("-n", created.namespace, "get", "workloads.kueue.x-k8s.io", "agent"), /NotFound/);
    assert.match(await adm("status", name), reason);
    await destroy(name);
  }
  await adm("create", "ci-q-bot", "--role", "bot", ...small.filter((arg) => arg !== "--no-repositories"));
  const call = JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "createAgent", arguments: { name: "ci-q-from-bot", harness: "pi" } },
  });
  const reply = JSON.parse(
    (await adm("exec", "ci-q-bot", "--", "sh", "-c", 'printf "%s\\n" "$1" | node /opt/adm/bot-mcp.mjs', "sh", call)).trim().split("\n").at(-1),
  );
  assert.equal(reply.result.isError, false, reply.result.content[0].text);
  await eventually("the bot's agent waits without a ticket", async () =>
    assert.equal((await agent("ci-q-from-bot"))?.phase, "queued"),
  );
  await destroy("ci-q-from-bot", "ci-q-bot");

  // Destroying one running agent frees a slot: the urgent one starts. Kueue
  // moves the line only if the Workload's LocalQueue still exists when the
  // Workload is deleted, so adm must delete the Workload before the
  // namespace. A test finalizer holds the Workload's deletion open to check
  // that order every run (a namespace deletion alone picks one at random).
  const freed = await agent("ci-q-run-a");
  const hold = "ci.adm.dev/hold";
  const freedWorkload = ["-n", freed.namespace, "workloads.kueue.x-k8s.io", "agent"];
  const finalizers = JSON.parse(await kubectl("get", ...freedWorkload, "-o", "json")).metadata.finalizers;
  await kubectl("patch", ...freedWorkload, "--type=json", "-p",
    JSON.stringify(finalizers ? [{ op: "add", path: "/metadata/finalizers/-", value: hold }] : [{ op: "add", path: "/metadata/finalizers", value: [hold] }]));
  const destroying = destroy("ci-q-run-a");
  destroying.catch(() => {}); // awaited below; a failed check first must not crash the run
  await eventually("the freed agent's Workload is being deleted", async () =>
    assert.ok(JSON.parse(await kubectl("get", ...freedWorkload, "-o", "json")).metadata.deletionTimestamp),
  );
  const namespace = JSON.parse(await kubectl("get", "namespace", freed.namespace, "-o", "json"));
  assert.equal(namespace.metadata.deletionTimestamp, undefined, "the namespace, and its LocalQueue, must outlive the Workload");
  await kubectl("-n", freed.namespace, "get", "localqueues.kueue.x-k8s.io", "low");
  const held = JSON.parse(await kubectl("get", ...freedWorkload, "-o", "json")).metadata.finalizers;
  const at = held.indexOf(hold);
  await kubectl("patch", ...freedWorkload, "--type=json", "-p",
    JSON.stringify([{ op: "test", path: `/metadata/finalizers/${at}`, value: hold }, { op: "remove", path: `/metadata/finalizers/${at}` }]));
  await destroying;
  await eventually("the urgent agent started", async () => assert.equal((await agent("ci-q-urgent")).phase, "ready"));
  const after = await queue();
  assert.deepEqual(
    ["ci-q-high", "ci-q-weight"].map((name) => [name, after[name].phase, after[name].place]),
    [["ci-q-high", "queued", 1], ["ci-q-weight", "queued", 2]],
    JSON.stringify(after),
  );
  // The agent that kept running was never touched: same Pod, still admitted.
  const [samePod] = await workspacePod(running.namespace);
  assert.equal(samePod.metadata.uid, runningPod.metadata.uid);
  assert.equal(samePod.status.phase, "Running");
  const workload = JSON.parse(await kubectl("-n", running.namespace, "get", "workloads.kueue.x-k8s.io", "agent", "-o", "json"));
  assert.equal(workload.status.conditions.find((c) => c.type === "Admitted").status, "True");
  assert.equal(workload.status.conditions.find((c) => c.type === "Evicted"), undefined);

  // A queued agent can be destroyed while it waits.
  await destroy("ci-q-weight");
  await destroy("ci-q-run-b", "ci-q-urgent");
  await eventually("the high agent started", async () => assert.equal((await agent("ci-q-high")).phase, "ready"));
  // ADM-172: resizing a started agent changes its Pod, not its Workload,
  // which keeps asking Kueue for the create-time size.
  await adm("resize", "ci-q-high", "--memory", "3Gi");
  // Updating a started agent re-applies its manifest, Workload included: it
  // keeps its slot (an admitted Workload's pod sets can't change), even after
  // a resize, and the new Pod keeps the resized limit.
  // First it is already current (ADM-215), so a label it puts back is changed.
  const { namespace: highNamespace } = await agent("ci-q-high");
  const [resizedPod] = await workspacePod(highNamespace);
  assert.match(await adm("update-workspace", "ci-q-high"), /already current/);
  assert.equal((await workspacePod(highNamespace))[0].metadata.uid, resizedPod.metadata.uid);
  await kubectl("-n", highNamespace, "label", "configmap", "workspace-runtime", "adm.dev/role=stale", "--overwrite");
  await adm("update-workspace", "ci-q-high");
  const high = await agent("ci-q-high");
  assert.equal(high.phase, "ready");
  assert.equal(high.memory, "3Gi");
  const highWorkload = JSON.parse(await kubectl("-n", high.namespace, "get", "workloads.kueue.x-k8s.io", "agent", "-o", "json"));
  assert.equal(highWorkload.status.conditions.find((c) => c.type === "Admitted").status, "True");
  assert.equal(highWorkload.spec.podSets[0].template.spec.containers[0].resources.requests.memory, "2Gi");
  const [highPod] = await workspacePod(high.namespace);
  assert.notEqual(highPod.metadata.uid, resizedPod.metadata.uid);
  assert.equal(highPod.spec.containers.find((c) => c.name === "dev").resources.limits.memory, "3Gi");
  await destroy("ci-q-high");
  await eventually("every queued agent's workspace gone", async () =>
    assert.deepEqual((await listed()).filter((w) => w.name.startsWith("ci-q-")), []),
  );
});

// ADM-68: a stopped agent holds no slot, and starting it queues like a create.
// ADM-198: an idle one is stopped by itself; one with a process running in the
// background is not.
test("an idle agent is stopped and admits the next in line, and starting it again waits for a slot", async (t) => {
  const ticketed = async (name) => JSON.parse(await adm("create", "--json", name, "--ticket", "LOW-5", ...small)).phase;
  assert.equal(await ticketed("ci-q-stop-a"), "ready");
  assert.equal(await ticketed("ci-q-stop-b"), "ready");
  // Ends when b is destroyed, and with the test should it fail before that:
  // left alone it would keep this file running for its whole 15 minutes.
  // Its own process group, so that adm's kubectl ends too.
  const busy = spawn(admBin, ["exec", "ci-q-stop-b", "--", "sleep", "900"], { detached: true, stdio: "ignore" });
  t.after(() => {
    if (busy.exitCode === null && busy.signalCode === null) process.kill(-busy.pid);
  });
  assert.equal(await ticketed("ci-q-stop-c"), "queued");
  const { namespace } = await agent("ci-q-stop-a");
  await adm("exec", "ci-q-stop-a", "--", "sh", "-c", "echo kept > ~/kept");
  await eventually("the background process is seen", async () =>
    assert.match(await adm("status", "ci-q-stop-b"), /doesn't count as idle because of a process running in the background: sleep 900/),
  );
  await adm("settings", "set", "coding-agent-idle-stop", "20s");
  try {
    await eventually("the idle agent stopped", async () => assert.equal((await agent("ci-q-stop-a")).phase, "stopped"));
  } finally {
    // Before c, once started, has been idle that long as well.
    await adm("settings", "set", "coding-agent-idle-stop", "off");
  }
  await assert.rejects(kubectl("-n", namespace, "get", "workloads.kueue.x-k8s.io", "agent"), /NotFound/);
  assert.match(await adm("list"), /ci-q-stop-a .*stopped \(idle\)/);
  await eventually("the waiting agent took the slot", async () => assert.equal((await agent("ci-q-stop-c")).phase, "ready"));
  assert.equal((await agent("ci-q-stop-b")).phase, "ready");

  const starting = adm("start", "ci-q-stop-a", "--json");
  starting.catch(() => {}); // awaited below; a failed check first must not crash the run
  await eventually("the started agent in line", async () => assert.equal((await agent("ci-q-stop-a")).phase, "queued"));
  assert.deepEqual(await workspacePod(namespace), []);
  await destroy("ci-q-stop-b");
  assert.equal(JSON.parse(await starting).phase, "ready");
  assert.equal((await adm("exec", "ci-q-stop-a", "--", "sh", "-c", "cat ~/kept")).trim(), "kept");
  await destroy("ci-q-stop-a", "ci-q-stop-c");
});

// ADM-250: the slots follow the live nodes, and an agent whose node dies goes to
// the front of the line and carries on with its turn. The cluster has one
// machine, so the second node is only a Node object, kept Ready by this test as
// a kubelet would, and the agent gets a second Pod "on" it: adm-failover goes by
// the Pods it finds on a dead node.
test("a dead node takes its slots with it, and its agent goes first for the next free one and carries on", async (t) => {
  const node = "ci-made-up-node";
  let ready = { status: "True", since: new Date() };
  const beat = async () => {
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const condition = {
      type: "Ready", status: ready.status, reason: "MadeUp", message: "made up by a test",
      lastHeartbeatTime: now, lastTransitionTime: ready.since.toISOString().replace(/\.\d+Z$/, "Z"),
    };
    await kubectl("patch", "node", node, "--subresource=status", "--type=strategic", "-p", JSON.stringify({ status: { conditions: [condition] } }));
  };
  const nodeIs = async (status, secondsAgo) => {
    ready = { status, since: new Date(Date.now() - secondsAgo * 1000) };
    await beat();
  };
  const slots = async () =>
    JSON.parse(await kubectl("get", "cohorts.kueue.x-k8s.io", "adm-coding-agents", "-o", "json"))
      .spec.resourceGroups[0].flavors[0].resources[0].nominalQuota;
  const slotsBecome = (count) =>
    eventually(`${count} slots`, async () => assert.equal(String(await slots()), String(count)));
  const phaseBecomes = (name, phase) =>
    eventually(`${name} ${phase}`, async () => assert.equal((await agent(name)).phase, phase), 300_000);

  // Kueue came after ADM here, so ADM's Cohort isn't there yet: an update makes it.
  assert.match(await adm("doctor"), /Kueue Cohort adm-coding-agents is missing/);
  await adm("__update-services");
  await adm("settings", "set", "queue-slots-per-node", "1");
  await slotsBecome(1);
  // Nothing may be scheduled there. No other node of the test cluster goes away.
  await kubectlApply(`
apiVersion: v1
kind: Node
metadata: {name: ${node}}
spec:
  taints: [{key: ci.adm.dev/made-up, effect: NoSchedule}]
`);
  t.after(() => kubectl("delete", "node", node, "--ignore-not-found"));
  let beating = true;
  const heart = (async () => {
    while (beating) {
      await beat().catch((error) => console.error(`${node}: ${error.message}`));
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  })();
  t.after(async () => {
    beating = false;
    await heart;
  });
  await slotsBecome(2);
  await kubectl("patch", "clusterqueues.kueue.x-k8s.io", "coding-agents", "--type=json", "-p", JSON.stringify([
    { op: "replace", path: "/spec/resourceGroups/0/flavors/0/resources/2/nominalQuota", value: "0" },
    { op: "add", path: "/spec/cohortName", value: "adm-coding-agents" },
  ]));
  assert.match(await adm("doctor"), /Agent slots:\n {2}2, 1 for each live node/);

  // One agent in the middle of a command, one more, and an urgent one in line.
  const working = `CALL:Bash {"command":"sleep 3000","description":"a long command"}`;
  const [lost, other] = ["ci-q-lost", "ci-q-other"];
  assert.equal(JSON.parse(await adm("create", "--json", lost, "--harness", "claude", "--prompt", working, "--ticket", "LOW-6", ...small)).phase, "ready");
  await eventually("the agent's command runs", async () => assert.match(await adm("exec", lost, "--", "ps", "-eo", "args"), /sleep 3000/), 300_000);
  assert.equal(JSON.parse(await adm("create", "--json", other, "--ticket", "LOW-7", ...small)).phase, "ready");
  assert.equal(JSON.parse(await adm("create", "--json", "ci-q-new", "--ticket", "LOW-3", ...small)).phase, "queued");
  const { namespace } = await agent(lost);
  const [pod] = await workspacePod(namespace);
  await kubectlApply(JSON.stringify({
    apiVersion: "v1", kind: "Pod",
    metadata: { name: "on-the-made-up-node", namespace, labels: pod.metadata.labels },
    spec: {
      nodeName: node, tolerations: [{ operator: "Exists" }], automountServiceAccountToken: false,
      containers: [{ name: "none", image: "none.invalid/none", securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } } }],
    },
  }));

  // A blip: its slot is gone at once, but nobody has to stop.
  await nodeIs("Unknown", 0);
  await slotsBecome(1);
  assert.equal((await agent(lost)).phase, "ready");
  await nodeIs("True", 0);
  await slotsBecome(2);
  assert.equal((await workspacePod(namespace)).find(({ metadata }) => metadata.name === pod.metadata.name)?.metadata.uid, pod.metadata.uid);

  await nodeIs("Unknown", 240);
  await phaseBecomes(lost, "queued");
  assert.equal(String(await slots()), "1");
  assert.match(await adm("status", lost), new RegExp(`Node lost: its node ${node} died`));
  await eventually("only its new Workload is left, without a slot", async () => {
    const { items } = JSON.parse(await kubectl("-n", namespace, "get", "workloads.kueue.x-k8s.io", "-o", "json"));
    assert.deepEqual(items.map((workload) => workload.spec.priority), [2_000_000]);
    assert.notEqual(items[0].status?.conditions?.find((c) => c.type === "Admitted")?.status, "True");
  });
  assert.deepEqual(await workspacePod(namespace), []);
  assert.equal((await agent(other)).phase, "ready");
  assert.equal((await agent("ci-q-new")).phase, "queued");

  // The next free slot is the lost agent's, although the other one is urgent.
  await destroy(other);
  await phaseBecomes(lost, "ready");
  assert.equal((await agent("ci-q-new")).phase, "queued");
  await eventually("it carries on by itself", async () => {
    const { events } = JSON.parse(await adm("history", lost));
    assert.ok(events.some(({ kind, text }) => kind === "user" && text.startsWith("[ADM] Your workspace restarted")), JSON.stringify(events));
  }, 300_000);

  await nodeIs("True", 0);
  await slotsBecome(2);
  await phaseBecomes("ci-q-new", "ready");
  await destroy(lost, "ci-q-new");
  await adm("settings", "unset", "queue-slots-per-node");
});

test("with Kueue installed but no ClusterQueue for coding agents, agents start straight away again", async () => {
  await kubectl("delete", "clusterqueues.kueue.x-k8s.io", "coding-agents", "--wait=true", "--timeout=120s");
  const created = JSON.parse(await adm("create", "--json", "ci-q-after", "--ticket", "HIGH-1", ...small));
  assert.equal(created.phase, "ready", JSON.stringify(created));
  assert.equal(created.queue, undefined);
  await destroy("ci-q-after");
});
