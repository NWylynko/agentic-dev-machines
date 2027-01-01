// tests/support/lease_stub.rs and kubectl_api.rs for the Node tests: the
// Kubernetes API where the cluster is a fake kubectl (ADM-168). It knows the
// lifecycle's Lease and the cluster's own addresses, which never change here,
// and asks that kubectl for Pods, their metrics and tokens.
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";

const addresses = JSON.parse(
  await readFile(new URL("cluster-addresses.json", import.meta.url), "utf8"),
).items;
const addressKinds = {
  "/api/v1/nodes": "Node",
  "/apis/networking.k8s.io/v1/servicecidrs": "ServiceCIDR",
  "/apis/discovery.k8s.io/v1/namespaces/default/endpointslices":
    "EndpointSlice",
  "/api/v1/namespaces/default/services": "Service",
};

function command(request) {
  const [path, query] = request.url.split("?");
  if (path.endsWith("/tokenreviews")) return ["create", "--raw", path, "-f", "-"];
  if (path.startsWith("/apis/metrics.k8s.io/")) return ["get", "--raw", request.url];
  const longhorn =
    /^\/apis\/longhorn.io\/v1beta2\/namespaces\/([^/]+)\/(\w+)$/.exec(path);
  if (longhorn)
    return `get ${longhorn[2]}.longhorn.io -n ${longhorn[1]} -o json`.split(
      " ",
    );
  const storageClass = /^\/apis\/storage.k8s.io\/v1\/storageclasses\/(.+)$/.exec(
    path,
  );
  if (storageClass)
    return ["get", "storageclass", storageClass[1], "-o", "json"];
  const pods = /^\/api\/v1\/(?:namespaces\/([^/]+)\/)?pods$/.exec(path);
  if (request.method !== "GET" || !pods)
    throw new Error(`no kubectl command for ${request.method} ${request.url}`);
  const labels = new URLSearchParams(query).get("labelSelector");
  return [
    ...["get", "pods"],
    ...(pods[1] ? ["-n", pods[1]] : ["--all-namespaces"]),
    ...(labels ? ["-l", labels] : []),
    ...["-o", "json"],
  ];
}

/** What `kubectl` prints for this request; undefined when it fails. */
async function printed(kubectl, kubeconfig, request, body) {
  const child = spawn(kubectl, command(request), {
    env: { ...process.env, KUBECONFIG: kubeconfig },
    stdio: ["pipe", "pipe", "inherit"],
  });
  // Most commands read none of it, and may be gone already.
  child.stdin.on("error", () => {});
  child.stdin.end(body);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  if (code !== 0) return undefined;
  const document = JSON.parse(output);
  return document.items ? { ...document, metadata: {} } : document;
}

/** Writes the kubeconfig that leads to it, and returns what stops it. */
export async function serveLease(kubeconfig, kubectl) {
  let lease;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = (code, document) => {
      response.writeHead(code, { "content-type": "application/json" });
      response.end(JSON.stringify(document));
    };
    const fail = (code, reason) =>
      answer(code, {
        kind: "Status",
        apiVersion: "v1",
        status: "Failure",
        message: reason,
        reason,
        code,
      });
    const [path, query] = request.url.split("?");
    const list = (items) =>
      answer(200, { metadata: { resourceVersion: "1" }, items });
    if (path in addressKinds) {
      if (!new URLSearchParams(query).has("watch"))
        return list(addresses.filter(({ kind }) => kind === addressKinds[path]));
      response.writeHead(200, { "content-type": "application/json" });
      return response.flushHeaders();
    }
    if (path === "/apis/networking.k8s.io/v1/networkpolicies") return list([]);
    if (!request.url.includes("/leases")) {
      const document = await printed(kubectl, kubeconfig, request, body);
      return document ? answer(200, document) : fail(500, "InternalError");
    }
    const save = (version) => {
      lease = JSON.parse(body);
      lease.metadata.resourceVersion = String(version);
    };
    if (request.method === "POST" && !lease) {
      save(1);
      answer(201, lease);
    } else if (!lease) fail(404, "NotFound");
    else if (request.method === "GET") answer(200, lease);
    else {
      const version = lease.metadata.resourceVersion;
      if (
        request.method !== "PUT" ||
        JSON.parse(body).metadata.resourceVersion !== version
      )
        return fail(409, "Conflict");
      save(Number(version) + 1);
      answer(200, lease);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(
    kubeconfig,
    JSON.stringify({
      apiVersion: "v1",
      kind: "Config",
      "current-context": "test",
      clusters: [
        {
          name: "test",
          cluster: { server: `http://127.0.0.1:${server.address().port}` },
        },
      ],
      users: [{ name: "test", user: {} }],
      contexts: [{ name: "test", context: { cluster: "test", user: "test" } }],
    }),
  );
  return () => {
    server.closeAllConnections();
    server.close();
  };
}
