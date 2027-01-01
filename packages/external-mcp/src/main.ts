// The adm-external-mcp Deployment's entry (TASK-238). Configuration comes
// from the environment the manifest sets (deploy/lifecycle/control-plane.yaml).
import { mkdir, readFile } from "node:fs/promises";
import { admEnvironment } from "./adm.ts";
import { HttpError, type Lifecycle } from "./http.ts";
import { createExternalMcpServer } from "./server.ts";

const publicUrl = process.env.ADM_EXTERNAL_MCP_URL ?? "";
if (!publicUrl) {
  process.stderr.write(
    "adm external MCP has no public URL, so it does not start: run adm external-mcp url https://HOST/mcp (the URL you add in Claude), which stores it in ConfigMap adm-external-mcp\n",
  );
  process.exit(1);
}
const namespace = process.env.ADM_LIFECYCLE_NAMESPACE ?? "adm-system";
const lifecycleUrl =
  process.env.ADM_EXTERNAL_MCP_LIFECYCLE_URL ??
  `http://adm-lifecycle.${namespace}.svc.cluster.local:7433`;
const tokenFile =
  process.env.ADM_EXTERNAL_MCP_LIFECYCLE_TOKEN_FILE ??
  "/var/run/adm-secret/token";
// The release this Pod was installed from, set in the Deployment's Pod
// template by setup/update (ADM-182), so each ReplicaSet keeps its own: the
// lifecycle turns away operator requests from any other release (426).
const release = process.env.ADM_RELEASE || undefined;

// The CLI's private state: in the container's own /tmp, fresh on each start.
for (const name of [
  "HOME",
  "ADM_STATE_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
])
  if (process.env[name]) await mkdir(process.env[name]!, { recursive: true });

const lifecycle: Lifecycle = async (method, path, body, options = {}) => {
  const token = (await readFile(tokenFile, "utf8")).trim();
  let response;
  try {
    response = await fetch(`${lifecycleUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...(release ? { "x-adm-release": release } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (error) {
    // fetch says only "fetch failed"; its cause's code says how. The cause's
    // message has the address, which Claude must not see.
    const { message, cause } = error as Error & { cause?: { code?: string } };
    throw new HttpError(
      503,
      `the ADM lifecycle is unreachable: ${message}${cause?.code ? ` (${cause.code})` : ""}`,
    );
  }
  const text = await response.text();
  let value;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    value = { error: { message: text } };
  }
  return { status: response.status, body: value };
};

const server = createExternalMcpServer({
  publicUrl,
  lifecycle,
  admBinary: process.env.ADM_EXTERNAL_MCP_ADM ?? "adm",
  admEnvironment: admEnvironment(process.env),
  release,
});
const host = process.env.ADM_EXTERNAL_MCP_HOST ?? "0.0.0.0";
server.listen(Number(process.env.ADM_EXTERNAL_MCP_PORT ?? 8080), host, () => {
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  process.stderr.write(
    `adm external MCP listening on http://${host}:${port} for ${publicUrl}\n`,
  );
});
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => server.close(() => process.exit(0)));
