#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const [image, role] = process.argv.slice(2);
if (!image || !role || !["adm-control", "adm-repositories", "adm-workspace", "adm-code", "adm-bot", "adm-dev"].includes(role))
  throw new Error("usage: node image/role-smoke.mjs IMAGE ROLE");
const run = async (script) => execute("docker", ["run", "--rm", "--entrypoint", "/bin/sh", image, "-ec", script], { maxBuffer: 1024 * 1024 });
const absent = (command) => `! command -v ${command} >/dev/null 2>&1`;

// Mount the catalog the way the workspace Pod runs the sidecar: privileged, as UID/GID 1000,
// with /dev/fuse. A non-root fusermount3 needs /etc/mtab and a passwd entry for that UID.
const smokeRepositoriesCatalogMount = async () => {
  if (!existsSync("/dev/fuse")) return console.warn("adm-repositories smoke: SKIPPED the catalog mount check, no /dev/fuse on this host");
  const name = `adm-repositories-smoke-${process.pid}`;
  const serve = "printf '{\"repositories\":[{\"owner\":\"smoke\",\"name\":\"repo\",\"remote\":\"https://github.com/smoke/repo.git\",\"ref\":\"refs/heads/main\"}]}' > /tmp/catalog.json && mkdir -p /tmp/catalog && exec /usr/local/bin/adm-repositories serve --catalog /tmp/catalog.json --state /tmp/state --git-root /tmp/git --views /tmp/views --mount /tmp/catalog --uid 1000 --gid 1000 --artifact-fs /usr/local/bin/artifact-fs";
  const container = spawn("docker", ["run", "--rm", "--name", name, "--privileged", "--user", "1000:1000", "--device", "/dev/fuse", "--entrypoint", "/bin/sh", image, "-ec", serve]);
  let output = "";
  try {
    await new Promise((resolve, reject) => {
      const read = (chunk) => {
        output += chunk;
        if (output.includes("repository catalog ready")) resolve();
      };
      container.stdout.on("data", read);
      container.stderr.on("data", read);
      container.on("exit", (code) => reject(new Error(`adm-repositories serve exited with ${code} before mounting the catalog:\n${output}`)));
    });
    const { stdout } = await execute("docker", ["exec", name, "ls", "/tmp/catalog/smoke"]);
    if (stdout.trim() !== "repo") throw new Error(`catalog mount lists ${JSON.stringify(stdout)}, expected smoke/repo`);
  } finally {
    await execute("docker", ["rm", "-f", name]).catch(() => {});
  }
};

// Docker adds /etc/mtab when it creates a container but containerd (k3s) does not, so check the image's own layers.
const smokeImageShipsMtab = async () => {
  const directory = await mkdtemp(join(tmpdir(), "adm-image-layers-"));
  try {
    await execute("sh", ["-ec", 'docker save "$1" | tar -x -C "$2"', "sh", image, directory]);
    const [{ Layers }] = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    for (const layer of Layers) {
      const { stdout } = await execute("tar", ["-tf", join(directory, layer)], { maxBuffer: 64 * 1024 * 1024 });
      if (stdout.split("\n").includes("etc/mtab")) return;
    }
    throw new Error(`${image} has no /etc/mtab; fusermount3 cannot mount the catalog under containerd`);
  } finally {
    await rm(directory, { recursive: true });
  }
};

// Run as the workspace Pod does (src/workspaces.rs workspace_security_context): UID 1000, all
// capabilities dropped but these. Without AUDIT_WRITE sudo prints "unable to send audit message".
const workspaceCapabilities = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID", "AUDIT_WRITE"];
const smokeWorkspaceShellLocaleAndSudo = async () => {
  const { stdout, stderr } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--cap-drop", "ALL", ...workspaceCapabilities.flatMap((capability) => ["--cap-add", capability]), "--security-opt", "no-new-privileges:false", "--entrypoint", "/bin/sh", image, "-ec", "locale charmap && sudo -n true"]);
  if (stdout.trim() !== "UTF-8") throw new Error(`workspace shells use charmap ${JSON.stringify(stdout.trim())}, expected UTF-8`);
  if (stderr !== "") throw new Error(`sudo printed warnings in a workspace container: ${stderr}`);
};

// Coding workspaces drive their Docker engine Pod through DOCKER_HOST, a socket on the work
// volume; here the host daemon's socket stands in for it. The CLI runs as UID 1000.
const smokeDockerCliDrivesTheEngine = async () => {
  const socket = "/var/run/docker.sock";
  if (!existsSync(socket)) return console.warn("adm-code smoke: SKIPPED the Docker CLI check, no Docker socket on this host");
  const { stdout } = await execute("docker", ["run", "--rm", "--user", `1000:${(await execute("stat", ["-c", "%g", socket])).stdout.trim()}`, "--mount", `type=bind,src=${socket},dst=/workspace/.adm/docker/docker.sock`, "-e", "DOCKER_HOST=unix:///workspace/.adm/docker/docker.sock", "--entrypoint", "/bin/sh", image, "-ec", "docker version --format 'server {{.Server.Version}}' && docker compose version && docker buildx version"]);
  for (const expected of [/^server \d/m, /Docker Compose version v\d/, /github.com\/docker\/buildx v0/]) if (!expected.test(stdout)) throw new Error(`Docker CLI as UID 1000 printed ${JSON.stringify(stdout)}, expected ${expected}`);
};

