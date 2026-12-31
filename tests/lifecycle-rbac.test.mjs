import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import YAML from "yaml";

test("lifecycle may request tokens only for workspace runtime service accounts", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const role = documents.find(
    (document) =>
      document.kind === "ClusterRole" &&
      document.metadata.name === "adm-lifecycle",
  );
  assert.ok(role);
  assert.ok(
    role.rules.some(
      (rule) =>
        rule.apiGroups.length === 1 &&
        rule.apiGroups[0] === "" &&
        rule.resources.length === 1 &&
        rule.resources[0] === "serviceaccounts/token" &&
        rule.resourceNames.length === 1 &&
        rule.resourceNames[0] === "adm-runtime" &&
        rule.verbs.length === 1 &&
        rule.verbs[0] === "create",
    ),
    "TokenRequest permission must be resource-name limited to adm-runtime",
  );
  const namespaceRule = role.rules.find((rule) =>
    rule.resources.includes("namespaces"),
  );
  assert.ok(
    namespaceRule.verbs.includes("patch") &&
      namespaceRule.verbs.includes("update"),
  );
  assert.ok(
    role.rules.some(
      (rule) =>
        rule.apiGroups.length === 1 &&
        rule.apiGroups[0] === "" &&
        rule.resources.length === 1 &&
        rule.resources[0] === "pods/exec" &&
        rule.verbs.includes("create") &&
        rule.verbs.includes("get"),
    ),
    "repository preparation needs only the Pod exec subresource",
  );
  const secretRules = role.rules.filter((rule) =>
    rule.resources.includes("secrets"),
  );
  assert.deepEqual(
    secretRules.map(({ resourceNames, verbs }) => ({ resourceNames, verbs })),
    [
      { resourceNames: ["adm-registry"], verbs: ["get", "patch", "delete"] },
      { resourceNames: undefined, verbs: ["create"] },
    ],
    "the lifecycle reads and changes only workspace image pull Secrets",
  );
  assert.ok(
    role.rules.every(
      (rule) =>
        !rule.resources.some((resource) =>
          ["roles", "rolebindings"].includes(resource),
        ),
    ),
    "the lifecycle controller must not mint additional RBAC grants",
  );
  assert.ok(
    role.rules.every(
      (rule) =>
        !(
          rule.apiGroups.includes("") &&
          rule.resources.includes("nodes") &&
          rule.verbs.some((verb) => !["get", "list", "watch"].includes(verb))
        ) &&
        !rule.resources.includes("volumeattachments") &&
        !(rule.resources.includes("pods") && rule.verbs.includes("delete")),
    ),
    "node failover belongs to adm-failover, not the lifecycle (TASK-91)",
  );
  // TASK-310: the fit check reads nodes (allocatable), and adm resize changes
  // a workspace's LimitRange and its running Pods' resources in place. Each
  // grant is exactly that, and nothing broader.
  const rulesFor = (resource) =>
    role.rules.filter(
      (rule) => rule.apiGroups.includes("") && rule.resources.includes(resource),
    );
  assert.deepEqual(
    rulesFor("nodes").map(({ resources, verbs }) => ({ resources, verbs })),
    [{ resources: ["nodes"], verbs: ["get", "list", "watch"] }],
    "the lifecycle only reads nodes",
  );
  // ADM-161: the Service ranges and the Kubernetes API's address, read-only.
  assert.deepEqual(
    role.rules.filter((rule) => rule.resources.some((resource) => ["servicecidrs", "endpointslices"].includes(resource))),
    [
      { apiGroups: ["networking.k8s.io"], resources: ["servicecidrs"], verbs: ["get", "list"] },
      { apiGroups: ["discovery.k8s.io"], resources: ["endpointslices"], verbs: ["get", "list", "watch"] },
    ],
  );
  assert.deepEqual(
    rulesFor("pods/resize").map(({ resources, verbs }) => ({ resources, verbs })),
    [{ resources: ["pods/resize"], verbs: ["get", "patch"] }],
    "resize reads and patches only the resize subresource (kubectl patch reads it first)",
  );
  assert.deepEqual(
    rulesFor("pods").flatMap(({ verbs }) => verbs),
    ["get", "list", "watch"],
    "Pods themselves stay read-only",
  );
  assert.deepEqual(
    rulesFor("limitranges").map(({ resources }) => resources),
    [["limitranges"]],
    "LimitRanges have a rule of their own",
  );
  // TASK-87: real disk use and volume scheduling, read-only.
  assert.deepEqual(
    role.rules
      .filter((rule) => rule.apiGroups.includes("longhorn.io"))
      .map(({ resources, verbs }) => ({ resources, verbs })),
    [{ resources: ["nodes", "volumes"], verbs: ["get", "list"] }],
  );
  // ADM-265: CPU and memory in use, read-only.
  assert.deepEqual(
    role.rules
      .filter((rule) => rule.apiGroups.includes("metrics.k8s.io"))
      .map(({ resources, verbs }) => ({ resources, verbs })),
    [{ resources: ["pods"], verbs: ["get", "list"] }],
  );
});

