#!/usr/bin/env node
// Makes ADM's Helm chart of deploy/lifecycle/control-plane.yaml, which stays
// the only source of the manifests (ADM-311). It changes them as `install` in
// src/setup_control_plane.rs does for `adm setup`; tests/helm_chart.rs runs
// both and compares them. What is written by hand is in deploy/helm.
//
// The chart isn't published yet: that is ADM-313, once adm leaves an
// installation made by Helm alone (ADM-312).
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import YAML from "yaml";

const project = fileURLToPath(new URL("../", import.meta.url));
const NAMESPACE = "adm-system";
// The image that control-plane.yaml names; no manifest may keep it.
const UNRELEASED_IMAGE = "ghcr.io/nwylynko/agentic-dev-machines:latest";
// MINIMUM_KUBERNETES in src/cluster_requirements.rs. "-0" lets in versions with
// a suffix, such as v1.33.1-gke.100.
const KUBE_VERSION = ">=1.33.0-0";

// Stands for a value in a manifest until the manifest is text.
const marks = {
  "MARK-external-mcp-url": "{{ .Values.externalMcp.url | quote }}",
  "MARK-storage-class": "{{ .Values.storage.className | quote }}",
  "MARK-bases-access-mode": "{{ .Values.storage.repositoryBasesAccessMode | quote }}",
};