// The engine stores image layers under /workspace/.adm/docker with its rootless subordinate
// UIDs; the initializer runs on every Pod start and must not reset their ownership.
const smokeInitLeavesDockerDataAlone = async () => {
  const volume = `adm-code-init-${process.pid}`;
  const onVolume = (user, script) => execute("docker", ["run", "--rm", "--network", "none", "--user", user, "--mount", `type=volume,src=${volume},dst=/workspace`, "--entrypoint", "/bin/sh", image, "-ec", script]);
  await execute("docker", ["volume", "create", volume]);
  try {
    await onVolume("0", "mkdir -p /workspace/.adm/docker/data/layer /workspace/project && touch /workspace/.adm/docker/data/layer/file /workspace/project/file && chown 1000:1000 /workspace/.adm/docker && chown -R 2070:2070 /workspace/.adm/docker/data && chown 5000:5000 /workspace/project/file");
    await onVolume("0", "/usr/local/bin/adm-init-workspace plain");
    const { stdout } = await onVolume("0", "stat -c '%n %u:%g' /workspace/.adm/docker /workspace/.adm/docker/data/layer/file /workspace/project/file");
    const expected = "/workspace/.adm/docker 1000:1000\n/workspace/.adm/docker/data/layer/file 2070:2070\n/workspace/project/file 1000:1000\n";
    if (stdout !== expected) throw new Error(`after adm-init-workspace:\n${stdout}expected:\n${expected}`);
  } finally {
    await execute("docker", ["volume", "rm", "-f", volume]).catch(() => {});
  }
};

// `adm claude` (TASK-90) runs Claude Code under tmux as UID 1000, not as the root that installed it.
const smokeClaudeCodeRunsAsTheWorkspaceUser = async () => {
  const { stdout } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", "claude --version && tmux -V && test -x /usr/local/bin/adm-claude && test -x /usr/local/bin/adm-claude-mcp && test -x /usr/local/bin/adm-claude-credentials"]);
  if (!/\(Claude Code\)/.test(stdout)) throw new Error(`claude --version as UID 1000 printed ${JSON.stringify(stdout)}`);
  if (!/^tmux \d/m.test(stdout)) throw new Error(`tmux -V printed ${JSON.stringify(stdout)}`);
};

// Google's Antigravity CLI (ADM-392) runs as UID 1000 in coding images, at the pinned version, with auto-updates off.
const smokeAgyRunsAsTheWorkspaceUser = async () => {
  const dockerfile = await readFile(new URL("./Dockerfile", import.meta.url), "utf8");
  const pinned = /^ARG AGY_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
  if (!pinned) throw new Error("image/Dockerfile has no ARG AGY_VERSION");
  const { stdout } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", 'test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true && test -x /usr/local/bin/adm-agy-screen && command -v tmux >/dev/null && agy --version']);
  if (stdout.trim() !== pinned) throw new Error(`agy --version as UID 1000 printed ${JSON.stringify(stdout)}, expected ${JSON.stringify(pinned)}`);
};

// The session outlives its client and comes back on the next container start
// (kill-server stands in for the Pod restart; /workspace is the kept volume).
const smokeClaudeSessionSurvivesDetachAndRestart = async () => {
  const directory = await mkdtemp(join(tmpdir(), "adm-claude-smoke-"));
  try {
    await writeFile(join(directory, "workspace.json"), JSON.stringify({ id: "smoke", name: "claude-smoke", cwd: "/workspace", repositories: true }));
    await chmod(join(directory, "workspace.json"), 0o644);
    // A lifecycle with no connectors and a shared Claude login (`adm login claude`).
    await writeFile(join(directory, "lifecycle.mjs"), `
      import { createServer } from "node:http";
      createServer((request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.url === "/v1/runtime/claude/credentials")
          return response.end(JSON.stringify({ accessToken: "smoke-access", expiresAt: Date.now() + 3600000, scopes: ["user:inference", "user:sessions:claude_code"], subscriptionType: "max", oauthAccount: { accountUuid: "smoke-account", organizationUuid: "smoke-organization" } }));
        if (request.url === "/v1/runtime/infisical/token") {
          response.statusCode = 409;
          return response.end(JSON.stringify({ error: { code: "INFISICAL_NOT_CONFIGURED", message: "not logged in" } }));
        }
        response.end("[]");
      }).listen(7433, "127.0.0.1");
    `);
    await chmod(join(directory, "lifecycle.mjs"), 0o644);
    const script = [
      "(node /run/adm-smoke/lifecycle.mjs &)",
      "echo identity > /tmp/identity",
      "export ADM_LIFECYCLE_URL=http://127.0.0.1:7433 ADM_LIFECYCLE_TOKEN_FILE=/tmp/identity",
      "i=0; until node -e 'fetch(\"http://127.0.0.1:7433\").catch(() => process.exit(1))'; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done",
      "adm-claude boot",
      "! tmux has-session -t =claude 2>/dev/null",
      "adm-claude start",
      "test -f /workspace/.adm/claude/enabled",
      `test "$(cat /workspace/.adm/claude/mcp.json | tr -d ' \\n')" = '{"mcpServers":{"browser":{"type":"stdio","command":"adm-browser-mcp","args":["/workspace/.adm/claude/browser"]}}}'`,
      // Signed in from the installation login before Claude starts, without a refresh token.
      `node -e 'const c = require("/workspace/.adm/claude/config/.credentials.json").claudeAiOauth; if (c.accessToken !== "smoke-access" || c.refreshToken !== null) process.exit(1)'`,
      `node -e 'if (require("/workspace/.adm/claude/config/.claude.json").oauthAccount.organizationUuid !== "smoke-organization") process.exit(1)'`,
      "tmux has-session -t claude-credentials",
      // Between refreshes the session holds only a shell and sleep (~2 MB),
      // never a resident Node (~65 MB), and logs each write.
      "i=0; until [ \"$(grep -c claude_credentials_written /workspace/.adm/claude/credentials.log)\" = 1 ] && pgrep -x sleep >/dev/null; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done",
      "pgrep -f 'adm-claude credentials-loop' >/dev/null",
      "! pgrep -f adm-claude-credentials >/dev/null",
      // Claude replaces tmux's exec of it straight away; wait for it to draw.
      "i=0; until tmux capture-pane -p -t claude | grep -q .; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done",
      'test "$(tmux display-message -p -t claude "#{pane_current_command}")" = claude',
      // adm-claude run execs claude with the config dir and the diet.
      'tr "\\0" "\\n" < /proc/$(tmux display-message -p -t claude "#{pane_pid}")/environ | grep -qx CLAUDE_CONFIG_DIR=/workspace/.adm/claude/config',
      // With /repos, Claude is told ignored files are wiped with the Pod (TASK-81).
      "tr '\\0' '\\n' < /proc/$(tmux display-message -p -t claude '#{pane_pid}')/cmdline | grep -q 'deleted whenever this workspace'",
      "adm-claude start",
      'test "$(tmux list-sessions | wc -l)" = 2',
      "tmux kill-server",
      "adm-claude boot",
      "tmux has-session -t =claude",
      "tmux has-session -t claude-credentials",
    ].join(" && ");
    await execute("docker", ["run", "--rm", "--user", "1000:1000", "--tmpfs", "/workspace:uid=1000,gid=1000", "-v", `${join(directory, "workspace.json")}:/run/adm/workspace.json:ro`, "-v", `${join(directory, "lifecycle.mjs")}:/run/adm-smoke/lifecycle.mjs:ro`, "--entrypoint", "/bin/sh", image, "-ec", script]);
  } finally {
    await rm(directory, { recursive: true });
  }
};

