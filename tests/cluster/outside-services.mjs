// The outside services a real ADM install talks to, faked inside the
// throwaway CI cluster, run on the runner host (port 8080, the node's IP) the
// way the real ones are outside the cluster. Everything of
// ADM's own is real; only GitHub and Anthropic are stand-ins:
//   /github/...            GitHub's REST API (ADM_GITHUB_API_URL)
//   /api/oauth/profile     Anthropic's OAuth profile (ANTHROPIC_BASE_URL)
//   everything else        Anthropic's Messages API: image/claude-tui-fake-api.mjs
// GET /requests lists what the Anthropic fake saw, for tests to assert on.
import { createServer } from "node:http";
import { startTuiFake } from "../../image/claude-tui-fake-api.mjs";

// The cluster's GitHub login: the CI job's real GITHUB_TOKEN, which ghcr.io
// accepts for image pulls; this fake answers GitHub's REST API for it.
const CI_GITHUB_TOKEN = process.env.CLUSTER_GITHUB_TOKEN;
if (!CI_GITHUB_TOKEN) throw new Error("CLUSTER_GITHUB_TOKEN is required");
const CI_GITHUB_USER = { login: "adm-ci", id: 424242, name: "ADM CI" };
const CI_CLAUDE_ACCESS = "sk-ant-oat01-adm-ci-cluster";

const anthropic = startTuiFake();
const send = (response, status, value) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

const server = createServer((request, response) => {
  const log = () => console.log(JSON.stringify({ at: new Date().toISOString(), method: request.method, url: request.url }));
  if (request.url.startsWith("/github/")) {
    log();
    if (request.headers.authorization !== `Bearer ${CI_GITHUB_TOKEN}`)
      return send(response, 401, { message: "Bad credentials" });
    if (request.url === "/github/user") return send(response, 200, CI_GITHUB_USER);
    return send(response, 404, { message: `the CI fake GitHub has no ${request.url}` });
  }
  if (request.url === "/api/oauth/profile") {
    log();
    if (request.headers.authorization !== `Bearer ${CI_CLAUDE_ACCESS}`)
      return send(response, 401, { error: "invalid token" });
    return send(response, 200, {
      account: { uuid: "acct-adm-ci", email: "ci@adm.invalid", display_name: "ADM CI", created_at: "2026-01-01T00:00:00Z" },
      organization: { uuid: "org-adm-ci", organization_type: "claude_max" },
    });
  }
  if (request.url === "/requests") return send(response, 200, anthropic.requests);
  anthropic.server.emit("request", request, response);
});
server.listen(8080, "0.0.0.0", () => console.log("outside-services listening on 8080"));
