// End-to-end tests on the throwaway CI cluster brought up by tests/cluster/up.sh:
// real k3s, Longhorn, lifecycle, images and Pods, driven only through `adm`
// and kubectl the way a person would. GitHub and Anthropic are the fakes in
// outside-services.mjs. Run: node --test tests/cluster/cluster.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { statusRow } from "./status-row.mjs";

const run = promisify(execFile);
const admBin = process.env.ADM_BIN ?? join(homedir(), ".local/bin/adm");
const adm = async (...args) => {
  try {
    return (await run(admBin, args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
  } catch (error) {
    throw new Error(`adm ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? error.message}`);
  }
};
const kubectl = async (...args) =>
  (await run("kubectl", args, { maxBuffer: 16 << 20, timeout: 600_000 })).stdout;
const inWorkspace = (name, script) => adm("exec", name, "--", "sh", "-c", script);
const namespaceOf = async (name) =>
  (await adm("inspect", name)).match(/^ {2}Namespace: (\S+)/m)[1];

// Pod start helpers run in the background once the runner holds its lease,
// so their result is read with a deadline rather than at a fixed moment.
async function eventually(what, check, ms = 120_000) {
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

// A label an update puts back, so the next adm update-workspace has something
// to change (ADM-215: it leaves a workspace that is already current running).
const makeStale = (namespace) =>
  kubectl("-n", namespace, "label", "configmap", "workspace-runtime", "adm.dev/role=stale", "--overwrite");

async function restartPod(name) {
  const namespace = await namespaceOf(name);
  const before = (await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "name"))
    .split("\n")
    .filter((pod) => pod.includes("/workspace-"));
  await kubectl("-n", namespace, "delete", ...before, "--wait=true");
  await kubectl("-n", namespace, "rollout", "status", "deploy/workspace", "--timeout=300s");
}

const author = (name) =>
  inWorkspace(name, "printf '%s <%s>' \"$(git config --get user.name)\" \"$(git config --get user.email)\"");
const CI_AUTHOR = "ADM CI <424242+adm-ci@users.noreply.github.com>";
// Each coding workspace reserves 500m CPU (TASK-251), so a test frees its
// workspaces when it passes, or the single 4-CPU CI node fills up and later
// creates stay Pending. A failed test keeps them for tests/cluster/diagnose.sh.
const destroyPassed = async (...names) => {
  for (const name of names) await adm("destroy", name);
};
const small = ["--no-attach", "--no-repositories", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi"];

test("a new coding workspace commits as the cluster's GitHub account, and again after its Pod restarts", async () => {
  await adm("create", "ci-git-author", ...small);
  // ADM-173: adm nodes counts it on this cluster's one node, with real numbers
  // from the kubelet and from k3s's metrics-server.
  await eventually("adm nodes shows the CI node with its use", async () => {
    const { nodes, metricsError } = JSON.parse(await adm("nodes", "--json"));
    assert.equal(metricsError, null);
    assert.equal(nodes.length, 1);
    const [node] = nodes;
    assert.equal(node.problem, null);
    assert.ok(node.workspaces >= 1, JSON.stringify(node));
    for (const resource of [node.memory, node.cpu]) {
      assert.ok(resource.allocatable > 0 && resource.capacity >= resource.allocatable, JSON.stringify(node));
      assert.ok(resource.used > 0 && resource.requested > 0 && resource.limits >= resource.requested, JSON.stringify(node));
    }
  });
  await eventually("git author on first start", async () => assert.equal(await author("ci-git-author"), CI_AUTHOR));
  await inWorkspace("ci-git-author", "rm /workspace/.adm/gitconfig");
  await restartPod("ci-git-author");
  await eventually("git author after a restart", async () => assert.equal(await author("ci-git-author"), CI_AUTHOR));
  await destroyPassed("ci-git-author");
});

// A Claude Code agent (TASK-255: one harness per workspace, no --claude).
test("Claude Code comes back by itself after its workspace Pod restarts", async () => {
  await adm("create", "ci-claude", "--harness", "claude", "--prompt", "Say hello.", ...small);
  const claudeRunning = async () =>
    assert.equal((await inWorkspace("ci-claude", "tmux display-message -p -t =claude: '#{pane_current_command}'")).trim(), "claude");
  await eventually("Claude running after adm create --harness claude", claudeRunning);
  // ADM-217: provider-auth's push after a login refresh reaches the workspace
  // from the lifecycle Pod's loopback, and nobody else may ask for it.
  const pushLogin = "fetch(process.argv[1] + '/v1/claude-login/push', { method: 'POST' }).then(async (r) => console.log(JSON.stringify({ status: r.status, body: await r.json() })))";
  const push = JSON.parse(
    (await run("kubectl", ["-n", "adm-system", "exec", "deploy/adm-lifecycle", "-c", "provider-auth", "--", "node", "-e", pushLogin, "http://127.0.0.1:7433"])).stdout,
  );
  assert.equal(push.status, 200, JSON.stringify(push));
  assert.ok(push.body.pushed.includes("ci-claude"), JSON.stringify(push));
  assert.deepEqual(push.body.failed, []);
  const fromWorkspace = JSON.parse(await inWorkspace("ci-claude", `node -e "${pushLogin}" "$ADM_LIFECYCLE_URL"`));
  assert.equal(fromWorkspace.status, 401, JSON.stringify(fromWorkspace));
  await restartPod("ci-claude");
  await eventually("Claude running after a restart", claudeRunning);
  await destroyPassed("ci-claude");
});

// TASK-268: a workspace with no agent is just a shell. Its runner holds the
// lease (so git gets the cluster's GitHub identity) but never opens Pi, and
// nothing agent-related runs.
test("a workspace created with --harness none is a shell with no agent", async () => {
  await adm("create", "ci-no-agent", "--harness", "none", ...small);
  const listed = JSON.parse(await adm("list", "--json")).find((w) => w.name === "ci-no-agent");
  assert.equal(listed.harness, "none", JSON.stringify(listed));
  assert.match(await adm("status", "ci-no-agent"), /Harness: none \(no agent; open a shell with adm ci-no-agent\)/);
  await eventually("git author in the shell", async () => assert.equal(await author("ci-no-agent"), CI_AUTHOR));
  const id = listed.id;
  assert.equal(
    (await inWorkspace("ci-no-agent", `ls -d /workspace/.adm/runtime/sessions/${id} 2>/dev/null; echo end`)).trim(),
    "end",
    "no Pi state in a workspace with no agent",
  );
  const processes = await inWorkspace(
    "ci-no-agent",
    "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done",
  );
  assert.match(processes, /runner\.mjs/, "the runner still holds the lease");
  // No browser MCP and no Claude Code (adm-claude run / claude --remote-control).
  assert.doesNotMatch(processes, /playwright|remote-control|adm-claude run/, processes);
  await assert.rejects(adm("prompt", "ci-no-agent", "hi"), /has no agent \(harness none\)/);
  await destroyPassed("ci-no-agent");
});

// TASK-310: adm resize changes a running workspace's limits in place, through
// the namespace's LimitRange (which sizes every later Pod) and the Pod's resize
// subresource, so the Pod, its scratch disk and ~ stay. Only the agent's and
// the Docker engine's containers take their limits from the LimitRange.
test("adm resize changes a workspace's memory in place, keeps it on a new Pod, and refuses a decrease below use", async () => {
  await adm("create", "ci-resize", "--harness", "none", "--no-attach", "--no-repositories", "--storage-size", "2Gi", "--cpu", "1", "--memory", "1Gi");
  const namespace = await namespaceOf("ci-resize");
  const pods = async () => JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json")).items
    .filter((pod) => pod.status.phase === "Running" && !pod.metadata.deletionTimestamp);
  const podOf = async (deployment) => {
    const found = (await pods()).filter((pod) => pod.metadata.name.startsWith(`${deployment}-`));
    assert.equal(found.length, 1, found.map((pod) => pod.metadata.name).join(", "));
    return found[0];
  };
  const container = (pod, name) => [...pod.spec.containers, ...(pod.spec.initContainers ?? [])].find((c) => c.name === name);
  const applied = (pod, name) => pod.status.containerStatuses.find((c) => c.name === name).resources;
  const resources = (cpu, memory) => ({ requests: { cpu: "500m", memory: "1Gi" }, limits: { cpu, memory } });

  // What the LimitRange gave the Pods at admission: the agent's container gets
  // TASK-251's requests and the workspace's limits, Docker the same limits and
  // its own requests, and every other container keeps its own.
  const workspace = await podOf("workspace");
  const docker = await podOf("docker");
  assert.deepEqual(container(workspace, "dev").resources, resources("1", "1Gi"));
  assert.deepEqual(container(docker, "docker").resources, { requests: { cpu: "50m", memory: "128Mi" }, limits: { cpu: "1", memory: "1Gi" } });
  for (const [pod, name] of [[workspace, "initialize"], [workspace, "home"], [docker, "prepare"]])
    assert.notEqual(container(pod, name).resources.limits.memory, "1Gi", `${name} keeps its own limits`);

  await inWorkspace("ci-resize", "echo kept > ~/resize-proof && echo kept > /var/lib/adm-scratch/resize-proof");
  // Nothing fits a size bigger than every node.
  await assert.rejects(adm("resize", "ci-resize", "--memory", "1000Gi"), /memory 1000Gi is more than any node can hold: the largest, \S+, has \S+ allocatable/);

  // Up, in place: the same Pods, the new limit applied, the files still there.
  assert.match(await adm("resize", "ci-resize", "--memory", "2Gi"), /in place/);
  const grown = await podOf("workspace");
  assert.equal(grown.metadata.uid, workspace.metadata.uid, "resized in place, not replaced");
  assert.equal((await podOf("docker")).metadata.uid, docker.metadata.uid);
  assert.deepEqual(container(grown, "dev").resources, resources("1", "2Gi"));
  assert.equal(applied(grown, "dev").limits.memory, "2Gi");
  assert.equal(container(await podOf("docker"), "docker").resources.limits.memory, "2Gi");
  assert.equal((await inWorkspace("ci-resize", "cat ~/resize-proof /var/lib/adm-scratch/resize-proof")).trim(), "kept\nkept");
  assert.match(await adm("status", "ci-resize"), /Size: 1 CPU, 2Gi memory/);

  // Down below what the container uses: refused, and nothing changes or restarts.
  await inWorkspace("ci-resize", "nohup node -e 'const kept=[];for(let i=0;i<14;i++)kept.push(Buffer.alloc(100<<20,1));setInterval(()=>kept.length,1e6)' >/dev/null 2>&1 & echo started");
  await eventually("the memory holder using over 1.2Gi", async () =>
    assert.ok(Number(await inWorkspace("ci-resize", "cat /sys/fs/cgroup/memory.current")) > 1.2 * 2 ** 30), 60_000);
  const refused = await adm("resize", "ci-resize", "--memory", "1Gi").then(() => "", (error) => error.message);
  console.log(`a memory decrease below use on this cluster: ${refused || "applied"}`);
  assert.match(refused, /resize refused/);
  const held = await podOf("workspace");
  assert.equal(held.metadata.uid, workspace.metadata.uid);
  assert.equal(held.status.containerStatuses.find((c) => c.name === "dev").restartCount, 0, "the container never restarted");
  assert.equal(container(held, "dev").resources.limits.memory, "2Gi");
  // [.] keeps the pattern from matching this sh -c command line itself.
  assert.match(await inWorkspace("ci-resize", "pgrep -f 'Buffer[.]alloc' || true"), /\d/, "the memory holder still runs");

  // Down above what it uses: in place.
  await inWorkspace("ci-resize", "pkill -f 'Buffer[.]alloc'; true");
  await adm("resize", "ci-resize", "--memory", "1536Mi");
  assert.equal(applied(await podOf("workspace"), "dev").limits.memory, "1536Mi");

  // A new Pod gets the resized limits and exactly TASK-251's requests.
  await restartPod("ci-resize");
  const restarted = await podOf("workspace");
  assert.deepEqual(container(restarted, "dev").resources, resources("1", "1536Mi"));
  // ADM-215: already on the installed release, so update-workspace leaves it
  // running, by name and by --image with the tag its Pod was started from.
  const { image } = container(restarted, "dev");
  for (const args of [[], ["--image", image]]) {
    assert.match(await adm("update-workspace", "ci-resize", ...args), /ci-resize \(\S+\) is already current on \S+; left running/);
    assert.equal((await podOf("workspace")).metadata.uid, restarted.metadata.uid);
  }
  // The same build by digest is compared with what the node pulled.
  const [repository] = image.split(/[:@](?=[^/]*$)/);
  const digest = restarted.status.containerStatuses.find((c) => c.name === "dev").imageID.split("@")[1];
  assert.match(await adm("update-workspace", "ci-resize", "--image", `${repository}@${digest}`), /already current/);
  assert.equal((await podOf("workspace")).metadata.uid, restarted.metadata.uid);
  // With something to change, its new Pod gets the resized limits too.
  await makeStale(namespace);
  await adm("update-workspace", "ci-resize");
  const updated = await podOf("workspace");
  assert.notEqual(updated.metadata.uid, restarted.metadata.uid);
  assert.deepEqual(container(updated, "dev").resources, resources("1", "1536Mi"));
  assert.match(await adm("inspect", "ci-resize"), /^ {2}Memory: 1536Mi$/m);
  await destroyPassed("ci-resize");
});

// TASK-317: kubectl port-forward exits on the first refused connection, which
// ended adm port whenever the dev server in the workspace restarted. A
// refused connection now fails only itself and the same adm port serves the
// next request once something listens.
test("adm port survives a refused connection and then serves a request", async (t) => {
  await adm("create", "ci-port", "--harness", "none", ...small);
  const local = await new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  let stderr = "";
  const forward = spawn(admBin, ["port", "ci-port", "8123", "--local-port", String(local)]);
  forward.stderr.on("data", (chunk) => (stderr += chunk));
  let exited = null;
  forward.on("exit", (code, signal) => (exited = { code, signal }));
  t.after(() => forward.kill());
  const url = `http://127.0.0.1:${local}/`;
  // Nothing listens on 8123 in the Pod yet: the request fails...
  await eventually("adm port listening", async () => {
    assert.match(stderr, new RegExp(`http://127\\.0\\.0\\.1:${local}`), stderr);
  });
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(30_000) }));
  await eventually("the refusal reported", async () => assert.match(stderr, /connection refused/, stderr));
  assert.equal(exited, null, `adm port exited: ${stderr}`);
  // ...and once a server is up, the same adm port serves the next one.
  await inWorkspace(
    "ci-port",
    "mkdir -p /tmp/site && echo served > /tmp/site/index.html && setsid nohup python3 -m http.server 8123 --directory /tmp/site >/dev/null 2>&1 < /dev/null &",
  );
  await eventually("a request through the same adm port", async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    assert.equal((await response.text()).trim(), "served");
  });
  assert.equal(exited, null, `adm port exited: ${stderr}`);
  forward.kill();
  await destroyPassed("ci-port");
});