// A bot's Claude Code agent (TASK-141/142) against the Claude the image pins:
// the same test the host runs, on the image's claude, tmux and adm-claude.
// It fails if this Claude version changes the session record or transcript
// the runner reads, or shows a screen at an unattended start.
const smokeClaudeAgentOnThePinnedClaude = async () => {
  // The test also loads the runner's driver, packages/runner/src/claude-agent.ts.
  const checkout = new URL("..", import.meta.url).pathname;
  const { stdout } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "-v", `${checkout}:/run/adm-smoke/repo:ro`, "--entrypoint", "/bin/sh", image, "-ec", "cd /tmp && ADM_REQUIRE_CLAUDE=1 node --test /run/adm-smoke/repo/image/claude-agent.test.mjs"], { maxBuffer: 16 * 1024 * 1024 }).catch((error) => {
    throw new Error(`claude-agent.test.mjs on the image's Claude failed:\n${error.stdout}\n${error.stderr}`);
  });
  if (!/ℹ pass [1-9]/.test(stdout) || !/ℹ skipped 0/.test(stdout)) throw new Error(`claude-agent.test.mjs did not run on the image's Claude:\n${stdout}`);
};

// fnm keeps the Node versions a project asks for on the work volume, so they survive a Pod
// restart (a second container on the same volume stands in for it). Interactive zsh switches to
// a repo's .node-version on cd. Non-interactive shells, like the runner, always use the image's
// Node, and so do interactive ones until a version is installed (fnm then defaults to the first).
const smokeFnmSwitchesNodePerProject = async () => {
  const volume = `adm-fnm-${process.pid}`;
  const onVolume = async (script) => (await execute("docker", ["run", "--rm", "--user", "1000:1000", "--mount", `type=volume,src=${volume},dst=/workspace`, "--entrypoint", "/bin/sh", image, "-ec", script], { maxBuffer: 1024 * 1024 })).stdout.trim();
  await execute("docker", ["volume", "create", volume]);
  try {
    await execute("docker", ["run", "--rm", "--mount", `type=volume,src=${volume},dst=/workspace`, "--entrypoint", "/usr/local/bin/adm-init-workspace", image, "plain"]);
    const own = `v${await onVolume('echo "$ADM_NODE_VERSION"')}`;
    const fresh = await onVolume("zsh -ic 'node --version' 2>/dev/null");
    await onVolume("mkdir -p /workspace/project && echo 22 > /workspace/project/.node-version && fnm install 22 >/dev/null 2>&1");
    const [startedIn, cdInto, nonInteractive, claude] = (await onVolume([
      "cd /workspace/project && zsh -ic 'node --version' 2>/dev/null",
      "zsh -ic 'cd /workspace/project && node --version' 2>/dev/null",
      "cd /workspace/project && node --version",
      "cd /workspace/project && zsh -ic 'claude --version' 2>/dev/null | grep -c 'Claude Code'",
    ].join(" && "))).split("\n");
    if (fresh !== own || nonInteractive !== own || !/^v22\./.test(startedIn) || !/^v22\./.test(cdInto) || claude !== "1")
      throw new Error(`fnm: before any install ${fresh}, started in project ${startedIn}, cd into project ${cdInto}, non-interactive ${nonInteractive}, claude ${claude}; image Node ${own}`);
  } finally {
    await execute("docker", ["volume", "rm", "-f", volume]).catch(() => {});
  }
};

