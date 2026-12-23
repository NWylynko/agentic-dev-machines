// End-to-end tests on a throwaway cluster with real Longhorn, brought up by
// tests/cluster/up.sh: volumes that detach, attach again and are shared, as on
// a real installation. Everything else runs in cluster.test.mjs.
// Run: node --test tests/cluster/storage.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { adm, admBin, destroyPassed, eventually, inWorkspace, kubectl, lifecycleBack, namespaceOf, run, small } from "./helpers.mjs";

// ADM-126: an emptyDir in either Pod makes a plain `kubectl drain` refuse the
// node. The cluster has one node, so the plain command over the whole node is a
// dry run, and only this workspace's Pods are really drained and come back here.
test("a plain kubectl drain evicts a coding workspace and its Docker engine, which come back with their files", async () => {
  // With /repos, so its Pod has every volume a coding workspace can have.
  await adm("create", "ci-drain", ...small.filter((arg) => arg !== "--no-repositories"));
  const namespace = await namespaceOf("ci-drain");
  const pods = async () => JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json")).items;
  const before = await pods();
  assert.equal(before.length, 2, before.map((pod) => pod.metadata.name).join(" "));
  const node = before[0].spec.nodeName;
  await inWorkspace("ci-drain", "echo kept > ~/drain-proof && echo kept > /workspace/drain-proof");
  // Other software's Pods can still be refused (k3s's metrics-server has an
  // emptyDir), but none of ADM's: not a workspace's, nor the control plane's.
  const { output, refused } = await run("kubectl", ["drain", node, "--ignore-daemonsets", "--dry-run=server"]).then(
    ({ stdout, stderr }) => ({ output: stdout + stderr, refused: [] }),
    ({ stdout, stderr }) => ({
      output: stdout + stderr,
      refused: [...stderr.matchAll(/cannot delete [^:]*: ([^\]\n]*)/g)].flatMap(([, list]) => list.match(/[\w.-]+\/[\w.-]+/g) ?? []),
    }),
  );
  assert.ok(refused.length > 0 || output.includes(before[0].metadata.name), output);
  assert.deepEqual(refused.filter((pod) => pod.startsWith("adm-")), [], output);
  try {
    for (const pod of before) {
      const label = ["adm.dev/workspace-id", "adm.dev/docker-engine-of"].find((name) => pod.metadata.labels[name]);
      await kubectl("drain", node, `--pod-selector=${label}=${pod.metadata.labels[label]}`, "--timeout=180s");
    }
  } finally {
    await kubectl("uncordon", node);
  }
  for (const deployment of ["workspace", "docker"])
    await kubectl("-n", namespace, "rollout", "status", `deploy/${deployment}`, "--timeout=300s");
  const after = await pods();
  for (const pod of before)
    assert.ok(!after.some((other) => other.metadata.uid === pod.metadata.uid), `${pod.metadata.name} was replaced`);
  assert.equal(await inWorkspace("ci-drain", "cat ~/drain-proof /workspace/drain-proof"), "kept\nkept\n");
  await eventually("Docker running a container after the drain", async () =>
    assert.equal((await inWorkspace("ci-drain", "docker run --rm busybox:1.37 echo from-a-container")).trim(), "from-a-container"),
  );
  // /dev/shm is on the scratch disk: open to every user, bigger than a
  // container's own 64Mi, and enough for a browser an agent starts itself.
  assert.equal((await inWorkspace("ci-drain", "stat -c %a /dev/shm")).trim(), "1777");
  await inWorkspace("ci-drain", "head -c 100M /dev/zero > /dev/shm/proof && rm /dev/shm/proof");
  assert.match(await inWorkspace("ci-drain", "chromium --headless --no-sandbox --dump-dom 'data:text/html,<p>after-the-drain</p>' 2>/dev/null"), /<p>after-the-drain<\/p>/);
  await destroyPassed("ci-drain");
});

// ADM-68: a stop leaves the volume and nothing running; whatever needs the Pod
// brings the workspace back, with the same files and Claude conversation.
test("adm stop frees a Claude agent's Pods and a prompt brings it back with its conversation and files", async () => {
  // With /repos, so it has a repository bases volume that the stop must keep.
  await adm("create", "ci-stop", "--harness", "claude", "--prompt", "Say hello.", ...small.filter((arg) => arg !== "--no-repositories"));
  const history = async () => JSON.parse(await adm("history", "ci-stop")).events.map((event) => [event.kind, event.text]);
  const record = async () => JSON.parse(await adm("list", "--json")).find((w) => w.name === "ci-stop");
  await eventually("the first turn over", async () => {
    assert.equal((await record()).activity.status, "idle");
    assert.ok((await history()).some(([kind]) => kind === "assistant"));
  }, 300_000);
  await inWorkspace("ci-stop", "echo kept > ~/stop-proof && echo gone > /var/lib/adm-scratch/stop-proof");
  const before = await history();
  const { id, namespace } = await record();
  const pods = async () => JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json")).items;
  const bases = (await kubectl("get", "pv", "-o", "name")).split("\n").find((pv) => pv.endsWith(`${namespace}-repository-bases`));
  assert.ok(bases, "the workspace has a repository bases volume");

  await adm("stop", "ci-stop");
  assert.deepEqual(await pods(), [], "neither the agent nor its Docker engine runs");
  assert.equal((await kubectl("get", "pv", "-o", "name")).split("\n").find((pv) => pv.endsWith(`${namespace}-repository-bases`)), bases);
  assert.deepEqual([(await record()).phase, (await record()).id], ["stopped", id]);
  assert.match(await adm("status", "ci-stop"), /[Ss]topped/);
  // Neither looking at it, nor updating it, nor a lifecycle restart starts it.
  await adm("update-workspace", "ci-stop");
  await kubectl("-n", "adm-system", "rollout", "restart", "deploy/adm-lifecycle");
  await lifecycleBack();
  await eventually("the lifecycle back", async () => assert.equal((await record()).phase, "stopped"));
  assert.deepEqual(await pods(), []);

  await adm("prompt", "ci-stop", "Are you back?", "--conversation", "continue");
  assert.equal((await record()).phase, "ready");
  const after = await eventually("the prompt answered", async () => {
    const events = await history();
    assert.ok(events.length >= before.length + 2, JSON.stringify(events));
    return events;
  });
  assert.deepEqual(after.slice(0, before.length), before);
  assert.equal(after.filter(([kind, text]) => kind === "user" && text.includes("Are you back?")).length, 1);
  assert.equal((await inWorkspace("ci-stop", "cat ~/stop-proof; ls /var/lib/adm-scratch/stop-proof 2>/dev/null || true")).trim(), "kept");
  await eventually("Docker back", () => inWorkspace("ci-stop", "docker info >/dev/null"));

  // A shell command wakes it too, and a stopped workspace can be destroyed.
  await adm("stop", "ci-stop");
  assert.equal((await inWorkspace("ci-stop", "cat ~/stop-proof")).trim(), "kept");
  await adm("stop", "ci-stop", "--force");
  await adm("destroy", "ci-stop", "--wait");
  assert.equal(await record(), undefined);
});

