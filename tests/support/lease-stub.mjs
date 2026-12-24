// tests/support/lease_stub.rs for the Node tests: a Kubernetes API that knows
// only the lifecycle's Lease, for a test that isn't about it (ADM-168).
import { writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";

/** Writes the kubeconfig that leads to it, and returns what stops it. */
export async function serveLease(kubeconfig) {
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