// TASK-205/206: agent shells (Pi's bash tool, Claude's Bash, `adm exec`, `adm shell -- CMD`) are
// non-interactive and get only the container's environment. Installers read an exported $SHELL,
// and tools installed into ~/.local/bin (on the work volume) must run by name. ~/.local/bin comes
// after /usr/local/bin, so ADM's own helpers there (node, gh, adm-*) are never shadowed.
const smokeAgentShellEnvironment = async (pathPrefix = "") => {
  const path = `${pathPrefix}/usr/local/sbin:/usr/local/bin:/home/node/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
  // Pi's bash tool runs through pi-durable's NodeExecutionEnv with the runner's environment.
  const piBashTool = `
    const { NodeExecutionEnv } = await import("/opt/adm/node_modules/@earendil-works/pi-durable/dist/env/node.js");
    const env = new NodeExecutionEnv({ cwd: "/tmp" });
    let output = "";
    const result = await env.exec("sh -c 'echo pi=$SHELL,$USER,$LOGNAME' && adm-smoke-tool", { onOutput: (text) => { output += text; } }, {});
    await env.cleanup({});
    if (!result.ok || result.value.exitCode !== 0) throw new Error(JSON.stringify({ result, output }));
    process.stdout.write(output);
  `;
  const script = [
    'mkdir -p "$HOME/.local/bin"',
    `printf '#!/bin/sh\\necho tool=ran\\n' > "$HOME/.local/bin/adm-smoke-tool"`,
    `printf '#!/bin/sh\\necho shadowed\\n' > "$HOME/.local/bin/node"`,
    'chmod +x "$HOME/.local/bin/adm-smoke-tool" "$HOME/.local/bin/node"',
    `sh -c 'echo sh=$SHELL,$USER,$LOGNAME'`,
    `bash -c 'echo bash=$SHELL,$USER,$LOGNAME'`,
    'echo path=$PATH',
    "sh -c adm-smoke-tool && bash -c adm-smoke-tool && zsh -c adm-smoke-tool",
    "echo node=$(command -v node)",
    // Interactive zsh (zsh-identity.zsh) must not add ~/.local/bin a second time.
    `zsh -ic 'echo $PATH' 2>/dev/null | tr : '\\n' | grep -cx /home/node/.local/bin | sed 's/^/interactive-local-bin=/'`,
    `node --input-type=module -e "${piBashTool.replaceAll('"', '\\"').replaceAll("$", "\\$")}"`,
  ].join(" && ");
  const { stdout } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", script], { maxBuffer: 1024 * 1024 });
  const expected = ["sh=/usr/bin/zsh,node,node", "bash=/usr/bin/zsh,node,node", `path=${path}`, "tool=ran", "tool=ran", "tool=ran", "node=/usr/local/bin/node", "interactive-local-bin=1", "pi=/usr/bin/zsh,node,node", "tool=ran"].join("\n");
  if (stdout.trim() !== expected) throw new Error(`agent shell environment:\n${stdout}expected:\n${expected}`);
};

// adm takes the names in src/timezones.txt (ADM-153). For one this image doesn't have, glibc
// would silently use UTC, so each must be a zone file here.
const smokeHasEveryTimezoneAdmTakes = async () => {
  const zones = (await readFile(new URL("../src/timezones.txt", import.meta.url), "utf8")).trim().split("\n");
  const script = `
    const { readFileSync } = require("node:fs");
    const isZone = (name) => { try { return readFileSync("/usr/share/zoneinfo/" + name).subarray(0, 4).toString() === "TZif"; } catch { return false; } };
    console.log(JSON.stringify(process.argv.slice(1).filter((name) => !isZone(name))));`;
  const { stdout } = await execute("docker", ["run", "--rm", "--entrypoint", "node", image, "-e", script, ...zones]);
  if (zones.length < 500 || stdout.trim() !== "[]") throw new Error(`of the ${zones.length} timezones adm takes, this image lacks ${stdout}`);
};

// `adm shell` (TASK-106) runs this tool as UID 1000 for every interactive shell; without
// it or dtach the client tells the user to run `adm update-workspace`.
const smokeShellSessionTool = async () => {
  const { stdout } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", "command -v dtach >/dev/null && adm-shell-session list"]);
  if (stdout.trim() !== "No live shell sessions.") throw new Error(`adm-shell-session list printed ${JSON.stringify(stdout)}`);
};

// The installed hook (TASK-138): the image's own zshenv, bash.bashrc and BASH_ENV give every new
// shell a fresh INFISICAL_TOKEN from a stand-in lifecycle, and stay silent when not logged in.
const smokeInfisicalTokenInEveryShell = async () => {
  const lifecycle = `require("node:http").createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (process.env.SMOKE_INFISICAL === "off") { response.statusCode = 409; return response.end(JSON.stringify({ error: { code: "INFISICAL_NOT_CONFIGURED", message: "off" } })); }
    response.end(JSON.stringify({ token: "smoke-infisical-" + String(request.headers.authorization).slice(7), expiresAt: "2099-01-01T00:00:00Z" }));
  }).listen(7433, "127.0.0.1")`;
  const script = (mode) => [
    `(SMOKE_INFISICAL=${mode} node -e '${lifecycle}' &)`,
    "echo identity > /tmp/identity",
    "export ADM_LIFECYCLE_URL=http://127.0.0.1:7433 ADM_LIFECYCLE_TOKEN_FILE=/tmp/identity",
    "i=0; until node -e 'fetch(\"http://127.0.0.1:7433\").catch(() => process.exit(1))'; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done",
    "zsh -c 'echo zsh=$INFISICAL_TOKEN'",
    "zsh -i -c 'echo zsh-i=$INFISICAL_TOKEN'",
    "bash -c 'echo bash=$INFISICAL_TOKEN'",
    "bash -i -c 'echo bash-i=$INFISICAL_TOKEN' 2>/dev/null",
  ].join("\n");
  const on = await execute("docker", ["run", "--rm", "--user", "1000:1000", "-e", "HOME=/tmp", "--entrypoint", "/bin/sh", image, "-ec", script("on")]);
  const expected = ["zsh", "zsh-i", "bash", "bash-i"].map((shell) => `${shell}=smoke-infisical-identity`).join("\n");
  if (on.stdout.trim() !== expected || on.stderr !== "") throw new Error(`shells saw ${JSON.stringify(on.stdout)} (stderr ${JSON.stringify(on.stderr)}), expected ${JSON.stringify(expected)}`);
  const off = await execute("docker", ["run", "--rm", "--user", "1000:1000", "-e", "HOME=/tmp", "--entrypoint", "/bin/sh", image, "-ec", script("off")]);
  if (off.stdout.trim() !== "zsh=\nzsh-i=\nbash=\nbash-i=" || off.stderr !== "") throw new Error(`not logged in, shells printed ${JSON.stringify(off)}`);
};

// The image's own infisical (ADM-271) reads a project's secrets from a new shell with nothing
// installed or logged in first. One stand-in server is both the lifecycle and Infisical's API.
const smokeInfisicalRunReadsSecrets = async () => {
  const servers = `require("node:http").createServer((request, response) => {
    const reply = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.url === "/v1/runtime/infisical/token") return reply(200, { token: "smoke-infisical", expiresAt: "2099-01-01T00:00:00Z" });
    if (!request.url.startsWith("/api/v4/secrets")) return reply(404, { message: "Not Found" });
    if (request.headers.authorization !== "Bearer smoke-infisical") return reply(401, { message: "Token invalid" });
    reply(200, { secrets: [{ _id: "1", version: 1, workspace: "P", type: "shared", environment: "dev", secretKey: "SMOKE", secretValue: "from-infisical", secretComment: "", secretPath: "/", tags: [] }], imports: [] });
  }).listen(7433, "127.0.0.1")`;
  const script = [
    `(node -e '${servers}' &)`,
    "echo identity > /tmp/identity",
    "export ADM_LIFECYCLE_URL=http://127.0.0.1:7433 ADM_LIFECYCLE_TOKEN_FILE=/tmp/identity",
    "i=0; until node -e 'fetch(\"http://127.0.0.1:7433\").catch(() => process.exit(1))'; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done",
    ...["bash", "zsh"].map((shell) => `${shell} -c 'infisical run --domain http://127.0.0.1:7433 --projectId P --env dev -- printenv SMOKE'`),
  ].join("\n");
  const { stdout, stderr } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "-e", "HOME=/tmp", "--entrypoint", "/bin/sh", image, "-ec", script]);
  if (stdout !== "from-infisical\nfrom-infisical\n") throw new Error(`infisical run printed ${JSON.stringify(stdout)} (stderr ${JSON.stringify(stderr)}), expected the secret from bash and zsh`);
};

// The bundled Playwright MCP, as Pi and Claude start it (image/adm-browser-mcp): over stdio as
// UID 1000 with the Pod's dropped capabilities, driving system chromium to a data: page.
const smokeBrowserMcp = async () => {
  const script = `
    import { McpClient, StdioTransport, toLlmContent } from "/opt/adm/node_modules/@earendil-works/pi-mcp/dist/index.js";
    const client = new McpClient({ name: "smoke", version: "1" });
    await client.connect(new StdioTransport({ command: "/usr/local/bin/adm-browser-mcp", args: ["/tmp/browser"] }));
    const names = (await client.listTools()).map((tool) => tool.name);
    if (!names.includes("browser_navigate")) throw new Error("no browser_navigate in " + names);
    const result = await client.callTool("browser_navigate", { url: "data:text/html,<title>adm-smoke-title</title>" });
    const text = toLlmContent(result);
    if (!JSON.stringify(text).includes("adm-smoke-title")) throw new Error("navigate returned " + JSON.stringify(text));
    // Sites see a desktop Chrome, not a headless bot (image/browser-human.test.mjs), with the image's chromium.
    // A loopback page: a secure context, as real sites are (a data: page has no navigator.deviceMemory).
    const { createServer } = await import("node:http");
    const site = createServer((request, response) => response.writeHead(200, { "content-type": "text/html" }).end("<title>human</title>"));
    await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
    await client.callTool("browser_navigate", { url: "http://127.0.0.1:" + site.address().port + "/" });
    const page = JSON.stringify(toLlmContent(await client.callTool("browser_evaluate", { function: "() => [navigator.userAgent, navigator.deviceMemory > 0, outerHeight > innerHeight, screen.width].join('|')" })));
    await client.close();
    site.close();
    if (page.includes("Headless") || !page.includes(".0.0.0 Safari") || !page.includes("|true|true|1920")) throw new Error("the browser looks headless: " + page);
  `;
  await execute("docker", ["run", "--rm", "--user", "1000:1000", "--cap-drop", "ALL", ...workspaceCapabilities.flatMap((capability) => ["--cap-add", capability]), "-e", "HOME=/tmp", "--entrypoint", "node", image, "--input-type=module", "-e", script], { maxBuffer: 1024 * 1024 });
};

// adm-dev (a coding workspace for working on ADM itself) builds Rust and Go as UID 1000, with the
// cargo registry and Go module caches on the work volume so a restarted Pod does not refetch them.
const smokeDevToolchainsBuildOnTheVolume = async () => {
  const volume = `adm-dev-${process.pid}`;
  const onVolume = (user, script) => execute("docker", ["run", "--rm", "--user", user, "--mount", `type=volume,src=${volume},dst=/workspace`, "--mount", `type=volume,src=${volume}-node,dst=/var/lib/adm-node-cache`, "--entrypoint", "/bin/sh", image, "-ec", script], { maxBuffer: 4 * 1024 * 1024 });
  await execute("docker", ["volume", "create", volume]);
  try {
    await onVolume("0", "/usr/local/bin/adm-init-workspace plain");
    await onVolume("1000:1000", [
      // What adm-dev-entrypoint does before the runner starts (TASK-176).
      "/usr/local/bin/adm-node-cache-links",
      'test "$(readlink "$CARGO_HOME/registry")" = /var/lib/adm-node-cache/cargo/registry && test "$(readlink "$CARGO_HOME/git")" = /var/lib/adm-node-cache/cargo/git',
      "cargo clippy --version >/dev/null && cargo fmt --version >/dev/null && kubectl version --client >/dev/null",
      "cd /workspace && cargo new -q hello && cd hello && cargo build -q && ./target/debug/hello | grep -q 'Hello, world!'",
      "mkdir /workspace/gohello && cd /workspace/gohello && go mod init example.com/gohello >/dev/null 2>&1 && printf 'package main\\nfunc main() { println(\"go ok\") }\\n' > main.go && go build && ./gohello 2>&1 | grep -q 'go ok'",
      // TASK-87: installed tools stay on the work volume. TASK-176: Go's caches are in the node's
      // shared cache folder; CARGO_HOME is on scratch, its registry linked to the shared folder.
      'test "$(go env GOPATH)" = /workspace/.adm/go && test "$CARGO_INSTALL_ROOT" = /workspace/.adm/cargo',
      'test "$(go env GOMODCACHE)" = /var/lib/adm-node-cache/go-mod && test "$(go env GOCACHE)" = /var/lib/adm-node-cache/go-build && test "$CARGO_HOME" = /var/lib/adm-scratch/cache/cargo',
      "test -d /var/lib/adm-node-cache/go-build && ! test -e /workspace/.adm/go/pkg/mod && ! test -e /workspace/.adm/cargo/registry",
      "cargo install -q --path /workspace/hello && test -x /workspace/.adm/cargo/bin/hello",
    ].join(" && "));
  } finally {
    await execute("docker", ["volume", "rm", "-f", volume, `${volume}-node`]).catch(() => {});
  }
};

// TASK-87: caches live on the Pod's scratch disk, so the replicated work volume keeps only
// files that can't be replaced. The directory is in the image too, owned by 1000, so tools still
// work where no scratch disk is mounted. Nothing in ~ points into scratch.
const smokeCachesGoToScratch = async () => {
  const user = (script) => execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", script], { maxBuffer: 4 * 1024 * 1024 });
  await user([
    'test "$XDG_CACHE_HOME" = /var/lib/adm-scratch/cache',
    'test "$(stat -c %u /var/lib/adm-scratch)" = 1000',
    // TASK-176: the language caches are in the node's shared cache folder.
    'test "$(npm config get cache)" = /var/lib/adm-node-cache/npm',
    'test "$GOCACHE" = /var/lib/adm-node-cache/go-build && test "$GOMODCACHE" = /var/lib/adm-node-cache/go-mod',
    'test "$(stat -c %u /var/lib/adm-node-cache)" = 1000',
    'test "$COREPACK_HOME" = /var/lib/adm-scratch/cache/corepack',
    'test "$FNM_DIR" = /workspace/.adm/fnm',
    '! find /home/node -type l -lname "/var/lib/adm-scratch*" | grep -q .',
  ].join(" && "));
  // A fresh scratch disk is an empty root-owned filesystem; the root init container hands it to 1000.
  const volume = `adm-scratch-${process.pid}`;
  await execute("docker", ["volume", "create", volume]);
  try {
    // TASK-176: so is the node's shared cache folder, which the kubelet creates as root (only its top folders).
    const { stdout } = await execute("docker", ["run", "--rm", "--network", "none", "--user", "0", "--mount", `type=volume,src=${volume},dst=/var/lib/adm-scratch,volume-nocopy`, "--mount", `type=volume,src=${volume}-node,dst=/var/lib/adm-node-cache,volume-nocopy`, "--entrypoint", "/bin/sh", image, "-ec", "test $(stat -c %u /var/lib/adm-scratch) = 0 && test $(stat -c %u /var/lib/adm-node-cache) = 0 && /usr/local/bin/adm-init-workspace repositories >/dev/null && stat -c '%n %u:%g' /var/lib/adm-scratch /var/lib/adm-scratch/cache /var/lib/adm-scratch/ignored /var/lib/adm-scratch/node-cache /var/lib/adm-node-cache /var/lib/adm-node-cache/go-build /var/lib/adm-node-cache/cargo/registry /var/lib/adm-node-cache/pnpm"]);
    const expected = ["/var/lib/adm-scratch", "/var/lib/adm-scratch/cache", "/var/lib/adm-scratch/ignored", "/var/lib/adm-scratch/node-cache", "/var/lib/adm-node-cache", "/var/lib/adm-node-cache/go-build", "/var/lib/adm-node-cache/cargo/registry", "/var/lib/adm-node-cache/pnpm"].map((path) => `${path} 1000:1000\n`).join("");
    if (stdout !== expected) throw new Error(`scratch after adm-init-workspace:\n${stdout}expected:\n${expected}`);
  } finally {
    await execute("docker", ["volume", "rm", "-f", volume, `${volume}-node`]).catch(() => {});
  }
  // pnpm must not guess: on a different filesystem from the project it puts .pnpm-store at that
  // filesystem's root (an agent's /workspace/.pnpm-store on homelab, 2026-12-04).
  // pnpm 11 and later read pnpm_config_*; pnpm 8-10 read ~/.config/pnpm/rc. npm must stay quiet:
  // npm_config_store_dir or store-dir in an npmrc made npm warn on every command (homelab, 2026-12-04).
  // ADM-106: the store is the node's, and packages are copied out of it, never linked.
  for (const version of ["9.15.0", "10.12.1", "11.29.1", ""]) {
    const pnpm = `COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm${version && "@" + version}`;
    await user(`cd /tmp && ${pnpm} store path | grep -q "^/var/lib/adm-node-cache/pnpm/" && test "$(${pnpm} config get package-import-method)" = copy`);
  }
  const { stderr } = await execute("docker", ["run", "--rm", "--user", "1000:1000", "--entrypoint", "/bin/sh", image, "-ec", "npm config get cache"]);
  if (stderr.includes("warn")) throw new Error(`npm warns about the image's configuration:\n${stderr}`);
};