test("provider auth authority shares the lifecycle image and persistent state without a public port", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const deployment = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      document.metadata.name === "adm-lifecycle",
  );
  assert.ok(deployment);
  const controller = deployment.spec.template.spec.containers.find(
    (container) => container.name === "lifecycle",
  );
  const authority = deployment.spec.template.spec.containers.find(
    (container) => container.name === "provider-auth",
  );
  assert.ok(controller);
  assert.ok(authority);
  assert.deepEqual(authority.command, ["node", "/opt/adm/provider-auth.mjs"]);
  assert.equal(authority.image, controller.image);
  assert.ok(
    authority.volumeMounts.some(
      (mount) => mount.name === "state" && mount.mountPath === "/var/lib/adm",
    ),
    "shared credentials must use the lifecycle persistent volume",
  );
  assert.ok(
    authority.args.includes("--probe-port"),
    "the loopback-bound authority needs a Pod-IP liveness listener for kubelet",
  );
  const service = documents.find(
    (document) =>
      document.kind === "Service" && document.metadata.name === "adm-lifecycle",
  );
  assert.ok(service);
  assert.ok(
    service.spec.ports.every((port) => port.port !== 7434),
    "the provider authority must not be exposed as a Service port",
  );
});

test("lifecycle Pod probes are kubelet HTTP checks and provider-auth cannot take the Service offline (TASK-94)", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const pod = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      document.metadata.name === "adm-lifecycle",
  ).spec.template.spec;
  for (const container of [...(pod.initContainers ?? []), ...pod.containers])
    for (const probe of ["readinessProbe", "livenessProbe", "startupProbe"])
      assert.equal(
        container[probe]?.exec,
        undefined,
        `${container.name} ${probe} must not start a process per check`,
      );
  const authority = pod.containers.find(
    (container) => container.name === "provider-auth",
  );
  assert.equal(
    authority.readinessProbe,
    undefined,
    "provider-auth readiness must not gate the lifecycle Service endpoints",
  );
  assert.deepEqual(authority.livenessProbe.httpGet, {
    path: "/health",
    port: "auth-liveness",
  });
  assert.equal(authority.livenessProbe.timeoutSeconds, 3);
  const lifecycleContainer = pod.containers.find((container) => container.name === "lifecycle");
  // /health opens the database, which takes longer than the default 1 s on a replicated volume.
  assert.equal(lifecycleContainer.readinessProbe.timeoutSeconds, 5);
  assert.equal(lifecycleContainer.livenessProbe.timeoutSeconds, 5);
  // A new lifecycle answers nothing until the Lease of a crashed one ran out
  // (ADM-168): 15 s, or twice that if it finds the Lease gone halfway.
  const { httpGet, timeoutSeconds, periodSeconds, failureThreshold } = lifecycleContainer.startupProbe;
  assert.deepEqual(httpGet, lifecycleContainer.readinessProbe.httpGet);
  assert.equal(timeoutSeconds, 5);
  assert.ok(periodSeconds * failureThreshold >= 45);
  assert.ok(
    authority.ports.some(
      (port) => port.name === "auth-liveness" && port.containerPort === 7435,
    ),
  );
});

test("the lifecycle container requests CPU so a busy node schedules it fairly (TASK-96)", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const controller = documents
    .find(
      (document) =>
        document.kind === "Deployment" &&
        document.metadata.name === "adm-lifecycle",
    )
    .spec.template.spec.containers.find(
      (container) => container.name === "lifecycle",
    );
  assert.ok(
    controller.resources?.requests?.cpu,
    "the lifecycle container needs a CPU request",
  );
});

