// The outside services a real ADM install talks to, faked inside the
// throwaway CI cluster, run on the runner host (port 8080, a private address of its own) the
// way the real ones are outside the cluster. Everything of
// ADM's own is real; only GitHub and Anthropic are stand-ins:
//   /github/...            GitHub's REST API (ADM_GITHUB_API_URL)
//   /api/oauth/profile     Anthropic's OAuth profile (ANTHROPIC_BASE_URL)
//   /tracker/mcp           Tracker's MCP server: get_item only (agent queue, ADM-184)
//   everything else        Anthropic's Messages API: image/claude-tui-fake-api.mjs
// GET /requests lists what the Anthropic fake saw, for tests to assert on.
import { createServer } from "node:http";
import { startTuiFake } from "../../image/claude-tui-fake-api.mjs";

// The cluster's GitHub login: the CI job's real GITHUB_TOKEN, which ghcr.io
// accepts for image pulls; this fake answers GitHub's REST API for it.
const CI_GITHUB_TOKEN = process.env.CLUSTER_GITHUB_TOKEN;
if (!CI_GITHUB_TOKEN) throw new Error("CLUSTER_GITHUB_TOKEN is required");
const CI_GITHUB_USER = { login: "adm-ci", id: 424242, name: "ADM CI" };
// The one repository `adm repos clone` can register; its clone comes from
// github.com itself, with the same login (ADM-255).
const CI_REPOSITORY = { full_name: "NWylynko/agentic-dev-machines", default_branch: "main" };
const CI_CLAUDE_ACCESS = "sk-ant-oat01-adm-ci-cluster";

const anthropic = startTuiFake();
const send = (response, status, value) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

// Tracker's tickets for the agent queue test (tests/cluster/agent-queue.test.mjs):
// the lifecycle reads a queued agent's priority through the installation's
// `tracker` MCP connector. Any other key is an error, as for a missing ticket.
const TRACKER_TOKEN = "tracker-ci-token";
const TRACKER_TICKETS = { "LOW-3": "urgent", "HIGH-1": "high" };
async function tracker(request, response) {
  if (request.headers.authorization !== `Bearer ${TRACKER_TOKEN}`) return send(response, 401, { error: "invalid_token" });
  let body = "";
  for await (const chunk of request) body += chunk;
  const message = JSON.parse(body);
  console.log(JSON.stringify({ at: new Date().toISOString(), tracker: message.method, params: message.params }));
  if (message.id === undefined) return response.writeHead(202).end();
  const answer = (result) =>
    response
      .writeHead(200, { "content-type": "application/json", "mcp-session-id": "tracker-ci-session" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  if (message.method === "initialize")
    return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tracker-fake", version: "1" } });
  if (message.method === "tools/call" && message.params?.name === "get_item") {
    const key = message.params.arguments?.key;
    const priority = TRACKER_TICKETS[key];
    if (!priority) return answer({ isError: true, content: [{ type: "text", text: `item ${key} not found` }] });
    // Like Tracker: text to read, and the data beside it (ADM-220).
    return answer({
      content: [{ type: "text", text: `# ${key}: ticket ${key}\n\nPriority: ${priority}` }],
      structuredContent: { key, priority, title: `ticket ${key}` },
    });
  }
  return send(response, 400, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not in the fake" } });
}

const server = createServer((request, response) => {
  if (request.url === "/tracker/mcp" && request.method === "POST") return void tracker(request, response);
  const log = () => console.log(JSON.stringify({ at: new Date().toISOString(), method: request.method, url: request.url }));
  if (request.url.startsWith("/github/")) {
    log();
    if (request.headers.authorization !== `Bearer ${CI_GITHUB_TOKEN}`)
      return send(response, 401, { message: "Bad credentials" });
    if (request.url === "/github/user") return send(response, 200, CI_GITHUB_USER);
    if (request.url === `/github/repos/${CI_REPOSITORY.full_name}`) return send(response, 200, CI_REPOSITORY);
    // What adm repos status asks to see whether the login still works (ADM-239).
    if (request.url === "/github/rate_limit") return send(response, 200, { resources: {} });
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