// ADM-196: every PV of the shared repository bases has the same volume handle,
// so a node has one VolumeAttachment for all of them, naming whichever PV
// attached first, and Longhorn's attacher keeps a finalizer on that PV while
// the attachment exists. Destroying that workspace must not wait for the
// others on the node to stop. The lifecycle Pod mounts the bases too and this
// cluster has one node, so it is stopped while the first workspace attaches.
// Last in this file, because it doesn't wait for the lifecycle at its end.
test("adm destroy finishes while other workspaces on the node keep its repository bases attached", async () => {
  const withRepositories = [...small.filter((option) => option !== "--no-repositories"), "--harness", "none"];
  const lifecycle = ["-n", "adm-system", "deployment/adm-lifecycle"];
  const startLifecycle = async () => {
    await kubectl("scale", ...lifecycle, "--replicas=1");
    await lifecycleBack();
  };
  await adm("create", "ci-bases-a", ...withRepositories);
  const namespace = await namespaceOf("ci-bases-a");
  const volume = `${namespace}-repository-bases`;
  const volumes = async () => JSON.parse(await kubectl("get", "pv", "-o", "json")).items;
  const handle = (await volumes()).find((pv) => pv.metadata.name === volume).spec.csi.volumeHandle;
  const attachedAs = async () => {
    const sharing = (await volumes()).filter((pv) => pv.spec.csi?.volumeHandle === handle).map((pv) => pv.metadata.name);
    return JSON.parse(await kubectl("get", "volumeattachments", "-o", "json")).items
      .filter((attachment) => sharing.includes(attachment.spec.source.persistentVolumeName))
      .map((attachment) => [attachment.spec.source.persistentVolumeName, attachment.status?.attached]);
  };
  const readsBases = (of) =>
    kubectl("-n", of, "exec", "deployment/workspace", "-c", "repositories", "--", "ls", "/var/lib/adm-repository-bases");

  try {
    await kubectl("scale", ...lifecycle, "--replicas=0");
    await kubectl("-n", namespace, "scale", "deployment/workspace", "--replicas=0");
    await eventually("the bases detached", async () => assert.deepEqual(await attachedAs(), []), 300_000);
    await kubectl("-n", namespace, "scale", "deployment/workspace", "--replicas=1");
    await eventually("the bases attached for ci-bases-a", async () => assert.deepEqual(await attachedAs(), [[volume, true]]), 300_000);
  } finally {
    await startLifecycle();
  }
  await adm("create", "ci-bases-b", ...withRepositories);
  await run(admBin, ["destroy", "ci-bases-a", "--wait"], { timeout: 300_000 });
  assert.ok(!JSON.parse(await adm("list", "--json")).some((workspace) => workspace.name === "ci-bases-a"));

  // The old PV is still there, held by the attachment the others use...
  const held = (await volumes()).find((pv) => pv.metadata.name === volume);
  assert.ok(held?.metadata.deletionTimestamp, JSON.stringify(held?.metadata));
  assert.ok(held.metadata.finalizers.some((name) => name.startsWith("external-attacher/")), JSON.stringify(held.metadata));
  assert.deepEqual(await attachedAs(), [[volume, true]]);
  // ...and both a running and a new workspace read the bases through it.
  await readsBases(await namespaceOf("ci-bases-b"));
  await adm("create", "ci-bases-c", ...withRepositories);
  await readsBases(await namespaceOf("ci-bases-c"));
  assert.deepEqual(await attachedAs(), [[volume, true]]);

  // Kubernetes removes it once nothing on the node uses the bases.
  await Promise.all(["ci-bases-b", "ci-bases-c"].map((name) => adm("destroy", name, "--wait")));
  try {
    await kubectl("scale", ...lifecycle, "--replicas=0");
    await eventually("the destroyed workspace's PV gone", async () =>
      assert.ok(!(await volumes()).some((pv) => pv.metadata.name === volume)), 300_000);
  } finally {
    await kubectl("scale", ...lifecycle, "--replicas=1");
  }
});