test("adm-failover is a stateless two-replica Deployment on separate nodes with only failover RBAC (TASK-91)", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const deployment = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      document.metadata.name === "adm-failover",
  );
  assert.ok(deployment, "control plane needs an adm-failover Deployment");
  assert.equal(deployment.spec.replicas, 2);
  // An old Pod keeps a new one off its node, so a rollout that waits for
  // either can stall when no other node is free (ADM-183).
  assert.deepEqual(deployment.spec.strategy, {
    type: "RollingUpdate",
    rollingUpdate: { maxSurge: 0, maxUnavailable: 2 },
  });
  const pod = deployment.spec.template.spec;
  assert.equal(pod.serviceAccountName, "adm-failover");
  assert.ok(
    (pod.volumes ?? []).every((volume) => !volume.persistentVolumeClaim),
    "adm-failover must not depend on a volume that can be stranded on a dead node",
  );
  const [term] =
    pod.affinity.podAntiAffinity.requiredDuringSchedulingIgnoredDuringExecution;
  assert.equal(term.topologyKey, "kubernetes.io/hostname");
  assert.deepEqual(term.labelSelector.matchLabels, {
    "app.kubernetes.io/name": "adm-failover",
  });
  const [container] = pod.containers;
  assert.deepEqual(container.command, ["adm"]);
  assert.deepEqual(container.args, ["failover-serve"]);
  const lifecycle = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      document.metadata.name === "adm-lifecycle",
  );
  assert.equal(
    container.image,
    lifecycle.spec.template.spec.containers[0].image,
  );
  const role = documents.find(
    (document) =>
      document.kind === "ClusterRole" &&
      document.metadata.name === "adm-failover",
  );
  assert.deepEqual(
    role.rules.map((rule) => [
      rule.apiGroups,
      rule.resources,
      rule.verbs,
      ...(rule.resourceNames ? [rule.resourceNames] : []),
    ]),
    [
      [[""], ["nodes"], ["get", "list"]],
      [[""], ["pods"], ["get", "list", "delete"]],
      [[""], ["namespaces", "persistentvolumes"], ["get", "list"]],
      [["storage.k8s.io"], ["volumeattachments"], ["get", "list", "delete"]],
      // ADM-250: its one Cohort and each agent's own Deployment by name, and
      // Workloads read-only. No create, delete or list of those two.
      [["kueue.x-k8s.io"], ["cohorts"], ["get", "patch"], ["adm-coding-agents"]],
      [["kueue.x-k8s.io"], ["workloads"], ["list"]],
      [["apps"], ["deployments"], ["get", "patch"], ["workspace"]],
    ],
  );
  const binding = documents.find(
    (document) =>
      document.kind === "ClusterRoleBinding" &&
      document.metadata.name === "adm-failover",
  );
  assert.deepEqual(binding.subjects, [
    { kind: "ServiceAccount", name: "adm-failover", namespace: "adm-system" },
  ]);
});

// TASK-171: one pull-through cache for Docker Hub in adm-system. One Longhorn
// copy deleted with its Pod: images can always be downloaded again, so a
// moved cache starts empty.
test("the control plane runs a pinned Docker Hub pull-through cache on a scratch disk", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url), "utf8"),
  ).map((document) => document.toJSON());
  const deployment = documents.find((d) => d.kind === "Deployment" && d.metadata.name === "adm-image-cache");
  assert.ok(deployment, "adm-image-cache Deployment");
  assert.equal(deployment.metadata.namespace, "adm-system");
  const pod = deployment.spec.template.spec;
  const [registry] = pod.containers;
  assert.match(registry.image, /^docker\.io\/library\/registry:3\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  const env = Object.fromEntries(registry.env.map(({ name, value }) => [name, value]));
  assert.equal(env.REGISTRY_PROXY_REMOTEURL, "https://registry-1.docker.io");
  assert.equal(env.REGISTRY_STORAGE_DELETE_ENABLED, "true");
  const volume = pod.volumes.find((v) => v.name === "cache");
  const claim = volume.ephemeral.volumeClaimTemplate.spec;
  assert.equal(claim.storageClassName, "adm-scratch");
  assert.ok(registry.volumeMounts.some((m) => m.name === "cache" && m.mountPath === "/var/lib/registry"));
  const service = documents.find((d) => d.kind === "Service" && d.metadata.name === "adm-image-cache");
  assert.equal(service.metadata.namespace, "adm-system");
  assert.deepEqual(service.spec.selector, deployment.spec.selector.matchLabels);
  assert.equal(service.spec.ports[0].port, 5000);
  assert.equal(deployment.spec.selector.matchLabels["app.kubernetes.io/name"], "adm-image-cache");
});