// ADM-213: everything `npm run ci` needs is in the image, at CI's versions. With no network, so
// rustup and Go can't quietly fetch another toolchain for the checkout's rust-toolchain.toml and go.mod.
const smokeCiTools = async () => {
  const checkout = new URL("..", import.meta.url).pathname;
  await execute("docker", ["run", "--rm", "--network", "none", "--user", "1000:1000", "--mount", `type=bind,src=${checkout},dst=/checkout,readonly`, "--entrypoint", "/bin/sh", image, "-ec", [
    "for tool in cc chromium curl dtach gawk git jq mawk python3 tar tmux zsh; do command -v $tool >/dev/null || { echo \"no $tool\" >&2; exit 1; }; done",
    'test "$(readlink -f "$(command -v awk)")" = /usr/bin/mawk',
    "cd /checkout",
    'rust=$(sed -n \'s/^channel = "\\(.*\\)"$/\\1/p\' rust-toolchain.toml) && rustc --version | grep -qF "rustc $rust "',
    "cargo fmt --version >/dev/null && cargo clippy --version >/dev/null",
    'go=$(sed -n "s/^go //p" packages/repositories/go.mod) && go version | grep -qF "go$go " && test "$(cd packages/repositories && go env GOVERSION)" = "go$go"',
    "kubectl version --client | grep -q 'Client Version: v1\\.36\\.'",
    // There is no ARM build (ADM-318).
    'test "$(uname -m)" != x86_64 || test "$(dejavu version)" = "$(sed -n "s/^# Copied from .* (dejavu \\(.*\\))\\.$/\\1/p" scripts/dejavu)"',
  ].join("\n")], { maxBuffer: 1024 * 1024 });
};