/** Release tags are v1.2.3 or sha-<commit>; Helm takes only semantic versions. */
export function chartVersion(release) {
  const version = /^v\d/.test(release) ? release.slice(1) : `0.0.0-${release}`;
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Helm takes no chart version ${version}, from release ${release}`);
  return version;
}

function find(resources, kind, name) {
  const found = resources.filter((resource) => resource.kind === kind && resource.metadata.name === name);
  if (found.length !== 1) throw new Error(`control-plane.yaml has ${found.length} of ${kind} ${name}, not 1`);
  return found[0];
}

function setEnvironment(container, variables) {
  container.env = [
    ...(container.env ?? []).filter(({ name }) => !(name in variables)),
    ...Object.entries(variables).map(([name, value]) => ({ name, value })),
  ];
}

function template(resources) {
  const text = resources
    // Version 1.1 quotes what Helm's parser would take for something else than text.
    .map((resource) => YAML.stringify(resource, { version: "1.1", lineWidth: 0, aliasDuplicateObjects: false }))
    .join("---\n");
  // Nothing in a manifest is a template of Helm's.
  const escaped = text.replaceAll("{{", '{{ "{{" }}');
  return Object.entries(marks).reduce((result, [mark, value]) => result.replaceAll(mark, value), escaped);
}

/** Writes the chart to `output`, a directory. `images` has one per role. */
export async function buildChart({ version, images, output }) {
  const source = await readFile(join(project, "deploy/lifecycle/control-plane.yaml"), "utf8");
  const documents = YAML.parseAllDocuments(source, { version: "1.1" });
  for (const { errors } of documents) if (errors.length) throw errors[0];
  let resources = documents.map((document) => document.toJSON());

  // Helm makes the namespace, or the person does (README.md).
  const namespace = find(resources, "Namespace", NAMESPACE);
  resources = resources.filter((resource) => resource !== namespace);

  for (const name of ["adm-lifecycle-state", "adm-repository-bases"]) {
    const claim = find(resources, "PersistentVolumeClaim", name);
    claim.spec.storageClassName = "MARK-storage-class";
    if (name === "adm-repository-bases") claim.spec.accessModes = ["MARK-bases-access-mode"];
    // `helm uninstall` leaves ADM's state.
    claim.metadata.annotations = { ...claim.metadata.annotations, "helm.sh/resource-policy": "keep" };
  }

  const release = { ADM_RELEASE: version };
  const releaseEnvironment = {
    "adm-lifecycle": { lifecycle: { ...release, ADM_CODE_IMAGE: images.code, ADM_BOT_IMAGE: images.bot, ADM_WORKSPACE_IMAGE: images.workspace, ADM_REPOSITORIES_IMAGE: images.repositories } },
    "adm-failover": { failover: release },
    "adm-external-mcp": { "external-mcp": release },
    "adm-agy-gateway": {},
    "adm-node-cache": {},
  };
  for (const [name, environments] of Object.entries(releaseEnvironment)) {
    const { spec } = find(resources, name === "adm-node-cache" ? "DaemonSet" : "Deployment", name).spec.template;
    for (const container of [...(spec.initContainers ?? []), ...spec.containers]) container.image = images.control;
    for (const [containerName, variables] of Object.entries(environments)) {
      const container = spec.containers.find((candidate) => candidate.name === containerName);
      if (!container) throw new Error(`control-plane.yaml has no container ${containerName} in ${name}`);
      setEnvironment(container, variables);
    }
  }
  // How adm tells this installation from one of its own (ADM-312). Helm's own
  // annotations aren't there when Argo CD applies the chart.
  const lifecycle = find(resources, "Deployment", "adm-lifecycle");
  lifecycle.metadata.annotations = { ...lifecycle.metadata.annotations, "adm.dev/installed-by": "helm" };

  const text = JSON.stringify(resources);
  if (text.includes(UNRELEASED_IMAGE)) throw new Error(`something in control-plane.yaml still runs ${UNRELEASED_IMAGE}: give it the release's image here and in src/setup_control_plane.rs`);

  // `adm external-mcp url` writes the first, setup and update the second.
  const isExternalMcp = (resource) => resource.metadata.name === "adm-external-mcp";
  const externalMcp = [
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "adm-external-mcp", namespace: NAMESPACE, labels: { "app.kubernetes.io/part-of": "adm" } },
      data: { url: "MARK-external-mcp-url" },
    },
    {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "adm-external-mcp-release", namespace: NAMESPACE },
      data: {
        VERSION: version,
        CONTROL_IMAGE: images.control,
        CODE_IMAGE: images.code,
        BOT_IMAGE: images.bot,
        WORKSPACE_IMAGE: images.workspace,
        REPOSITORIES_IMAGE: images.repositories,
      },
    },
    ...resources.filter(isExternalMcp),
  ];

  const generated = "{{- /* Made by scripts/build-chart.mjs from deploy/lifecycle/control-plane.yaml. */ -}}\n";
  const onlyNamespace = `{{- if ne .Release.Namespace "${NAMESPACE}" }}{{ fail "ADM runs only in the namespace ${NAMESPACE}: add --namespace ${NAMESPACE}" }}{{ end -}}\n`;
  const files = {
    "Chart.yaml": YAML.stringify({
      apiVersion: "v2",
      name: "adm",
      description: "ADM's control plane: coding agents and bots in Kubernetes workspaces",
      type: "application",
      version: chartVersion(version),
      appVersion: version,
      kubeVersion: KUBE_VERSION,
      home: "https://github.com/NWylynko/agentic-dev-machines",
      sources: ["https://github.com/NWylynko/agentic-dev-machines"],
    }),
    "templates/control-plane.yaml": generated + onlyNamespace + template(resources.filter((resource) => !isExternalMcp(resource))),
    "templates/external-mcp.yaml": `${generated}{{- if .Values.externalMcp.url }}\n${template(externalMcp)}{{- end }}\n`,
  };
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length) throw new Error(`${output} is not empty`);
  await mkdir(join(output, "templates"));
  for (const [name, content] of Object.entries(files)) await writeFile(join(output, name), content);
  for (const name of ["values.yaml", "values.schema.json", "README.md"]) await copyFile(join(project, "deploy/helm", name), join(output, name));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const roles = ["control", "repositories", "workspace", "code", "bot"];
  const names = ["version", ...roles.map((role) => `${role}-image`), "output"];
  const { values } = parseArgs({ options: Object.fromEntries(names.map((name) => [name, { type: "string" }])) });
  for (const name of names) if (!values[name]) throw new Error(`--${name} is required`);
  await buildChart({
    version: values.version,
    images: Object.fromEntries(roles.map((role) => [role, values[`${role}-image`]])),
    output: resolve(values.output),
  });
}
