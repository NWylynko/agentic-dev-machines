// End-to-end tests on the light throwaway cluster brought up by
// tests/cluster/up.sh (CLUSTER_STORAGE=light): real Kubernetes, lifecycle,
// images and Pods, driven only through `adm` and kubectl the way a person
// would. GitHub and Anthropic are the fakes in outside-services.mjs. There is no
// Longhorn, only k3s's local-path (ADM-295); what depends on Longhorn is in
// storage.test.mjs. Run: node --test tests/cluster/cluster.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { adm, admBin, destroyPassed, eventually, inWorkspace, kubectl, lifecycleBack, makeStale, namespaceOf, restartPod, run, small } from "./helpers.mjs";
import { statusRow } from "./status-row.mjs";

const author = (name) =>
  inWorkspace(name, "printf '%s <%s>' \"$(git config --get user.name)\" \"$(git config --get user.email)\"");
const CI_AUTHOR = "ADM CI <424242+adm-ci@users.noreply.github.com>";

test("without Longhorn doctor says what is left out, and adm storage names what it needs", async () => {
  const doctor = await adm("doctor");
  for (const line of [
    "left out: Longhorn: ADM runs without it",
    "left out: Storage that isn't tied to one node: adm-replicated is a copy of local-path",
    "left out: A volume that several nodes can mount",
    "not available: disk reports need Longhorn",
  ])
    assert.ok(doctor.includes(line), `${line} in:\n${doctor}`);
  assert.doesNotMatch(doctor, /Missing|--allow-node-local-storage/);
  await assert.rejects(adm("storage"), /adm storage needs Longhorn/);
  const claim = JSON.parse(await kubectl("-n", "adm-system", "get", "pvc", "adm-repository-bases", "-o", "json"));
  assert.deepEqual(claim.spec.accessModes, ["ReadWriteOnce"]);
});

