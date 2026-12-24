import type { Lifecycle, Log } from "./http.ts";

export function createReadiness(options: {
  lifecycle: Lifecycle;
  release?: string;
  log: Log;
}) {
  const { lifecycle, log } = options;
  // Readiness (ADM-182): the lifecycle turns away every request from another
  // release, so a replica on one gets no traffic until it is replaced. Asked
  // on every probe; logged when the answer changes.
  let lastReadiness = "";
  const readiness = async () => {
    const release = options.release ?? null;
    let result: { status: number; body: Record<string, unknown> };
    try {
      const health = await lifecycle("GET", "/health", undefined, {
        timeoutMs: 3_000,
      });
      const lifecycleRelease = health.body?.release ?? null;
      if (health.status !== 200)
        result = {
          status: 503,
          body: {
            status: "lifecycle_unavailable",
            release,
            message: `the ADM lifecycle is unhealthy (${health.status}): ${health.body?.error ?? JSON.stringify(health.body)}`,
          },
        };
      else if (lifecycleRelease !== release)
        result = {
          status: 503,
          body: {
            status: "release_mismatch",
            release,
            lifecycleRelease,
            message: `this external MCP runs adm ${release ?? "(unreleased build)"}, but the lifecycle runs ${lifecycleRelease ?? "(unreleased build)"}; the lifecycle turns away its token checks, so it takes no traffic until adm update replaces it`,
          },
        };
      else
        result = {
          status: 200,
          body: { status: "ready", release, lifecycleRelease },
        };
    } catch (error) {
      result = {
        status: 503,
        body: {
          status: "lifecycle_unreachable",
          release,
          message: (error as Error).message,
        },
      };
    }
    const summary = `${result.status} ${result.body.status} ${result.body.lifecycleRelease ?? ""}`;
    if (summary !== lastReadiness) {
      lastReadiness = summary;
      log({
        event: result.status === 200 ? "ready" : "not_ready",
        ...result.body,
      });
    }
    return result;
  };
  return readiness;
}