// ADM-168: the Rust tests start a Kubernetes API server of their own, as the workspace's user.
const smokeKubernetesApiStarts = async () => {
  const kubectl = "kubectl --server https://127.0.0.1:6443 --insecure-skip-tls-verify --token smoke";
  await execute("docker", ["run", "--rm", "--init", "--network", "none", "--user", "1000:1000", "--entrypoint", "/bin/bash", image, "-ec", [
    'cd "$(mktemp -d)"',
    "openssl genrsa -out sa.key 2048 2>/dev/null",
    "echo smoke,smoke,smoke,system:masters > tokens.csv",
    "etcd --data-dir etcd --listen-peer-urls http://127.0.0.1:0 >etcd.log 2>&1 &",
    // It takes the address to advertise from the default route, and there is none here.
    "kube-apiserver --etcd-servers http://127.0.0.1:2379 --bind-address 127.0.0.1 --advertise-address 192.0.2.1 --cert-dir certs --token-auth-file tokens.csv --authorization-mode RBAC --service-account-issuer https://kubernetes.default.svc --service-account-key-file sa.key --service-account-signing-key-file sa.key --service-cluster-ip-range 10.0.0.0/24 >apiserver.log 2>&1 &",
    "for _ in $(seq 60); do",
    `  if ${kubectl} get --raw /readyz >/dev/null 2>&1; then ${kubectl} create namespace smoke; exit; fi`,
    "  sleep 1",
    "done",
    "tail -n 20 etcd.log apiserver.log >&2; exit 1",
  ].join("\n")], { maxBuffer: 1024 * 1024 });
};