test("adm-node-cache runs the node cache's LRU sweep on every node, with no API access and only the cache folder (TASK-176)", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());
  const daemonSet = documents.find(
    (document) =>
      document.kind === "DaemonSet" &&
      document.metadata.name === "adm-node-cache",
  );
  assert.ok(daemonSet, "control plane needs an adm-node-cache DaemonSet");
  const pod = daemonSet.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.deepEqual(pod.volumes, [
    {
      name: "node-cache",
      hostPath: { path: "/var/lib/adm/node-cache", type: "DirectoryOrCreate" },
    },
  ]);
  const [container] = pod.containers;
  assert.deepEqual(container.command, ["adm"]);
  assert.deepEqual(container.args, [
    "node-cache-serve",
    "--root",
    "/var/lib/adm-node-cache",
  ]);
  assert.deepEqual(container.volumeMounts, [
    { name: "node-cache", mountPath: "/var/lib/adm-node-cache" },
  ]);
  // The cap is one value, 20Gi by default (ADM-106).
  assert.deepEqual(
    container.env.find((entry) => entry.name === "ADM_NODE_CACHE_CAP"),
    { name: "ADM_NODE_CACHE_CAP", value: "20Gi" },
  );
  // Cache files are the workspace user's: the sweep runs as that user, with
  // no capabilities, and never as root.
  assert.equal(container.securityContext.runAsUser, 1000);
  assert.equal(container.securityContext.runAsNonRoot, true);
  assert.deepEqual(container.securityContext.capabilities, { drop: ["ALL"] });
  assert.ok(!container.securityContext.privileged);
  const lifecycle = documents.find(
    (document) =>
      document.kind === "Deployment" &&
      document.metadata.name === "adm-lifecycle",
  );
  assert.equal(
    container.image,
    lifecycle.spec.template.spec.containers[0].image,
  );
});

