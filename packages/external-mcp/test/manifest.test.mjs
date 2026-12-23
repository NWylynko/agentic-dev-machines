// The external MCP's Kubernetes resources (TASK-238): it runs entirely in the
// cluster, on two nodes, and its adm never reads a client machine's state.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseAllDocuments } from "yaml";

const manifest = new URL(
  "../../../deploy/lifecycle/control-plane.yaml",
  import.meta.url,
);

test("the control plane manifest serves the external MCP from two replicas spread over nodes, as the operator's CLI", async () => {
  const resources = parseAllDocuments(await readFile(manifest, "utf8"))
    .map((document) => document.toJS())
    .filter((resource) => resource?.metadata?.name === "adm-external-mcp");
  const byKind = Object.fromEntries(
    resources.map((resource) => [resource.kind, resource]),
  );
  assert.deepEqual(Object.keys(byKind).sort(), [
    "ClusterRoleBinding",
    "Deployment",
    "Service",
    "ServiceAccount",
  ]);
  assert.deepEqual(byKind.ClusterRoleBinding.roleRef.name, "cluster-admin");
  assert.deepEqual(byKind.ClusterRoleBinding.subjects, [
    {
      kind: "ServiceAccount",
      name: "adm-external-mcp",
      namespace: "adm-system",
    },
  ]);
  assert.equal(byKind.Service.spec.type, "ClusterIP");
  assert.equal(byKind.Service.spec.ports[0].port, 8080);

  const deployment = byKind.Deployment;
  assert.equal(deployment.spec.replicas, 2);
  // One Pod per node, replaced in place: a rollout never needs a third node
  // (ADM-182).
  assert.deepEqual(deployment.spec.strategy, {
    type: "RollingUpdate",
    rollingUpdate: { maxSurge: 0, maxUnavailable: 1 },
  });
  const pod = deployment.spec.template.spec;
  assert.equal(pod.serviceAccountName, "adm-external-mcp");
  // Preferred, not required: a replica that cannot get its own node still
  // runs, so a rollout never stalls on a busy or single-node cluster.
  assert.equal(
    pod.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution,
    undefined,
  );
  assert.deepEqual(
    pod.affinity.podAntiAffinity
      .preferredDuringSchedulingIgnoredDuringExecution,
    [
      {
        weight: 100,
        podAffinityTerm: {
          topologyKey: "kubernetes.io/hostname",
          labelSelector: {
            matchLabels: { "app.kubernetes.io/name": "adm-external-mcp" },
          },
        },
      },
    ],
  );
  const [container] = pod.containers;
  // Not ready on another release than the lifecycle; alive regardless.
  assert.equal(container.readinessProbe.httpGet.path, "/ready");
  assert.equal(container.livenessProbe.httpGet.path, "/health");
  assert.deepEqual(container.command, ["node", "/opt/adm/external-mcp.mjs"]);
  const env = Object.fromEntries(
    container.env.map((variable) => [
      variable.name,
      variable.value ?? variable.valueFrom,
    ]),
  );
  // In-cluster kubectl as its own ServiceAccount, private state in its own
  // /tmp: an emptyDir would stop `kubectl drain` (ADM-126).
  assert.equal(env.KUBECONFIG, "/etc/adm/config");
  assert.deepEqual(env.ADM_EXTERNAL_MCP_URL, {
    configMapKeyRef: { name: "adm-external-mcp", key: "url", optional: true },
  });
  assert.equal(env.ADM_PROJECT_DIR, "/opt/adm/release");
  for (const name of [
    "HOME",
    "ADM_STATE_DIR",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
  ])
    assert.match(env[name], /^\/tmp\/adm-external-mcp\//, name);
  assert.equal(env.ADM_LIFECYCLE_URL, undefined);
  assert.equal(env.ADM_LIFECYCLE_TOKEN_FILE, undefined);
  const volumes = Object.fromEntries(
    pod.volumes.map((volume) => [volume.name, volume]),
  );
  assert.equal(volumes.state, undefined);
  assert.equal(volumes.kubeconfig.configMap.name, "adm-lifecycle-kubeconfig");
  assert.equal(volumes.release.configMap.name, "adm-external-mcp-release");
  assert.equal(volumes.token.secret.secretName, "adm-lifecycle-token");
  assert.ok(
    pod.volumes.every(
      (volume) => !volume.hostPath && !volume.persistentVolumeClaim,
    ),
  );
  assert.equal(pod.enableServiceLinks, false);
});