if (role === "adm-dev") {
  await execute("docker", ["run", "--rm", image, "/usr/local/bin/adm-dev-entrypoint", "--check"]);
  await smokeCiTools();
  await smokeDevToolchainsBuildOnTheVolume();
  await smokeKubernetesApiStarts();
  await smokeAgentShellEnvironment("/workspace/.adm/cargo/bin:/workspace/.adm/go/bin:/usr/local/cargo/bin:/usr/local/go/bin:/opt/dejavu/bin:");
  await smokeHasEveryTimezoneAdmTakes();
  await smokeAgyRunsAsTheWorkspaceUser();
} else if (role === "adm-repositories") {
  await smokeImageShipsMtab();
  await run(["test -x /usr/local/bin/adm-repositories", "test -x /usr/local/bin/artifact-fs", "getent passwd 1000 >/dev/null", ...["sudo", "node", "chromium", "gh"].map(absent)].join(" && "));
  await smokeRepositoriesCatalogMount();
} else if (role === "adm-control") {
  await run(["test -x /usr/local/bin/adm", "test -x /usr/local/bin/kubectl", "test -f /opt/adm/provider-auth.mjs", "test -f /opt/adm/agy-gateway.mjs", "/usr/bin/gh auth login --help | grep -q -- --no-expiring", "AGY_CLI_DISABLE_AUTO_UPDATE=true /usr/local/bin/agy --version >/dev/null", "test -d /opt/adm/node_modules", absent("chromium"), absent("sudo")].join(" && "));
  // The external MCP (TASK-238) loads, refuses to start without its public URL,
  // and its Code Mode sandbox (QuickJS worker and wasm) runs in this image.
  await run([
    "test -f /opt/adm/external-mcp.mjs",
    "! node /opt/adm/external-mcp.mjs 2>/tmp/external-mcp.log",
    "grep -q 'adm external-mcp url https://HOST/mcp' /tmp/external-mcp.log",
    // No --input-type: the sandbox's worker inherits execArgv and refuses it.
    `cd /opt/adm && node -e 'import("@earendil-works/pi-codemode").then(async ({ CodemodeSandbox }) => { const s = new CodemodeSandbox({ memoryLimitBytes: 64 << 20 }); const r = await s.execute("return 6 * 7"); await s.close(); if (r.value !== 42) throw new Error(JSON.stringify(r)); })'`,
  ].join(" && "));
} else if (role === "adm-code") {
  await execute("docker", ["run", "--rm", image, "/usr/local/bin/adm-dev-entrypoint", "--check"]);
  // The fsmonitor hook ArtifactFS writes into each repository runs this path. It
  // starts ArtifactFS, and outside a main checkout has git check every file (ADM-255).
  await run([
    "/usr/local/bin/artifact-fs --help >/dev/null",
    "cd /tmp",
    `test "$(ARTIFACT_FS_ROOT=/workspace/.adm/repositories/a/b /usr/local/bin/artifact-fs fsmonitor-hook --name b 2 token | od -An -c | tr -d ' ')" = '/\\0/\\0'`,
  ].join(" && "));
  // The everyday build tools the node:bookworm base used to bring; npm needs python3, make and g++ for native modules.
  await run(["curl", "make", "gcc", "g++", "python3", "pkg-config", "ssh", "unzip", "xz", "bzip2", "file", "patch", "gpg"].map((command) => `command -v ${command} >/dev/null`).join(" && "));
  await smokeWorkspaceShellLocaleAndSudo();
  await smokeShellSessionTool();
  await smokeAgentShellEnvironment();
  await smokeHasEveryTimezoneAdmTakes();
  await smokeInfisicalTokenInEveryShell();
  await smokeInfisicalRunReadsSecrets();
  await smokeClaudeCodeRunsAsTheWorkspaceUser();
  await smokeAgyRunsAsTheWorkspaceUser();
  await smokeClaudeSessionSurvivesDetachAndRestart();
  await smokeClaudeAgentOnThePinnedClaude();
  await smokeBrowserMcp();
  await smokeFnmSwitchesNodePerProject();
  await smokeDockerCliDrivesTheEngine();
  await smokeInitLeavesDockerDataAlone();
  await smokeCachesGoToScratch();
} else if (role === "adm-bot") {
  await run(["test -x /usr/local/bin/adm-dev-entrypoint", 'test "$(locale charmap)" = UTF-8', "! command -v gh >/dev/null 2>&1", "! command -v chromium >/dev/null 2>&1", "! test -e /opt/adm/node_modules/@playwright/mcp", absent("agy"), "test -x /usr/bin/zsh", "test -f /opt/adm/runner.mjs", "test -f /opt/adm/browser-bridge.mjs", 'test "$(node --version)" = "v$ADM_NODE_VERSION"', "fnm --version >/dev/null", "claude --version >/dev/null", "command -v tmux >/dev/null", "curl --version >/dev/null", "test -x /usr/local/bin/adm-claude", "! command -v adm-browser-mcp >/dev/null 2>&1", `printf '%s' '{"id":"b","name":"b","role":"bot","environment":"pod","localRoot":"/workspace"}' > /tmp/bot.json && printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | ADM_WORKSPACE_CONFIG=/tmp/bot.json ADM_LIFECYCLE_URL=http://127.0.0.1:1 node /opt/adm/bot-mcp.mjs | grep -q promptAgent`, `printf '%s' '{"id":"b","name":"b","role":"bot","environment":"pod","localRoot":"/workspace","browserUrl":"http://browser:8931/mcp"}' > /tmp/bot-browser.json && printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | ADM_WORKSPACE_CONFIG=/tmp/bot-browser.json node /opt/adm/browser-bridge.mjs | grep -q browser_snapshot`].join(" && "));
  await smokeAgentShellEnvironment();
  await smokeHasEveryTimezoneAdmTakes();
  await smokeCachesGoToScratch();
} else {
  await execute("docker", ["run", "--rm", image, "/usr/local/bin/adm-dev-entrypoint", "--check", "bot"]);
}
console.log(`${role} image smoke passed: ${image}`);