// ADM-393 (piece 5e): the agy Google gateway runs in adm-system with no RBAC,
// one Pod-bound adm-lifecycle token, read-only root filesystem, 25-minute
// graceful drain, main port only in its Service, and tight ingress/egress.
test("adm-agy-gateway has no RBAC, strict Pod hardening, main-port-only Service, and exact NetworkPolicy (ADM-393)", async () => {
  const documents = YAML.parseAllDocuments(
    await readFile(
      new URL("../deploy/lifecycle/control-plane.yaml", import.meta.url),
      "utf8",
    ),
  ).map((document) => document.toJSON());

  // 1. ServiceAccount with automountServiceAccountToken: false and NO Role/ClusterRole/Binding.
  const sa = documents.find(
    (d) => d.kind === "ServiceAccount" && d.metadata.name === "adm-agy-gateway",
  );
  assert.ok(sa, "control plane needs ServiceAccount adm-agy-gateway");
  assert.equal(sa.metadata.namespace, "adm-system");
  assert.equal(sa.automountServiceAccountToken, false);
  for (const doc of documents) {
    if (["Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding"].includes(doc.kind)) {
      assert.notEqual(
        doc.metadata.name,
        "adm-agy-gateway",
        `adm-agy-gateway must have no ${doc.kind}`,
      );
      assert.ok(
        !(doc.subjects ?? []).some((s) => s.name === "adm-agy-gateway"),
        `adm-agy-gateway must not be bound by ${doc.kind} ${doc.metadata.name}`,
      );
    }
  }

  // 2. Deployment adm-agy-gateway.
  const deployment = documents.find(
    (d) => d.kind === "Deployment" && d.metadata.name === "adm-agy-gateway",
  );
  assert.ok(deployment, "control plane needs Deployment adm-agy-gateway");
  assert.equal(deployment.metadata.namespace, "adm-system");
  assert.equal(deployment.spec.replicas, 2);
  assert.deepEqual(deployment.spec.strategy, {
    type: "RollingUpdate",
    rollingUpdate: { maxSurge: 0, maxUnavailable: 1 },
  });
  const pod = deployment.spec.template.spec;
  assert.equal(pod.serviceAccountName, "adm-agy-gateway");
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.enableServiceLinks, false);
  assert.equal(pod.terminationGracePeriodSeconds, 1560);
  const [antiAffinity] =
    pod.affinity.podAntiAffinity.preferredDuringSchedulingIgnoredDuringExecution;
  assert.equal(antiAffinity.podAffinityTerm.topologyKey, "kubernetes.io/hostname");
  assert.deepEqual(antiAffinity.podAffinityTerm.labelSelector.matchLabels, {
    "app.kubernetes.io/name": "adm-agy-gateway",
  });
  assert.equal(pod.volumes.length, 1, "no volumes but the projected token");
  assert.deepEqual(pod.volumes[0].projected, {
    sources: [
      {
        serviceAccountToken: {
          audience: "adm-lifecycle",
          expirationSeconds: 3600,
          path: "token",
        },
      },
    ],
  });
  assert.equal(pod.volumes[0].secret, undefined);
  assert.equal(pod.containers.length, 1);
  const [container] = pod.containers;
  const lifecycle = documents.find(
    (d) => d.kind === "Deployment" && d.metadata.name === "adm-lifecycle",
  );
  const externalMcp = documents.find(
    (d) => d.kind === "Deployment" && d.metadata.name === "adm-external-mcp",
  );
  assert.equal(container.image, lifecycle.spec.template.spec.containers[0].image);
  assert.deepEqual(container.command, ["node", "/opt/adm/agy-gateway.mjs"]);
  assert.deepEqual(container.securityContext, {
    ...externalMcp.spec.template.spec.containers[0].securityContext,
    readOnlyRootFilesystem: true,
  });
  assert.deepEqual(container.resources, {
    requests: { cpu: "10m", memory: "64Mi" },
    limits: { memory: "768Mi" },
  });
  assert.equal(container.readinessProbe.httpGet.path, "/ready");
  assert.equal(container.livenessProbe.httpGet.path, "/health");
  const probePort = container.ports.find((p) => p.containerPort === 7437);
  assert.ok(probePort, "gateway container exposes probe port 7437");
  assert.ok(
    container.readinessProbe.httpGet.port === probePort.name ||
      container.readinessProbe.httpGet.port === 7437,
  );
  assert.ok(
    container.livenessProbe.httpGet.port === probePort.name ||
      container.livenessProbe.httpGet.port === 7437,
  );
  assert.equal(container.volumeMounts.length, 1);
  assert.equal(container.volumeMounts[0].name, pod.volumes[0].name);
  assert.equal(container.volumeMounts[0].readOnly, true);
  const tokenPath = `${container.volumeMounts[0].mountPath}/token`;
  const tokenArgIdx = container.args.indexOf("--identity-token-file");
  assert.ok(tokenArgIdx >= 0 && container.args[tokenArgIdx + 1] === tokenPath);
  const lifecycleArgIdx = container.args.indexOf("--lifecycle-url");
  assert.ok(
    lifecycleArgIdx >= 0 &&
      container.args[lifecycleArgIdx + 1] ===
        "http://adm-lifecycle.adm-system.svc.cluster.local:7433",
  );

  // 3. Service exposes main port (7436) ONLY — never control (7438) or probe (7437).
  const service = documents.find(
    (d) => d.kind === "Service" && d.metadata.name === "adm-agy-gateway",
  );
  assert.ok(service, "control plane needs Service adm-agy-gateway");
  assert.equal(service.metadata.namespace, "adm-system");
  assert.deepEqual(service.spec.selector, {
    "app.kubernetes.io/name": "adm-agy-gateway",
  });
  assert.deepEqual(service.spec.ports, [
    { name: "http", port: 7436, targetPort: "http" },
  ]);

  // 4. NetworkPolicy adm-agy-gateway.
  const policy = documents.find(
    (d) => d.kind === "NetworkPolicy" && d.metadata.name === "adm-agy-gateway",
  );
  assert.ok(policy, "control plane needs NetworkPolicy adm-agy-gateway");
  assert.equal(policy.metadata.namespace, "adm-system");
  assert.deepEqual(policy.spec.podSelector, {
    matchLabels: { "app.kubernetes.io/name": "adm-agy-gateway" },
  });
  assert.deepEqual(policy.spec.policyTypes, ["Ingress", "Egress"]);
  // Ingress: main port 7436 only from agy Pods in ADM workspace namespaces;
  // control port 7438 only from adm-lifecycle; probe port 7437 needs no Pod
  // rule (local-node kubelet probes work like workspace-isolation/browser-isolation).
  assert.deepEqual(policy.spec.ingress, [
    {
      from: [
        {
          namespaceSelector: {
            matchLabels: { "app.kubernetes.io/managed-by": "adm" },
          },
          podSelector: {
            matchLabels: { "adm.dev/harness": "agy" },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 7436 }],
    },
    {
      from: [
        {
          podSelector: {
            matchLabels: { "app.kubernetes.io/name": "adm-lifecycle" },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 7438 }],
    },
  ]);
  // Egress: DNS, lifecycle 7433, TCP 443 to public internet (no RFC 1918/CGNAT/link-local).
  assert.deepEqual(policy.spec.egress, [
    {
      to: [
        {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
          },
        },
      ],
      ports: [
        { protocol: "UDP", port: 53 },
        { protocol: "TCP", port: 53 },
      ],
    },
    {
      to: [
        {
          podSelector: {
            matchLabels: { "app.kubernetes.io/name": "adm-lifecycle" },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 7433 }],
    },
    {
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [
              "10.0.0.0/8",
              "100.64.0.0/10",
              "169.254.0.0/16",
              "172.16.0.0/12",
              "192.168.0.0/16",
            ],
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ]);
});