test("a coding workspace runs Docker containers through its own rootless Docker", async () => {
  await adm("create", "ci-docker", ...small);
  await eventually("Docker answering in the workspace", async () =>
    assert.match(await inWorkspace("ci-docker", "docker info --format '{{.ServerVersion}}'"), /^\d+\.\d+/),
  );
  assert.equal((await inWorkspace("ci-docker", "docker run --rm busybox:1.37 echo from-a-container")).trim(), "from-a-container");
  await destroyPassed("ci-docker");
});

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

// TASK-171: Docker Hub pulls go through the cluster image cache, so a second
// workspace's pull of the same image is served from the cache's copy.
test("a second workspace's Docker Hub pull comes from the cluster image cache", async () => {
  await adm("create", "ci-cache-a", ...small);
  await adm("create", "ci-cache-b", ...small);
  for (const name of ["ci-cache-a", "ci-cache-b"]) {
    await eventually(`Docker answering in ${name}`, async () =>
      assert.match(await inWorkspace(name, "docker info --format '{{.ServerVersion}}'"), /^\d+\.\d+/),
    );
  }
  const cacheLog = () => kubectl("-n", "adm-system", "logs", "deploy/adm-image-cache", "-c", "registry");
  await inWorkspace("ci-cache-a", "docker pull -q busybox:1.36");
  const first = await cacheLog();
  assert.match(first, /\/v2\/library\/busybox\/blobs\//, "the first pull went through the cache");
  await inWorkspace("ci-cache-b", "docker pull -q busybox:1.36");
  const second = (await cacheLog()).slice(first.length);
  assert.match(second, /\/v2\/library\/busybox\/blobs\//, "the second pull was served by the cache");
  assert.doesNotMatch(second, /Challenge established with upstream/, "the cache did not go back to Docker Hub");
  const listed = JSON.parse(await adm("images", "list", "--json"));
  const busybox = listed.images.find((image) => image.image === "busybox:1.36");
  assert.ok(busybox?.cached, JSON.stringify(listed));
  assert.deepEqual(busybox.workspaces.map((w) => w.name).sort(), ["ci-cache-a", "ci-cache-b"]);
  const pruned = JSON.parse(await adm("images", "prune", "--workspaces", "--json"));
  assert.ok(pruned.freedBytes > 0, JSON.stringify(pruned));
  assert.ok(!JSON.parse(await adm("images", "list", "--json")).images.some((image) => image.image === "busybox:1.36"));
  await destroyPassed("ci-cache-a", "ci-cache-b");
});

// Live 2026-12-03: a bot made before bots had a working folder kept its old
// runtime config through `adm update` and crash-looped on the new runner; once
// update rewrote the config, the runner refused it as a different identity.
// Since TASK-226 workspaces are updated by `adm update-workspace`.
test("adm update-workspace brings a bot made by an older release up to date instead of crash-looping it", async () => {
  await adm("create", "ci-old-bot", "--role", "bot", "--no-attach", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi");
  const namespace = await namespaceOf("ci-old-bot");
  const runtimeConfig = async () =>
    JSON.parse(await kubectl("-n", namespace, "get", "configmap", "workspace-runtime", "-o", "jsonpath={.data.workspace\\.json}"));
  // Recreate what an older release left: no localRoot or cwd in the mounted
  // config or in the runner's own saved registry on the volume.
  const old = await runtimeConfig();
  delete old.localRoot;
  delete old.cwd;
  await kubectl("-n", namespace, "patch", "configmap", "workspace-runtime", "--type", "merge", "-p",
    JSON.stringify({ data: { "workspace.json": JSON.stringify(old) } }));
  await inWorkspace("ci-old-bot", `node -e '
    const fs = require("fs"), path = "/workspace/.adm/runtime/workspaces.json";
    const saved = JSON.parse(fs.readFileSync(path, "utf8")).map(({ localRoot, cwd, ...rest }) => rest);
    fs.writeFileSync(path, JSON.stringify(saved));'`);
  // Its next start crash-loops on the new runner, as toronto-events did.
  await kubectl("-n", namespace, "delete", "pods", "-l", "app.kubernetes.io/managed-by=adm", "--wait=true");
  await adm("update-workspace", "ci-old-bot");
  assert.equal((await runtimeConfig()).localRoot, "/workspace");
  const bot = statusRow(await adm("status", "ci-old-bot"), "ci-old-bot");
  assert.deepEqual([bot.ROLE, bot.PHASE, bot.RUNTIME], ["bot", "ready", "Ready"], JSON.stringify(bot));
  await destroyPassed("ci-old-bot");
});

// TASK-163 (Nick 2026-12-11: update forward). Live 2026-12-03 a failed
// update was replayed with its old image after a newer one had started, and
// left `Workspace failure` on a healthy workspace. A release whose code image
// does not exist makes the first update fail for real.
test("a newer adm update-workspace replaces a failed update, which never runs again", async () => {
  await adm("create", "ci-forward", ...small);
  const namespace = await namespaceOf("ci-forward");
  const release = dirname(dirname(realpathSync(admBin)));
  const goodImage = readFileSync(join(release, "CODE_IMAGE"), "utf8").trim();
  const missingImage = goodImage.replace(/(@sha256:[0-9a-f]+|:[^:/]+)$/, "") + ":adm-ci-does-not-exist";
  const brokenRelease = mkdtempSync(join(tmpdir(), "adm-broken-release-"));
  for (const entry of readdirSync(release)) {
    if (entry !== "CODE_IMAGE") symlinkSync(join(release, entry), join(brokenRelease, entry));
  }
  writeFileSync(join(brokenRelease, "CODE_IMAGE"), `${missingImage}\n`);
  const failed = await run(admBin, ["--project-dir", brokenRelease, "update-workspace", "ci-forward"], {
    maxBuffer: 16 << 20,
    timeout: 600_000,
  }).then(
    () => assert.fail("an update to a missing image must fail"),
    (error) => error.stderr,
  );
  const failedId = failed.match(/workspace operation (\S+) targets/)?.[1];
  assert.ok(failedId, failed);
  // The lifecycle gives up on the rollout after 180 s; the client may stop waiting first.
  await eventually("the missing-image update fails", async () =>
    assert.match(await adm("status", "ci-forward"), /Workspace failure/), 300_000);

  const { stderr } = await run(admBin, ["update-workspace", "ci-forward"], { maxBuffer: 16 << 20, timeout: 600_000 });
  assert.match(stderr, new RegExp(`replaces update operation ${failedId}, which will not run again`));
  const status = await adm("status", "ci-forward");
  assert.doesNotMatch(status, /Workspace failure/, status);
  const row = statusRow(status, "ci-forward");
  assert.deepEqual([row.ROLE, row.PHASE, row.RUNTIME], ["coding", "ready", "Ready"], JSON.stringify(row));
  // The failed operation is not resumable, and the Pod keeps the release image.
  await assert.rejects(
    adm("--project-dir", brokenRelease, "update-workspace", "ci-forward", "--operation-id", failedId),
    /superseded/,
  );
  const images =
    (await kubectl("-n", namespace, "get", "deploy/workspace", "-o", "jsonpath={..image}")) +
    (await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "jsonpath={..image}"));
  assert.ok(images.includes(goodImage), images);
  assert.ok(!images.includes(missingImage), images);
  await destroyPassed("ci-forward");
});

// TASK-238: a Claude connector the operator approved runs the real adm inside
// the cluster: the server's in-cluster kubectl, its ServiceAccount and the
// release image, with nothing from this client. Anti-affinity is only
// preferred (ADM-182), so the single CI node runs both replicas, and
// `adm external-mcp url` returns once they are rolled out and ready: ready
// means the lifecycle answers with the same release.
test("an approved Claude connector runs adm in the cluster through the external MCP", async (t) => {
  const { connect, execute } = await import("../../packages/external-mcp/test/fixture.mjs");
  await adm("external-mcp", "url", "https://adm-ci.example.test/mcp");
  const pods = JSON.parse(await kubectl("-n", "adm-system", "get", "pods", "-l", "app.kubernetes.io/name=adm-external-mcp", "-o", "json"));
  const ready = pods.items.filter((pod) => !pod.metadata.deletionTimestamp && pod.status.conditions?.some((c) => c.type === "Ready" && c.status === "True"));
  assert.equal(ready.length, 2, JSON.stringify(pods.items.map((pod) => [pod.metadata.name, pod.status.phase, pod.status.conditions])));
  const release = readFileSync(join(dirname(dirname(realpathSync(admBin))), "VERSION"), "utf8").trim();
  for (const pod of ready)
    assert.ok(pod.spec.containers[0].env.some((v) => v.name === "ADM_RELEASE" && v.value === release), JSON.stringify(pod.spec.containers[0].env));
  const forward = spawn("kubectl", ["-n", "adm-system", "port-forward", "service/adm-external-mcp", ":8080"]);
  t.after(() => forward.kill());
  const port = await new Promise((resolve, reject) => {
    forward.stdout.on("data", (chunk) => {
      const found = /Forwarding from 127\.0\.0\.1:(\d+)/.exec(String(chunk));
      if (found) resolve(found[1]);
    });
    forward.on("exit", (code) => reject(new Error(`kubectl port-forward exited with ${code}`)));
  });
  const origin = `http://127.0.0.1:${port}`;
  // The operator approves from this client; the connector never needs it again.
  const operator = {
    client: async (args) => {
      try {
        return { code: 0, ...(await run(admBin, args)) };
      } catch (error) {
        return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? error.message };
      }
    },
  };
  const session = await connect(operator, origin, { resource: "https://adm-ci.example.test/mcp" });
  const listed = await execute(`${origin}/mcp`, session.access_token, 'return await adm(["list","--json"])');
  assert.equal(listed.status, 200, JSON.stringify(listed));
  assert.equal(listed.value.exitCode, 0, listed.value.stderr);
  assert.ok(Array.isArray(JSON.parse(listed.value.stdout)));
  const grants = JSON.parse(await adm("external-mcp", "clients", "--json"));
  await adm("external-mcp", "revoke", grants.at(-1).id);
  assert.equal((await execute(`${origin}/mcp`, session.access_token, "return 1")).status, 401);
});

// TASK-161: a bot sees what its Claude Code agent asks. The bot's own tools
// (the MCP server its Claude uses, on the bot Pod's identity) create a Claude
// agent whose task makes the fake Anthropic ask an AskUserQuestion; the
// bot's monitorAgent and listAgents then show the question and its options.
test("a bot sees the question its Claude Code agent is waiting on", async () => {
  await adm("create", "ci-question-bot", "--role", "bot", "--no-attach", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi");
  const botTool = async (name, args) => {
    const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const output = await adm("exec", "ci-question-bot", "--", "sh", "-c", 'printf "%s\\n" "$1" | node /opt/adm/bot-mcp.mjs', "sh", call);
    const reply = JSON.parse(output.trim().split("\n").at(-1));
    assert.equal(reply.result.isError, false, `${name}: ${reply.result.content[0].text}`);
    return JSON.parse(reply.result.content[0].text);
  };
  const created = await botTool("createAgent", {
    name: "ci-question-agent",
    harness: "claude",
    prompt: "please ASK me which colour to use",
    storageSize: "2Gi",
    cpu: "1",
    memory: "2Gi",
  });
  const question = {
    header: "Colour",
    question: "Which colour?",
    multiSelect: false,
    options: [
      { label: "Red", description: "red" },
      { label: "Blue", description: "blue" },
    ],
  };
  const monitored = await eventually(
    "the agent waiting on its question",
    async () => {
      const value = await botTool("monitorAgent", { agentId: created.workspaceId, last: 5 });
      assert.equal(value.status.status, "waiting", JSON.stringify(value.status));
      // The question can reach Claude's transcript just after its status says waiting.
      assert.deepEqual(value.status.pendingQuestions, [question]);
      return value;
    },
    600_000,
  );
  assert.equal(monitored.status.harness, "claude");
  const listed = await botTool("listAgents", {});
  const agent = listed.agents.find((entry) => entry.id === created.workspaceId);
  assert.deepEqual(agent.pendingQuestions, [question], JSON.stringify(agent));
  assert.match(await adm("status", "ci-question-agent"), /Colour: Which colour\?\n {4}- Red: red\n {4}- Blue: blue/);
  await destroyPassed("ci-question-agent", "ci-question-bot");
});

// TASK-176: coding workspaces on one node share one cache folder for Go's
// build and module caches, Cargo's registry and git checkouts, and npm's
// cache. adm-dev has Go and Rust; the CI cluster has one node, so both
// workspaces are on it.
const devImage = () =>
  readFileSync(join(dirname(dirname(realpathSync(admBin))), "CODE_IMAGE"), "utf8").trim().replace("/adm-code", "/adm-dev");
const writeInWorkspace = (name, path, text) =>
  inWorkspace(name, `mkdir -p "$(dirname ${path})" && printf %s ${Buffer.from(text).toString("base64")} | base64 -d > ${path}`);
const GO_PROBE = {
  "~/probe/go/go.mod": "module example.com/probe\n\ngo 1.22\n",
  "~/probe/go/main.go":
    'package main\n\nimport (\n\t"encoding/json"\n\t"fmt"\n\t"net/http"\n)\n\nfunc main() {\n\tb, _ := json.Marshal(map[string]int{"ok": http.StatusOK})\n\tfmt.Println(string(b))\n}\n',
};
const CARGO_TOML = '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "=1.0.11"\n';

test("a second coding workspace on the node builds Go, fetches crates and installs npm packages from the shared cache", async () => {
  const image = devImage();
  for (const name of ["ci-node-cache-a", "ci-node-cache-b"]) {
    await adm("create", name, ...small, "--role", "coding", "--image", image);
    for (const [path, text] of Object.entries(GO_PROBE)) await writeInWorkspace(name, path, text);
    await writeInWorkspace(name, "~/probe/rust/Cargo.toml", CARGO_TOML);
    await writeInWorkspace(name, "~/probe/rust/src/main.rs", "fn main() { println!(\"{}\", itoa::Buffer::new().format(7)); }\n");
  }
  // The image's defaults put every cache in the node folder.
  assert.equal(
    (await inWorkspace("ci-node-cache-b", "go env GOCACHE GOMODCACHE && readlink \"$CARGO_HOME/registry\" \"$CARGO_HOME/git\" && echo \"$npm_config_cache\"")).trim(),
    [
      "/var/lib/adm-node-cache/go-build",
      "/var/lib/adm-node-cache/go-mod",
      "/var/lib/adm-node-cache/cargo/registry",
      "/var/lib/adm-node-cache/cargo/git",
      "/var/lib/adm-node-cache/npm",
    ].join("\n"),
  );

  // Go: the second build compiles nothing.
  assert.match(await inWorkspace("ci-node-cache-a", "cd ~/probe/go && go build -x ./... 2>&1"), /\/compile /);
  const second = await inWorkspace("ci-node-cache-b", "cd ~/probe/go && go build -x ./... 2>&1 && ./probe");
  assert.doesNotMatch(second, /\/compile /, second);
  assert.match(second, /\{"ok":200\}/);

  // Cargo: the second workspace fetches the same Cargo.lock offline.
  await inWorkspace("ci-node-cache-a", "cd ~/probe/rust && cargo generate-lockfile -q && cargo fetch -q");
  const lock = await inWorkspace("ci-node-cache-a", "cat ~/probe/rust/Cargo.lock");
  await writeInWorkspace("ci-node-cache-b", "~/probe/rust/Cargo.lock", lock);
  await inWorkspace("ci-node-cache-b", "cd ~/probe/rust && cargo fetch --offline --locked");
  assert.equal((await inWorkspace("ci-node-cache-b", "cd ~/probe/rust && cargo run -q --offline --locked")).trim(), "7");

  // npm: the second workspace installs the same lockfile offline.
  await inWorkspace("ci-node-cache-a", "mkdir -p ~/probe/npm && cd ~/probe/npm && npm init -y >/dev/null && npm install --no-audit --no-fund is-number@7.0.0 >/dev/null");
  for (const file of ["package.json", "package-lock.json"]) {
    await writeInWorkspace("ci-node-cache-b", `~/probe/npm/${file}`, await inWorkspace("ci-node-cache-a", `cat ~/probe/npm/${file}`));
  }
  await inWorkspace("ci-node-cache-b", "cd ~/probe/npm && npm ci --offline --no-audit --no-fund >/dev/null && test -f node_modules/is-number/package.json");

  // Nothing above landed on the replicated work volume, so adm status warns about nothing.
  assert.doesNotMatch(await adm("status", "ci-node-cache-b"), /Warning: .* replicated work volume/);
});

test("a bot has no access to the coding workspaces' node cache", async () => {
  await adm("create", "ci-node-cache-bot", "--role", "bot", "--no-attach", "--storage-size", "2Gi", "--cpu", "1", "--memory", "2Gi");
  await inWorkspace("ci-node-cache-a", "echo coding > /var/lib/adm-node-cache/ci-marker");
  const namespace = await namespaceOf("ci-node-cache-bot");
  const pods = JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json"));
  for (const pod of pods.items) {
    assert.ok(!(pod.spec.volumes ?? []).some((volume) => volume.hostPath), `${pod.metadata.name} mounts a host folder`);
  }
  assert.equal((await inWorkspace("ci-node-cache-bot", "test -e /var/lib/adm-node-cache/ci-marker && echo seen || echo absent")).trim(), "absent");
  await destroyPassed("ci-node-cache-bot");
});

test("a workspace whose dev container puts GOCACHE on the work volume keeps it, and adm status warns", async () => {
  // Stands in for a project image's ENV (clubhouse sets this one): the dev
  // container's environment is what agent shells get either way.
  const namespace = await namespaceOf("ci-node-cache-b");
  await kubectl("-n", namespace, "set", "env", "deployment/workspace", "-c", "dev", "GOCACHE=/workspace/.adm/go-build-cache");
  await kubectl("-n", namespace, "rollout", "status", "deployment/workspace", "--timeout=300s");
  await eventually("the new GOCACHE in the workspace", async () =>
    assert.equal((await inWorkspace("ci-node-cache-b", "go env GOCACHE")).trim(), "/workspace/.adm/go-build-cache"),
  );
  assert.match(
    await adm("status", "ci-node-cache-b"),
    /Warning: GOCACHE is \/workspace\/\.adm\/go-build-cache, on the replicated work volume/,
  );
  assert.match(await adm("doctor"), /ci-node-cache-b: GOCACHE is \/workspace\/\.adm\/go-build-cache, on the replicated work volume/);
  await destroyPassed("ci-node-cache-b");
});

test("the node cache evicts its least recently used entries past a small cap", async () => {
  const dir = "/var/lib/adm-node-cache/npm/_cacache/content-v2/sha512/ci";
  await inWorkspace("ci-node-cache-a", [
    `mkdir -p ${dir}`,
    `head -c 10485760 /dev/urandom > ${dir}/oldest`,
    `head -c 10485760 /dev/urandom > ${dir}/older`,
    `touch -d '3 days ago' ${dir}/oldest`,
    `touch -d '2 days ago' ${dir}/older`,
  ].join(" && "));
  const used = Number((await inWorkspace("ci-node-cache-a", "du -s --block-size=1 /var/lib/adm-node-cache | cut -f1")).trim());
  // Room for everything but 5 MiB: deleting the oldest 10 MiB entry is enough.
  const cap = used - 5 * 2 ** 20;
  await kubectl("-n", "adm-system", "set", "env", "daemonset/adm-node-cache", `ADM_NODE_CACHE_CAP=${cap}`, "ADM_NODE_CACHE_INTERVAL_SECONDS=5");
  try {
    await kubectl("-n", "adm-system", "rollout", "status", "daemonset/adm-node-cache", "--timeout=300s");
    await eventually("the oldest entry evicted", async () =>
      assert.equal((await inWorkspace("ci-node-cache-a", `test -e ${dir}/oldest && echo kept || echo evicted`)).trim(), "evicted"),
    );
    assert.equal((await inWorkspace("ci-node-cache-a", `test -e ${dir}/older && echo kept || echo evicted`)).trim(), "kept");
    assert.match(await adm("system-log", "--service", "node-cache", "--since", "10m"), /evicted 1 entry/);
  } finally {
    await kubectl("-n", "adm-system", "set", "env", "daemonset/adm-node-cache", "ADM_NODE_CACHE_CAP=30Gi", "ADM_NODE_CACHE_INTERVAL_SECONDS-");
  }
  await destroyPassed("ci-node-cache-a");
});

// ADM-183: this cluster has one node, so there is never a free one for the new
// failover Pod. The second replica can't be placed here and stays Pending.
test("adm-failover moves to its new release when no other node is free", async () => {
  const pods = async () =>
    JSON.parse(await kubectl("-n", "adm-system", "get", "pods", "-l", "app.kubernetes.io/name=adm-failover", "-o", "json")).items;
  const ready = (pod) =>
    pod.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True");
  await eventually("a failover Pod runs", async () => assert.ok((await pods()).some(ready)), 180_000);
  const old = (await pods()).map((pod) => pod.metadata.uid);
  await kubectl("-n", "adm-system", "rollout", "restart", "deployment/adm-failover");
  await eventually(
    "only new failover Pods, one of them running",
    async () => {
      const now = await pods();
      assert.deepEqual(now.filter((pod) => old.includes(pod.metadata.uid)).map((pod) => pod.metadata.name), []);
      assert.ok(now.some(ready), JSON.stringify(now.map((pod) => pod.status)));
    },
    180_000,
  );
});

// ADM-255: ArtifactFS's fsmonitor hook answers for the main checkout only, and
// git believed it in linked worktrees too, so commits left edits out. Here the
// sidecar's real hook runs the agent image's artifact-fs.
test("git sees every edit in a linked worktree of a /repos repository, and the main checkout keeps its hook", async () => {
  const repository = "NWylynko/agentic-dev-machines";
  await adm("repos", "clone", repository);
  await adm("create", "ci-worktree", "--harness", "none", ...small.filter((arg) => arg !== "--no-repositories"));
  const checkout = `/repos/${repository}`;
  const inWorktree = (script) => inWorkspace("ci-worktree", `cd ~/wt/linked && ${script}`);
  await inWorkspace("ci-worktree", `git -C ${checkout} worktree add -b linked ~/wt/linked && git -C ~/wt/linked status`);
  await inWorktree("echo edited >> README.md && echo new > new.txt && rm install.sh");
  assert.equal(await inWorktree("git status --short"), " M README.md\n D install.sh\n?? new.txt\n");
  await inWorktree("git -c user.name=ci -c user.email=ci@adm.invalid commit -qam linked");
  assert.equal(await inWorktree("git show --format= --name-status HEAD"), "M\tREADME.md\nD\tinstall.sh\n");

  // Git's own trace says that it used the hook, and that ArtifactFS named the file.
  const main = await inWorkspace(
    "ci-worktree",
    `cd ${checkout} && echo edited >> README.md && git status --short && GIT_TRACE_FSMONITOR=1 git status 2>&1 >/dev/null`,
  );
  assert.match(main, /^ M README\.md\n/);
  assert.match(main, /fsmonitor process '.*artifact-fs-fsmonitor' returned success/);
  assert.match(main, /fsmonitor_refresh_callback 'README\.md'/);
  await destroyPassed("ci-worktree");
  await adm("repos", "remove", repository);
});

// ADM-196: every PV of the shared repository bases has the same volume handle,
// so a node has one VolumeAttachment for all of them, naming whichever PV
// attached first, and Longhorn's attacher keeps a finalizer on that PV while
// the attachment exists. Destroying that workspace must not wait for the
// others on the node to stop. The lifecycle Pod mounts the bases too and this
// cluster has one node, so it is stopped while the first workspace attaches.
test("adm destroy finishes while other workspaces on the node keep its repository bases attached", async () => {
  const withRepositories = [...small.filter((option) => option !== "--no-repositories"), "--harness", "none"];
  const lifecycle = ["-n", "adm-system", "deployment/adm-lifecycle"];
  const startLifecycle = async () => {
    await kubectl("scale", ...lifecycle, "--replicas=1");
    await kubectl("rollout", "status", ...lifecycle, "--timeout=300s");
    // The Pod is ready without its provider auth (TASK-94), which answers a
    // little later; the next test's Claude create needs it.
    await eventually("provider auth answers", () => adm("mcp", "list"));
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
  for (const name of ["ci-bases-b", "ci-bases-c"]) await adm("destroy", name, "--wait");
  try {
    await kubectl("scale", ...lifecycle, "--replicas=0");
    await eventually("the destroyed workspace's PV gone", async () =>
      assert.ok(!(await volumes()).some((pv) => pv.metadata.name === volume)), 300_000);
  } finally {
    await startLifecycle();
  }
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
  await kubectl("-n", "adm-system", "rollout", "status", "deploy/adm-lifecycle", "--timeout=300s");
  // Its Pod is ready before its provider auth answers (TASK-94).
  await eventually("provider auth answers", () => adm("mcp", "list"));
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