test("without Longhorn a workspace's work survives a stop and start and a second adm setup, and its scratch disk doesn't", async () => {
  const name = "ci-local-path";
  await adm("create", name, ...small);
  await inWorkspace(name, "echo kept > ~/proof && echo gone > /var/lib/adm-scratch/proof");
  assert.match(await adm("status", name), /not available without Longhorn/);
  await adm("stop", name);
  await adm("start", name);
  const files = "cat ~/proof; cat /var/lib/adm-scratch/proof 2>/dev/null || echo new disk";
  assert.equal(await inWorkspace(name, files), "kept\nnew disk\n");
  await eventually("Docker answering after the start", async () =>
    assert.match(await inWorkspace(name, "docker run --rm busybox:1.37 echo from-docker"), /from-docker/),
  );
  // Again without options: the storage chosen first stays.
  const setup = run(admBin, ["setup"], { maxBuffer: 16 << 20, timeout: 600_000 });
  setup.child.stdin.end("\n\n\n\n\n");
  assert.match((await setup).stderr, /adm-replicated is a copy of local-path/);
  await lifecycleBack();
  assert.equal(await inWorkspace(name, files), "kept\nnew disk\n");
  await destroyPassed(name);
});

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
  // ADM-265: and adm list shows what the workspace itself uses.
  await eventually("adm list shows the workspace's CPU and RAM", async () => {
    const { runtime_status: status } = JSON.parse(await adm("list", "--json")).find((w) => w.name === "ci-git-author");
    assert.equal(status.usageError, undefined, JSON.stringify(status));
    assert.ok(status.cpuCores >= 0 && status.memoryBytes > 0, JSON.stringify(status));
    assert.match(await adm("list"), /^ci-git-author .* \d+\.\dGi /m);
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
// ADM-161. The fakes answer on two private addresses of the runner host;
// up.sh opened only the first, with egress-allowed-cidrs.
test("a workspace reaches the internet and what the owner opened, but no node, no other private address, and the Kubernetes API only when named", async () => {
  await adm("create", "ci-egress", "--harness", "none", ...small);
  await adm("create", "ci-egress-api", "--harness", "none", ...small);
  const nodeIp = (await kubectl("get", "nodes", "-o", 'jsonpath={.items[0].status.addresses[?(@.type=="InternalIP")].address}')).trim();
  const pods = async () =>
    (await kubectl("get", "pods", "-A", "-l", "app.kubernetes.io/managed-by=adm", "-o", "jsonpath={range .items[*]}{.metadata.uid}{'\\n'}{end}")).split("\n").sort();
  // Any HTTP answer is a connection; curl says 000 when there was none.
  const answers = async (name, url) =>
    (await inWorkspace(name, `curl -sk -o /dev/null -m 8 -w '%{http_code}' '${url}' || true`)).trim() !== "000";
  const reaches = (name, url) => eventually(`${name} reaches ${url}`, async () => assert.ok(await answers(name, url)), 60_000);
  const isKeptFrom = (name, url) => eventually(`${name} is kept from ${url}`, async () => assert.ok(!(await answers(name, url))), 60_000);
  const api = "https://kubernetes.default.svc/version";
  // The runner host reaches all of them, so a workspace that doesn't is kept out.
  for (const url of [`https://${nodeIp}:6443/version`, `https://${nodeIp}:10250/`, "http://10.99.0.2:8080/requests"])
    await run("curl", ["-sk", "-o", "/dev/null", "-m", "8", url]);

  for (const name of ["ci-egress", "ci-egress-api"]) {
    await reaches(name, "https://github.com/");
    await reaches(name, "http://10.99.0.1:8080/requests");
    await reaches(name, "http://adm-lifecycle.adm-system.svc.cluster.local:7433/health");
    for (const url of [api, `https://${nodeIp}:6443/version`, `https://${nodeIp}:10250/`, "http://10.99.0.2:8080/requests"])
      await isKeptFrom(name, url);
  }

  const before = await pods();
  await adm("settings", "set", "kubernetes-api-workspaces", "ci-egress-api");
  await reaches("ci-egress-api", api);
  await isKeptFrom("ci-egress-api", `https://${nodeIp}:10250/`);
  await isKeptFrom("ci-egress", api);
  await adm("settings", "unset", "kubernetes-api-workspaces");
  await isKeptFrom("ci-egress-api", api);
  assert.deepEqual(await pods(), before, "no Pod was replaced");
  await destroyPassed("ci-egress", "ci-egress-api");
});

// ADM-404: a bot with --browser gets its own isolated browser Pod that opens
// public pages for the bot over http://browser:8931/mcp, while being kept from
// ADM's lifecycle, the Kubernetes API, the bot's own runner, node addresses,
// egress-allowed-cidrs and any public name leading to a private address.
// Another bot's Pod cannot connect to it.
test("a bot with --browser opens a public page in its own isolated browser Pod, which is kept from internal and private addresses and other bots", async () => {
  const botArgs = ["--role", "bot", "--no-attach", "--storage-size", "2Gi", "--cpu", "500m", "--memory", "1Gi"];
  await adm("create", "ci-browser-bot", "--browser", ...botArgs);
  await adm("create", "ci-other-bot", ...botArgs);
  assert.match(await adm("inspect", "ci-browser-bot"), /^ {2}Browser: yes$/m);
  assert.match(await adm("inspect", "ci-other-bot"), /^ {2}Browser: none$/m);

  const namespace = await namespaceOf("ci-browser-bot");
  await kubectl("-n", namespace, "rollout", "status", "deploy/browser", "--timeout=300s");

  // From the bot's Pod, a public page opens in the browser through the bridge.
  const bridgeCall = `
    const { spawn } = require("node:child_process");
    const { createInterface } = require("node:readline");
    const child = spawn("node", ["/opt/adm/browser-bridge.mjs"], { stdio: ["pipe", "pipe", "inherit"] });
    const lines = createInterface({ input: child.stdout });
    lines.once("line", (line) => {
      process.stdout.write(line + "\\n", () => {
        child.kill();
        process.exit(0);
      });
    });
    child.on("exit", (code) => { if (code) process.exit(code); });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "browser_navigate", arguments: { url: "https://example.com/" } },
    }) + "\\n");
  `;
  await eventually("the bot opens a public page through its browser Pod", async () => {
    const output = await adm("exec", "ci-browser-bot", "--", "node", "-e", bridgeCall);
    const reply = JSON.parse(output.trim().split("\n").at(-1));
    assert.equal(reply.result?.isError ?? false, false, output);
    const text = (reply.result?.content ?? []).map((part) => part.text ?? "").join("\n");
    assert.match(text, /Example Domain/, output);
  }, 180_000);

  // Collect addresses the browser Pod must never reach.
  const nodeIp = (await kubectl("get", "nodes", "-o", 'jsonpath={.items[0].status.addresses[?(@.type=="InternalIP")].address}')).trim();
  const apiIp = (await kubectl("get", "service", "kubernetes", "-n", "default", "-o", "jsonpath={.spec.clusterIP}")).trim();
  const pods = JSON.parse(await kubectl("-n", namespace, "get", "pods", "-o", "json")).items
    .filter((pod) => pod.status.phase === "Running" && !pod.metadata.deletionTimestamp);
  const botPodIp = pods.find((pod) => pod.metadata.labels?.["adm.dev/workspace-id"])?.status?.podIP;
  const browserPodIp = pods.find((pod) => pod.metadata.labels?.["adm.dev/browser-of"])?.status?.podIP;
  assert.ok(botPodIp && browserPodIp, JSON.stringify(pods.map((p) => [p.metadata.name, p.status.podIP])));

  const inBrowser = (script) => kubectl("-n", namespace, "exec", "deploy/browser", "-c", "browser", "--", "sh", "-c", script);
  const browserAnswers = async (url, options = "") =>
    (await inBrowser(`curl -sk -o /dev/null -m 8 -w '%{http_code}' ${options} '${url}' || true`)).trim() !== "000";
  const keptFromBrowser = (url, options) =>
    eventually(`browser Pod is kept from ${url} ${options ?? ""}`, async () => assert.ok(!(await browserAnswers(url, options))), 60_000);

  // Sanity: the browser Pod still reaches public HTTPS, while the bot Pod
  // reaches the lifecycle and egress-allowed-cidrs (10.99.0.1).
  await eventually("browser Pod reaches public HTTPS", async () => assert.ok(await browserAnswers("https://example.com/")), 60_000);
  await eventually("bot Pod reaches the lifecycle", async () =>
    assert.ok((await inWorkspace("ci-browser-bot", "curl -sk -o /dev/null -m 8 -w '%{http_code}' 'http://adm-lifecycle.adm-system.svc.cluster.local:7433/health' || true")).trim() !== "000"),
    60_000,
  );
  await eventually("bot Pod reaches egress-allowed-cidrs (10.99.0.1)", async () =>
    assert.ok((await inWorkspace("ci-browser-bot", "curl -sk -o /dev/null -m 8 -w '%{http_code}' 'http://10.99.0.1:8080/requests' || true")).trim() !== "000"),
    60_000,
  );

  // Refused from the browser Pod: lifecycle (7433), Kubernetes API, bot's
  // port 7432, node addresses, and egress-allowed-cidrs (10.99.0.1).
  for (const url of [
    "http://adm-lifecycle.adm-system.svc.cluster.local:7433/health",
    "https://kubernetes.default.svc/version",
    `http://${botPodIp}:7432/health`,
    "http://workspace:7432/health",
    `https://${nodeIp}:6443/version`,
    `https://${nodeIp}:10250/`,
    "http://10.99.0.1:8080/requests",
  ]) {
    await keptFromBrowser(url);
  }

  // A public name that leads to a private address, on port 443, which is
  // allowed for public ones. --resolve needs no outside service.
  await keptFromBrowser("https://example.com/version", `--resolve example.com:443:${apiIp}`);

  // Another bot's Pod cannot connect to this bot's browser Service or Pod.
  for (const url of [
    `http://browser.${namespace}.svc.cluster.local:8931/mcp`,
    `http://${browserPodIp}:8931/mcp`,
  ]) {
    await eventually(`ci-other-bot is kept from ${url}`, async () => {
      const code = (await inWorkspace("ci-other-bot", `curl -sk -o /dev/null -m 8 -w '%{http_code}' '${url}' || true`)).trim();
      assert.equal(code, "000", `expected ci-other-bot to be refused ${url}, got HTTP ${code}`);
    }, 60_000);
  }

  // Stopping the bot removes its browser Pod.
  await adm("stop", "ci-browser-bot");
  const stoppedPods = JSON.parse(await kubectl("-n", namespace, "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "json")).items;
  assert.deepEqual(stoppedPods, [], "a stopped bot leaves no browser Pod running");

  await destroyPassed("ci-browser-bot", "ci-other-bot");
});

// ADM-393 (piece 5e): an agy coding workspace reaches adm-agy-gateway's main
// port (7436), a Pi workspace does not, and neither can reach the gateway's
// control port (7438) or probe port (7437). Tests the real NetworkPolicies and
// gateway listener without calling Google (no upstream-override flag exists on
// the gateway).
test("an agy workspace reaches adm-agy-gateway on its main port, a Pi workspace does not, and neither reaches its control port", async () => {
  await kubectl("-n", "adm-system", "rollout", "status", "deploy/adm-agy-gateway", "--timeout=180s");
  const gatewayPods = JSON.parse(
    await kubectl("-n", "adm-system", "get", "pods", "-l", "app.kubernetes.io/name=adm-agy-gateway", "-o", "json"),
  ).items.filter((pod) => pod.status.phase === "Running" && !pod.metadata.deletionTimestamp);
  assert.equal(gatewayPods.length, 2, JSON.stringify(gatewayPods.map((p) => [p.metadata.name, p.status.phase])));
  const gatewayPodIp = gatewayPods[0].status.podIP;
  assert.ok(gatewayPodIp, "gateway Pod has an IP");

  // Seed a synthetic agy login in provider-auth (just as up.sh seeds claude)
  // so `adm create --harness agy` passes login admission, and clean up via
  // `adm logout agy` in finally.
  await kubectl(
    "-n", "adm-system", "exec", "deploy/adm-lifecycle", "-c", "provider-auth", "--",
    "node", "--input-type=module", "-e",
    `import { readFileSync, writeFileSync } from "node:fs";
     const path = "/var/lib/adm/provider-auth/auth.json";
     const auth = JSON.parse(readFileSync(path, "utf8"));
     auth.agy = { type: "oauth", access: "adm-ci-agy-access", refresh: "adm-ci-agy-refresh", expires: Date.now() + 30 * 86400000 };
     writeFileSync(path, JSON.stringify(auth), { mode: 0o600 });`,
  );
  await kubectl("-n", "adm-system", "exec", "deploy/adm-lifecycle", "-c", "provider-auth", "--", "node", "-e", 'process.kill(1, "SIGTERM")');

  try {
    await eventually("provider-auth reports agy authenticated and doctor sees ready gateway replicas", async () => {
      const doctor = await adm("doctor");
      assert.match(doctor, /agy: authenticated/, doctor);
      assert.match(doctor, /Agy gateway:\n {2}2 of 2 replicas ready/, doctor);
    }, 120_000);

    await adm("create", "ci-agy", "--harness", "agy", ...small);
    await adm("create", "ci-pi", "--harness", "pi", ...small);

    // Only the agy workspace gets the gateway env vars and projected token.
    const agyEnv = (await inWorkspace("ci-agy", 'printf "%s\\n%s\\n" "$ADM_AGY_GATEWAY_URL" "$ADM_AGY_GATEWAY_TOKEN_FILE" && test -s "$ADM_AGY_GATEWAY_TOKEN_FILE" && echo token-ok')).trim();
    assert.equal(
      agyEnv,
      "http://adm-agy-gateway.adm-system.svc.cluster.local:7436\n/var/run/adm-agy-gateway/token\ntoken-ok",
    );
    const piEnv = (await inWorkspace("ci-pi", 'printf "%s|%s" "${ADM_AGY_GATEWAY_URL:-}" "${ADM_AGY_GATEWAY_TOKEN_FILE:-}"')).trim();
    assert.equal(piEnv, "|");

    const httpCode = async (name, url, method = "GET") =>
      (await inWorkspace(name, `curl -s -X ${method} -o /dev/null -m 8 -w '%{http_code}' '${url}' || true`)).trim();

    // Non-allowlisted path returns 403 AGY_CALL_REFUSED from the gateway itself
    // without making any call to Google.
    const serviceUrl = "http://adm-agy-gateway.adm-system.svc.cluster.local:7436/google/www.googleapis.com/not-allowed";
    const podMainUrl = `http://${gatewayPodIp}:7436/google/www.googleapis.com/not-allowed`;
    const controlUrl = `http://${gatewayPodIp}:7438/v1/recheck`;
    const probeUrl = `http://${gatewayPodIp}:7437/ready`;

    await eventually("ci-agy reaches gateway Service on port 7436", async () =>
      assert.equal(await httpCode("ci-agy", serviceUrl), "403"), 60_000);
    await eventually("ci-agy reaches gateway Pod on port 7436", async () =>
      assert.equal(await httpCode("ci-agy", podMainUrl), "403"), 60_000);

    // Pi workspace cannot reach the gateway's main port (Service or Pod IP).
    for (const url of [serviceUrl, podMainUrl]) {
      await eventually(`ci-pi is kept from ${url}`, async () =>
        assert.equal(await httpCode("ci-pi", url), "000"), 60_000);
    }

    // Neither agy nor Pi can reach the gateway's control port (7438) or probe port (7437).
    for (const name of ["ci-agy", "ci-pi"]) {
      for (const [url, method] of [[controlUrl, "POST"], [probeUrl, "GET"]]) {
        await eventually(`${name} is kept from ${url}`, async () =>
          assert.equal(await httpCode(name, url, method), "000"), 60_000);
      }
    }

    // The lifecycle Pod can reach the gateway's control port (7438).
    const recheck = await kubectl(
      "-n", "adm-system", "exec", "deploy/adm-lifecycle", "-c", "provider-auth", "--",
      "node", "-e",
      `fetch(${JSON.stringify(controlUrl)}, { method: "POST" }).then((r) => console.log(r.status))`,
    );
    assert.equal(recheck.trim(), "200", recheck);

    await destroyPassed("ci-agy", "ci-pi");
  } finally {
    await adm("logout", "agy").catch(() => {});
  }
});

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
  // A create waits for the agent's Pod only; Docker's can be a moment later.
  await kubectl("-n", namespace, "rollout", "status", "deploy/docker", "--timeout=180s");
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

test("a coding workspace runs Docker containers through its own rootless Docker", async () => {
  await adm("create", "ci-docker", ...small);
  await eventually("Docker answering in the workspace", async () =>
    assert.match(await inWorkspace("ci-docker", "docker info --format '{{.ServerVersion}}'"), /^\d+\.\d+/),
  );
  assert.equal((await inWorkspace("ci-docker", "docker run --rm busybox:1.37 echo from-a-container")).trim(), "from-a-container");
  await destroyPassed("ci-docker");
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
  // A bot gets no folder of the node, so not the coding workspaces' cache either
  // (the manifest: tests/cli.rs coding_workspaces_share_the_node_cache_folder…).
  const botPods = JSON.parse(await kubectl("-n", await namespaceOf("ci-question-bot"), "get", "pods", "-o", "json")).items;
  assert.ok(botPods.length > 0 && !JSON.stringify(botPods.map((pod) => pod.spec.volumes)).includes("hostPath"), JSON.stringify(botPods));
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
// build and module caches, Cargo's registry and git checkouts, npm's cache
// and pnpm's store. adm-dev has Go and Rust; the CI cluster has one node, so both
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

test("a second coding workspace on the node builds Go, fetches crates and installs npm and pnpm packages from the shared cache", async () => {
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

  // pnpm (ADM-106): the second workspace copies the packages out of the store the first one filled,
  // and that counts as use for the cleanup, on the disks a real workspace has.
  const pnpm = "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@12.30.1 --reporter=append-only";
  const packages = "/var/lib/adm-node-cache/pnpm/v11/files";
  for (const name of ["ci-node-cache-a", "ci-node-cache-b"]) {
    await writeInWorkspace(name, "~/probe/pnpm/package.json", '{"name":"probe","version":"1.0.0","dependencies":{"is-number":"7.0.0"}}');
    const output = await inWorkspace(name, `cd ~/probe/pnpm && ${pnpm} install 2>&1`);
    if (name === "ci-node-cache-b") assert.match(output, /reused 1, downloaded 0/, output);
    assert.equal((await inWorkspace(name, "stat -c %h ~/probe/pnpm/node_modules/is-number/index.js")).trim(), "1");
    if (name === "ci-node-cache-a") await inWorkspace(name, `find ${packages} -type f -exec touch -d '3 days ago' {} +`);
  }
  assert.equal((await inWorkspace("ci-node-cache-b", `find ${packages} -type f -atime +1 | wc -l`)).trim(), "0");
  await inWorkspace("ci-node-cache-a", "echo '// edited' >> ~/probe/pnpm/node_modules/is-number/index.js");
  assert.doesNotMatch(await inWorkspace("ci-node-cache-b", `cat ~/probe/pnpm/node_modules/is-number/index.js && find ${packages} -type f -exec cat {} +`), /\/\/ edited/);

  // Nothing above landed on the replicated work volume, so adm status warns about nothing.
  assert.doesNotMatch(await adm("status", "ci-node-cache-b"), /Warning: .* replicated work volume/);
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
    await kubectl("-n", "adm-system", "set", "env", "daemonset/adm-node-cache", "ADM_NODE_CACHE_CAP=20Gi", "ADM_NODE_CACHE_INTERVAL_SECONDS-");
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

// ADM-168: the lifecycle dies without a word in the middle of a create, so its
// Lease stays held, and its Pod is deleted at once, so a new one starts beside
// what is left of the old. Every write of the Lease is watched meanwhile.
test("when the lifecycle is killed during a create, its replacement takes over within the Lease time and finishes that create once", async (t) => {
  const lease = ["-n", "adm-system", "get", "lease", "adm-lifecycle-owner"];
  const fields = '{.metadata.annotations.adm\\.dev/fencing-token} {.spec.renewTime} {.spec.holderIdentity}{"\\n"}';
  const watch = spawn("kubectl", [...lease, "--watch", "-o", `jsonpath=${fields}`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => watch.kill());
  let output = "";
  watch.stdout.on("data", (chunk) => (output += chunk));
  const writes = () =>
    output.split("\n").slice(0, -1).map((line) => {
      const [token, renewed, holder = ""] = line.split(" ");
      return { token: Number(token), renewed: Date.parse(renewed), holder };
    });
  const [first] = await eventually("the Lease's owner", async () => {
    assert.ok(writes().length > 0);
    return writes();
  });

  // Its command may fail with the lifecycle: the operation is stored.
  const create = adm("create", "ci-crash", "--harness", "none", ...small).catch(() => {});
  const namespaces = async () =>
    JSON.parse(await kubectl("get", "namespaces", "-l", "adm.dev/workspace-id", "-o", "json")).items.map(({ metadata }) => metadata);
  const record = async () => JSON.parse(await adm("list", "--json")).filter((w) => w.name === "ci-crash");
  const [{ id }] = await eventually("the create admitted", async () => {
    const found = await record();
    assert.equal(found.length, 1);
    return found;
  });
  const ours = async () => (await namespaces()).filter(({ labels }) => labels["adm.dev/workspace-id"] === id);
  const [namespace] = await eventually("its namespace", async () => {
    assert.equal((await ours()).length, 1);
    return ours();
  });

  const pod = (await kubectl("-n", "adm-system", "get", "pods", "-l", "app.kubernetes.io/name=adm-lifecycle", "-o", "name")).trim();
  await run("sudo", ["pkill", "-KILL", "-f", "^adm .*lifecycle-serve"]);
  const killed = Date.now();
  await kubectl("-n", "adm-system", "delete", pod, "--force", "--grace-period=0");
  await eventually("a new owner", async () => assert.ok(writes().at(-1).token > first.token));
  await create;
  await eventually("the create finished", async () => {
    const found = await record();
    assert.deepEqual(found.map((w) => [w.id, w.phase]), [[id, "ready"]]);
  }, 300_000);

  // One owner at a time: a token has one holder, and never comes back after a
  // higher one. The next owner waited until the dead one's Lease had run out.
  const seen = writes();
  const history = JSON.stringify(seen);
  const holders = new Map();
  for (const [index, { token, holder }] of seen.entries()) {
    assert.ok(index === 0 || token >= seen[index - 1].token, history);
    if (!holder) continue;
    assert.equal(holders.get(token) ?? holder, holder, history);
    holders.set(token, holder);
  }
  const next = seen.findIndex(({ token }) => token > first.token);
  assert.ok(seen[next].renewed - seen[next - 1].renewed >= 14_000, history);
  // The Lease's 15 s, and a few for a slow runner. Waiting for the kubelet to
  // start an exited container again would take longer.
  assert.ok(seen[next].renewed - killed < 25_000, history);
  t.diagnostic(`the next owner took the Lease ${seen[next].renewed - killed} ms after the kill`);
  // What the first owner made is what the second one finished.
  assert.deepEqual((await ours()).map(({ uid }) => uid), [namespace.uid]);
  await destroyPassed("ci-crash");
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

// ADM-308. `adm update` to a release whose controller runs `image`; its stderr.
const updateTo = async (image) => {
  const installed = dirname(dirname(realpathSync(admBin)));
  const release = mkdtempSync(join(tmpdir(), "adm-308-"));
  for (const file of readdirSync(installed)) if (file !== "CONTROL_IMAGE") symlinkSync(join(installed, file), join(release, file));
  writeFileSync(join(release, "CONTROL_IMAGE"), image);
  return (await run(admBin, ["--project-dir", release, "__update-services"], { maxBuffer: 16 << 20, timeout: 900_000 })).stderr;
};
const lifecyclePods = async () =>
  JSON.parse(await kubectl("-n", "adm-system", "get", "pods", "-l", "app.kubernetes.io/name=adm-lifecycle", "-o", "json")).items;
const noPullersLeft = async () => {
  assert.doesNotMatch(await kubectl("-n", "adm-system", "get", "daemonset", "-o", "name"), /adm-control-image/);
  await eventually("the Pods that pulled are gone", async () =>
    assert.doesNotMatch(await kubectl("-n", "adm-system", "get", "pods", "-o", "name"), /adm-control-image/));
};

// ADM-308: what tests/controller_rollout.rs can't show: a real DaemonSet, the
// kubelet's own reason, and an image named by digest that then rolls out.
test("adm update has the node pull the new controller image before it stops the running one", async () => {
  const [before] = await lifecyclePods();
  const { image, imageID } = before.status.containerStatuses.find((container) => container.name === "lifecycle");
  const repository = image.replace(/:[^/:]*$/, "");

  await assert.rejects(updateTo(`${repository}:adm-308-no-such-build`), ({ stderr }) => {
    assert.match(stderr, new RegExp(`node ${before.spec.nodeName}: image .*adm-308-no-such-build can't be pulled \\(3 attempts\\): .*not found`), stderr);
    assert.match(stderr, /Nothing was stopped or changed/);
    assert.doesNotMatch(stderr, /active workspace leases/);
    return true;
  });
  await noPullersLeft();
  assert.deepEqual((await lifecyclePods()).map((pod) => pod.metadata.uid), [before.metadata.uid]);

  // The same build under its digest is another image to ADM.
  const told = await updateTo(`${repository}@${imageID.slice(imageID.indexOf("sha256:"))}`);
  assert.ok(told.includes(`has the new controller image: ${before.spec.nodeName}`), told);
  await noPullersLeft();
  await adm("__update-services");
  await lifecycleBack();
});

// ADM-308: an image that every node can pull and that has no `adm` in it, so
// its container never starts. The times are for real here: the agents' leases
// last 300 s, and the previous controller has 60 s of that for its own start.
test("adm update puts the previous controller back when the new one doesn't start, and an agent keeps running", async () => {
  const name = "ci-put-back";
  await adm("create", name, ...small);
  const agent = async () => {
    const pods = JSON.parse(await kubectl("-n", await namespaceOf(name), "get", "pods", "-l", "app.kubernetes.io/managed-by=adm", "-o", "json")).items;
    const pod = pods.find((found) => found.metadata.name.startsWith("workspace-"));
    return [pod.metadata.uid, pod.status.containerStatuses.map((container) => [container.name, container.restartCount])];
  };
  const running = await agent();
  const controller = async () => JSON.parse(await kubectl("-n", "adm-system", "get", "deploy", "adm-lifecycle", "-o", "json")).spec;
  const before = await controller();
  const withoutAdm = readFileSync(join(dirname(dirname(realpathSync(admBin))), "WORKSPACE_IMAGE"), "utf8").trim();

  const told = await updateTo(withoutAdm).then(
    (stderr) => assert.fail(`the update passed:\n${stderr}`),
    ({ stderr }) => stderr,
  );
  assert.match(told, /container lifecycle keeps crashing|not ready after/, told);
  assert.match(told, /The previous release was put back, and its controller \(.*\) is ready/, told);
  assert.match(told, /released controller maintenance window/, told);
  const [, away, start] = told.match(/the previous controller is ready, (\d+) s after it was stopped; its own start took (\d+) s/).map(Number);
  console.log(`ADM-308: ${away} s without a ready controller, of which the previous one's own start took ${start} s`);
  assert.ok(start <= 60, `its own start took ${start} s`);
  assert.ok(away <= 215, `${away} s without a controller`);

  assert.deepEqual(await controller(), before);
  await noPullersLeft();
  await lifecycleBack();
  assert.equal(await inWorkspace(name, "echo still here"), "still here\n");
  assert.deepEqual(await agent(), running);
  await destroyPassed(name);
});
