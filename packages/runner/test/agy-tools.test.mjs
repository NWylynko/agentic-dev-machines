// ADM-393 piece 4: an agy coding agent gets ADM's tools and guidance:
// 1. MCP connectors via ADM's loopback proxy (no credentials in agy's config,
//    env, or workspace files)
// 2. messageManager for managed agents (with requestId dedup on retry)
// 3. Built-in browser (adm-browser-mcp)
// 4. Guidance: shared AGENTS.md + storage/Docker/ignored/browser/manager notes
//    + dynamic disk-full, Docker reset, and connectors notes, outside the repo
// 5. Hidden tools stay hidden and refused
// 6. Cut-off turn carries on once (capped, never in a loop, not after abort)
// 7. Non-blocking startup with a saved conversation (reports "starting")
import "./host-environment.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { watch } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_RESUME_LIMIT,
  CLAUDE_RESUME_PROMPT,
} from "../src/claude-resume.ts";
import { IGNORED_FILES_NOTE } from "../src/ignored-files.ts";
import { MANAGED_AGENT_NOTE } from "../src/manager-messages.ts";
import { createProviderAuthAuthority } from "../src/provider-auth-authority.ts";
import { sharedAgentsFileBlock } from "../src/resources.ts";
import {
  WORKSPACE_DOCKER_STORAGE_NOTE,
  WORKSPACE_STORAGE_NOTE,
} from "../src/workspace-storage.ts";
import { signInConnector, startMcpOAuthServer } from "./mcp-oauth-fixture.ts";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

const fakeAgy = fileURLToPath(new URL("./fake-agy.mjs", import.meta.url));
await chmod(fakeAgy, 0o755);

async function waitForFile(dir, check, timeoutMs = 10_000) {
  const initial = await check();
  if (initial) return initial;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (fn) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher.close();
      fn();
    };
    const inspect = () => {
      Promise.resolve(check()).then(
        (value) => {
          if (value) finish(() => resolve(value));
        },
        (error) => finish(() => reject(error)),
      );
    };
    const watcher = watch(dir, inspect);
    const timer = setTimeout(
      () => finish(() => reject(new Error(`Timed out after ${timeoutMs} ms`))),
      timeoutMs,
    );
    inspect();
  });
}

async function readLog(store) {
  const text = await readFile(join(store, "log.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .slice(0, -1) // a line still being written has no newline yet
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

async function filesUnder(directory) {
  const contents = [];
  for (const entry of await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isFile()) {
      contents.push({
        path: join(entry.parentPath, entry.name),
        text: await readFile(join(entry.parentPath, entry.name), "latin1"),
      });
    }
  }
  return contents;
}

/** Register and sign in a connector in the real provider-auth authority. */
async function addAndSignInConnector(authorityUrl, oauthServer, name) {
  const added = await fetch(`${authorityUrl}/v1/connectors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, url: oauthServer.url }),
  });
  assert.equal(added.status, 201, await added.clone().text());
  await signInConnector(authorityUrl, oauthServer, name);
}

test(
  "1, 3, 5: MCP connectors via proxy with no leaked credentials, hidden tools filtered and refused, and built-in browser",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-mcp-"));
    const store = join(dir, "fake-store");
    const repo = join(dir, "repo");
    await mkdir(store, { recursive: true });
    await mkdir(repo, { recursive: true });

    const oauth = await startMcpOAuthServer({ extraTools: ["delete_issue"] });
    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    await addAndSignInConnector(authorityUrl, oauth, "tracker");

    // Learn the exact OAuth credentials issued so we can prove none of them
    // ever reach agy, its mcpServers, its env, or workspace files.
    const secrets = [
      ...oauth.issuedTokens,
      ...oauth.accessTokens.keys(),
      ...oauth.refreshTokens.keys(),
    ].filter((v) => typeof v === "string" && v.length > 0);
    assert.ok(secrets.length >= 2, "OAuth server must have issued tokens");

    const lifecycle = await startPodLifecycle({ authorityUrl });
    const agyState = join(dir, "agy-state");
    const runner = await startPodRunner(dir, lifecycle, {
      id: "agy-mcp-1",
      name: "agy-mcp",
      role: "coding",
      harness: "agy",
      cwd: repo,
      hiddenTools: ["tracker:delete_issue"],
      env: {
        ADM_AGY_BIN: fakeAgy,
        FAKE_AGY_STORE: store,
        ADM_AGY_STATE: agyState,
        ADM_BROWSER_MCP: "/custom/adm-browser-mcp",
        ADM_CONNECTOR_CHECK_INTERVAL_MS: "0",
      },
    });
    t.after(async () => {
      await runner.stop();
      await lifecycle.close();
      await authority.close();
      await oauth.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    // Item 5: hidden tool `tracker:delete_issue` is filtered out of tools/list.
    const listRes = await runner.request("/input", "POST", {
      message: "mcp-list:tracker",
      requestId: "req-list",
      waitMs: 10_000,
    });
    assert.equal(listRes.status, 200, JSON.stringify(listRes.body));
    assert.equal(
      listRes.body.turn.status,
      "completed",
      JSON.stringify(listRes.body),
    );
    const listed = JSON.parse(listRes.body.turn.reply);
    assert.ok(Array.isArray(listed.tools), JSON.stringify(listed));
    const toolNames = listed.tools.map((tool) => tool.name);
    assert.ok(
      !toolNames.includes("delete_issue"),
      `hidden tool tracker:delete_issue must not be listed: ${JSON.stringify(toolNames)}`,
    );
    assert.ok(
      toolNames.includes("lookup"),
      `non-hidden tool lookup must still be listed: ${JSON.stringify(toolNames)}`,
    );

    // Item 5: calling the hidden tool directly is refused without hitting upstream.
    const callsBeforeHidden = oauth.events.filter(
      (e) => e.type === "call",
    ).length;
    const hiddenCall = await runner.request("/input", "POST", {
      message: "mcp-call:tracker:delete_issue:{}",
      requestId: "req-hidden",
      waitMs: 10_000,
    });
    assert.equal(hiddenCall.status, 200);
    const hiddenReply = JSON.parse(hiddenCall.body.turn.reply);
    assert.equal(hiddenReply.isError, true, JSON.stringify(hiddenReply));
    assert.match(hiddenReply.content[0].text, /hidden/i);
    assert.equal(
      oauth.events.filter((e) => e.type === "call").length,
      callsBeforeHidden,
      "hidden tool call must never reach the upstream MCP server",
    );

    // Item 1: calling a non-hidden tool succeeds through ADM's proxy.
    const callRes = await runner.request("/input", "POST", {
      message: 'mcp-call:tracker:lookup:{"query":"ADM-393"}',
      requestId: "req-call",
      waitMs: 10_000,
    });
    assert.equal(callRes.status, 200);
    const callReply = JSON.parse(callRes.body.turn.reply);
    assert.notEqual(callReply.isError, true, JSON.stringify(callReply));
    assert.match(callReply.content?.[0]?.text ?? "", /ADM-393/);

    // Check mcpServers given to agy: includes tracker (via loopback HTTP proxy,
    // no auth headers) and browser (stdio adm-browser-mcp with state/browser).
    const log = await readLog(store);
    const newRpc = log.find(
      (e) => e.event === "rpc" && e.method === "session/new",
    );
    assert.ok(newRpc, "session/new must be recorded");
    const servers = newRpc.params.mcpServers;
    assert.ok(Array.isArray(servers));

    const trackerServer = servers.find((s) => s.name === "tracker");
    assert.ok(trackerServer, "tracker connector must be in mcpServers");
    assert.equal(trackerServer.type, "http");
    assert.match(trackerServer.url, /^http:\/\/127\.0\.0\.1:\d+\//);
    assert.deepEqual(trackerServer.headers, []);

    // Item 3: built-in browser server matches adm-browser-mcp.
    const browserServer = servers.find((s) => s.name === "browser");
    assert.deepEqual(browserServer, {
      name: "browser",
      command: "/custom/adm-browser-mcp",
      args: [join(agyState, "browser")],
      env: [],
    });

    // Security check: NO connector credential anywhere in what agy was given,
    // in agy's state directory, or in the workspace repository.
    const serializedLog = JSON.stringify(log);
    const agyFiles = await filesUnder(agyState);
    const repoFiles = await filesUnder(repo);
    assert.deepEqual(
      repoFiles,
      [],
      "nothing may be written into the repository",
    );
    for (const secret of secrets) {
      assert.ok(
        !serializedLog.includes(secret),
        "connector credential leaked into agy RPC/log",
      );
      for (const f of agyFiles) {
        assert.ok(
          !f.text.includes(secret),
          `connector credential leaked into ${f.path}`,
        );
      }
    }

    // Item 2: non-object JSON bodies (null, array, primitive), malformed JSON,
    // and oversized bodies are refused cleanly without crashing the runner.
    for (const badBody of ["null", "[]", "123"]) {
      const badRes = await fetch(trackerServer.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: badBody,
      });
      assert.equal(badRes.status, 400, `body ${badBody}`);
      const badJson = await badRes.json();
      assert.equal(badJson.error?.code, -32600, JSON.stringify(badJson));
    }
    const malformedRes = await fetch(trackerServer.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    assert.equal(malformedRes.status, 200);
    assert.equal((await malformedRes.json()).error?.code, -32700);
    const tooLargeRes = await fetch(trackerServer.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: `{"pad":"${"x".repeat(4 * 1024 * 1024 + 16)}"}`,
    });
    assert.equal(tooLargeRes.status, 413);

    // Runner and proxy are still alive after invalid bodies.
    assert.equal((await runner.request("")).status, 200);

    // Proxy refuses browser cross-origin requests (Origin header).
    const csrfRes = await fetch(trackerServer.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    assert.equal(csrfRes.status, 403);

    // Logging out the connector immediately breaks tool calls (token fetched per call),
    // and signing back in reloads agy's session so tools work again.
    const logout = await fetch(`${authorityUrl}/v1/connectors/tracker/logout`, {
      method: "POST",
    });
    assert.equal(logout.status, 200);
    const afterLogout = await runner.request("/input", "POST", {
      message: 'mcp-call:tracker:lookup:{"query":"ADM-393"}',
      requestId: "req-after-logout",
      waitMs: 10_000,
    });
    assert.equal(afterLogout.status, 200);
    const afterLogoutReply = JSON.parse(afterLogout.body.turn.reply);
    assert.equal(
      afterLogoutReply.isError,
      true,
      JSON.stringify(afterLogoutReply),
    );

    // Sign back in: next turn reloads agy with session/load and succeeds again.
    await signInConnector(authorityUrl, oauth, "tracker");
    const afterSignIn = await runner.request("/input", "POST", {
      message: 'mcp-call:tracker:lookup:{"query":"ADM-393-reloaded"}',
      requestId: "req-after-signin",
      waitMs: 10_000,
    });
    assert.equal(afterSignIn.status, 200);
    const afterSignInReply = JSON.parse(afterSignIn.body.turn.reply);
    assert.notEqual(
      afterSignInReply.isError,
      true,
      JSON.stringify(afterSignInReply),
    );
    assert.match(afterSignInReply.content?.[0]?.text ?? "", /ADM-393-reloaded/);
    const logAfterSignIn = await readLog(store);
    assert.ok(
      logAfterSignIn.some(
        (e) => e.event === "rpc" && e.method === "session/load",
      ),
      "changing connector sign-in state should reload agy via session/load",
    );
  },
);

test(
  "2: messageManager delivers to managing bot with retry deduplication, and unmanaged agents do not get it",
  { timeout: 45_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-mgr-"));
    const storeManaged = join(dir, "store-managed");
    const storePlain = join(dir, "store-plain");
    await mkdir(storeManaged, { recursive: true });
    await mkdir(storePlain, { recursive: true });

    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const lifecycle = await startPodLifecycle({ authorityUrl });

    const managed = await startPodRunner(dir, lifecycle, {
      id: "agy-managed",
      name: "agy-managed",
      role: "coding",
      harness: "agy",
      manager: "bot-boss-1",
      env: { ADM_AGY_BIN: fakeAgy, FAKE_AGY_STORE: storeManaged },
    });
    const plain = await startPodRunner(dir, lifecycle, {
      id: "agy-plain",
      name: "agy-plain",
      role: "coding",
      harness: "agy",
      env: { ADM_AGY_BIN: fakeAgy, FAKE_AGY_STORE: storePlain },
    });
    t.after(async () => {
      await managed.stop();
      await plain.stop();
      await lifecycle.close();
      await authority.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    // Unmanaged agent gets no manager server.
    const plainRes = await plain.request("/input", "POST", {
      message: "hi",
      requestId: "p-1",
      waitMs: 5000,
    });
    assert.equal(plainRes.status, 200);
    const plainNew = (await readLog(storePlain)).find(
      (e) => e.event === "rpc" && e.method === "session/new",
    );
    assert.equal(
      plainNew.params.mcpServers.some((s) => s.name === "manager"),
      false,
    );

    // Managed agent lists messageManager.
    const listRes = await managed.request("/input", "POST", {
      message: "mcp-list:manager",
      requestId: "m-list",
      waitMs: 5000,
    });
    assert.equal(listRes.status, 200);
    assert.equal(
      listRes.body.turn.status,
      "completed",
      JSON.stringify(listRes.body),
    );
    const listed = JSON.parse(listRes.body.turn.reply);
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["messageManager"],
    );

    // First attempt gets 503 -> error tells agent to retry with the same text,
    // and retry uses the exact same requestId.
    let attempts = 0;
    lifecycle.managerMessageResponse = () => {
      attempts++;
      if (attempts === 1)
        return { status: 503, body: { error: { message: "bot restarting" } } };
      return { status: 202, body: { status: "admitted" } };
    };
    const firstTry = await managed.request("/input", "POST", {
      message: 'mcp-call:manager:messageManager:{"text":"PR #42 ready"}',
      requestId: "m-call-1",
      waitMs: 5000,
    });
    const firstReply = JSON.parse(firstTry.body.turn.reply);
    assert.equal(firstReply.isError, true);
    assert.match(firstReply.content[0].text, /same text/);

    const retry = await managed.request("/input", "POST", {
      message: 'mcp-call:manager:messageManager:{"text":"PR #42 ready"}',
      requestId: "m-call-2",
      waitMs: 5000,
    });
    const retryReply = JSON.parse(retry.body.turn.reply);
    assert.notEqual(retryReply.isError, true, JSON.stringify(retryReply));
    assert.match(
      retryReply.content[0].text,
      /Delivered to manager bot bot-boss-1/,
    );
    assert.equal(lifecycle.managerMessages.length, 2);
    assert.equal(
      lifecycle.managerMessages[0].requestId,
      lifecycle.managerMessages[1].requestId,
      "retry of unconfirmed messageManager call must reuse requestId",
    );
    assert.equal(lifecycle.managerMessages[1].manager, "bot-boss-1");
    assert.equal(lifecycle.managerMessages[1].text, "PR #42 ready");
  },
);

test(
  "4: guidance writes shared AGENTS.md and workspace/disk/Docker/connector notes outside the repo and updates live",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-guidance-"));
    const store = join(dir, "store");
    const repo = join(dir, "repo");
    const work = join(dir, "volume");
    const scratch = join(dir, "scratch");
    const bin = join(dir, "bin");
    const dockerDir = join(dir, "docker");
    for (const d of [
      store,
      repo,
      join(work, "home", "bigdir"),
      scratch,
      bin,
      dockerDir,
    ])
      await mkdir(d, { recursive: true });
    await writeFile(
      join(work, "home", "bigdir", "blob"),
      Buffer.alloc(2 << 20),
    );

    // Fake df and docker matching claude-notes.test.mjs.
    const usage = (name) => join(dir, `${name}-used-kib`);
    await writeFile(
      join(bin, "df"),
      `#!/bin/sh\n[ "$1" = -Pk ] || exit 2\ncase "$2" in\n  ${work}) used=$(cat "${usage("work")}"); size=8388608 ;;\n  ${scratch}) used=$(cat "${usage("scratch")}"); size=16777216 ;;\n  *) exit 1 ;;\nesac\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x %s %s %s %s%% %s\\n' "$size" "$used" $((size-used)) $((used*100/size)) "$2"\n`,
    );
    await writeFile(usage("work"), String(1 << 20));
    await writeFile(usage("scratch"), String(1 << 20));
    const socket = join(dockerDir, "docker.sock");
    const engineId = join(dir, "engine-id");
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh\n[ "$1 $2 $3" = "info --format {{.ID}}" ] || exit 2\n[ -e "${socket}" ] || exit 1\ncat "${engineId}"\n`,
    );
    for (const name of ["df", "docker"]) await chmod(join(bin, name), 0o755);
    const startEngine = async (id) => {
      await rm(socket, { force: true });
      await writeFile(engineId, `${id}\n`);
      await writeFile(socket, "");
    };
    await startEngine("engine-1");

    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    // Add one unsigned-in connector so the connectors note appears.
    await fetch(`${authorityUrl}/v1/connectors`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "linear", url: "http://127.0.0.1:9/mcp" }),
    });
    let revision = 0;
    const saveAgentsFile = async (content) => {
      const res = await fetch(`${authorityUrl}/v1/agents-file`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content, baseRevision: revision }),
      });
      assert.equal(res.status, 200);
      revision = (await res.json()).revision;
      return sharedAgentsFileBlock({ revision, content });
    };
    const sharedV1 = await saveAgentsFile("SHARED-RULE-1: be concise.\n");

    const lifecycle = await startPodLifecycle({ authorityUrl });
    const runner = await startPodRunner(dir, lifecycle, {
      id: "agy-guide",
      name: "agy-guide",
      role: "coding",
      harness: "agy",
      cwd: repo,
      repositories: true,
      manager: "bot-boss-2",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        ADM_AGY_BIN: fakeAgy,
        FAKE_AGY_STORE: store,
        ADM_WORK_VOLUME: work,
        ADM_SCRATCH: scratch,
        DOCKER_HOST: `unix://${socket}`,
        ADM_CONNECTOR_CHECK_INTERVAL_MS: "0",
      },
    });
    t.after(async () => {
      await runner.stop();
      await lifecycle.close();
      await authority.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    const latestInstructions = async () => {
      const entries = (await readLog(store)).filter(
        (e) => e.event === "instructions" && e.when === "session/prompt",
      );
      const last = entries.at(-1);
      assert.ok(last && last.instructions.length === 1, JSON.stringify(last));
      return last.instructions[0];
    };

    // Turn 1: static notes + shared V1 + unsigned-in connector note; disk ok, no docker reset.
    await runner.request("/input", "POST", {
      message: "turn-1",
      requestId: "g-1",
      waitMs: 5000,
    });
    const inst1 = await latestInstructions();
    assert.equal(inst1.exists, true);
    assert.ok(
      !inst1.path.startsWith(repo),
      "instructions must be outside the repository",
    );
    assert.deepEqual(
      await filesUnder(repo),
      [],
      "repository must stay untouched",
    );
    assert.ok(
      inst1.content.startsWith(sharedV1),
      "shared AGENTS.md comes first",
    );
    assert.ok(inst1.content.includes(WORKSPACE_STORAGE_NOTE));
    assert.ok(inst1.content.includes(WORKSPACE_DOCKER_STORAGE_NOTE));
    assert.ok(inst1.content.includes(IGNORED_FILES_NOTE));
    assert.ok(inst1.content.includes(MANAGED_AGENT_NOTE));
    assert.match(inst1.content, /built-in browser/);
    assert.match(inst1.content, /linear: unavailable.*adm mcp login linear/);
    assert.doesNotMatch(inst1.content, /volume is \d+% full/);
    assert.doesNotMatch(inst1.content, /Docker was reset/);

    // Turn 2: edit shared AGENTS.md, fill disk to 90%, reset Docker engine -> all reflected live!
    const sharedV2 = await saveAgentsFile("SHARED-RULE-2: updated guidance.\n");
    await writeFile(usage("work"), String(Math.ceil(8388608 * 0.9)));
    await startEngine("engine-2");
    await runner.request("/input", "POST", {
      message: "turn-2",
      requestId: "g-2",
      waitMs: 5000,
    });
    const inst2 = await latestInstructions();
    assert.ok(inst2.content.startsWith(sharedV2));
    assert.ok(!inst2.content.includes("SHARED-RULE-1"));
    assert.match(inst2.content, /volume is 90% full.*Largest in ~: bigdir/);
    assert.match(inst2.content, /Docker was reset at \S+Z:/);

    // Turn 3: empty shared AGENTS.md and free disk -> both cleared!
    await saveAgentsFile("");
    await writeFile(usage("work"), String(1 << 20));
    await runner.request("/input", "POST", {
      message: "turn-3",
      requestId: "g-3",
      waitMs: 5000,
    });
    const inst3 = await latestInstructions();
    assert.doesNotMatch(inst3.content, /Shared installation AGENTS\.md/);
    assert.doesNotMatch(inst3.content, /volume is \d+% full/);
  },
);

test(
  "6: cut-off turn carries on once after restart, caps repeated cut-offs, and never carries on an aborted turn",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-resume-"));
    const store = join(dir, "store");
    await mkdir(store, { recursive: true });
    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const lifecycle = await startPodLifecycle({ authorityUrl });

    let currentRunner;
    t.after(async () => {
      await currentRunner?.stop();
      await lifecycle.close();
      await authority.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    const start = async (extraEnv = {}) => {
      currentRunner = await startPodRunner(dir, lifecycle, {
        id: "agy-resume",
        name: "agy-resume",
        role: "coding",
        harness: "agy",
        env: { ADM_AGY_BIN: fakeAgy, FAKE_AGY_STORE: store, ...extraEnv },
      });
      return currentRunner;
    };

    const waitIdle = async (runner) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const res = await runner.request("");
        if (res.body.status === "idle") return res.body;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(
        `Timed out waiting for idle: ${JSON.stringify((await runner.request("")).body)}`,
      );
    };

    // 6a: Cut off mid-turn -> restart carries on ONCE and completes.
    let r = await start();
    await r.request("/input", "POST", { message: "hold", requestId: "cut-1" });
    await waitForFile(store, async () =>
      (await readLog(store)).some((e) => e.event === "prompt_held"),
    );
    await r.stop();

    r = await start();
    await waitForFile(store, async () =>
      (await readLog(store)).some(
        (e) =>
          e.event === "rpc" &&
          e.method === "session/prompt" &&
          e.params?.prompt?.[0]?.text === CLAUDE_RESUME_PROMPT,
      ),
    );
    const afterResume = await waitIdle(r);
    assert.equal(afterResume.error, undefined);
    const histAfter = (await r.request("/history")).body.events;
    assert.equal(histAfter.at(-1).kind, "assistant");
    assert.match(
      histAfter.at(-1).text,
      /echo: \[ADM\] Your workspace restarted/,
    );
    await r.stop();

    // Restarting again after the resumed turn finished sends NO second resume!
    const promptsBeforeCleanRestart = (await readLog(store)).filter(
      (e) => e.event === "rpc" && e.method === "session/prompt",
    ).length;
    r = await start();
    await waitIdle(r);
    const promptsAfterCleanRestart = (await readLog(store)).filter(
      (e) => e.event === "rpc" && e.method === "session/prompt",
    ).length;
    assert.equal(promptsAfterCleanRestart, promptsBeforeCleanRestart);

    // 6b: Owner aborts a running turn -> restart must NOT carry it on.
    await r.request("/input", "POST", {
      message: "hold",
      requestId: "abort-1",
    });
    await waitForFile(
      store,
      async () =>
        (await readLog(store)).filter((e) => e.event === "prompt_held")
          .length >= 2,
    );
    const aborted = await r.request("/abort", "POST", {});
    assert.equal(aborted.status, 200);
    assert.equal(aborted.body.status, "idle");
    const promptsAfterAbort = (await readLog(store)).filter(
      (e) => e.event === "rpc" && e.method === "session/prompt",
    ).length;
    await r.stop();

    r = await start();
    await waitIdle(r);
    assert.equal(
      (await readLog(store)).filter(
        (e) => e.event === "rpc" && e.method === "session/prompt",
      ).length,
      promptsAfterAbort,
      "aborted turn must not be carried on after restart",
    );

    // 6c: Repeated cut-offs on the same prompt stop at CLAUDE_RESUME_LIMIT (never loop).
    await r.request("/input", "POST", { message: "hold", requestId: "loop-1" });
    await waitForFile(
      store,
      async () =>
        (await readLog(store)).filter((e) => e.event === "prompt_held")
          .length >= 3,
    );
    await r.stop();

    for (let attempt = 1; attempt <= CLAUDE_RESUME_LIMIT; attempt++) {
      r = await start({ FAKE_AGY_HOLD_RESUME: "1" });
      await waitForFile(
        store,
        async () =>
          (await readLog(store)).filter(
            (e) =>
              e.event === "prompt_held" &&
              e.text.startsWith("[ADM] Your workspace restarted"),
          ).length >= attempt,
      );
      await r.stop();
    }

    // One more restart after CLAUDE_RESUME_LIMIT resumes: NOT carried on, reports idle with error.
    const promptsAtCap = (await readLog(store)).filter(
      (e) => e.event === "rpc" && e.method === "session/prompt",
    ).length;
    r = await start({ FAKE_AGY_HOLD_RESUME: "1" });
    const cappedStatus = await waitIdle(r);
    assert.match(cappedStatus.error ?? "", /cut off|not carried on/i);
    assert.equal(
      (await readLog(store)).filter(
        (e) => e.event === "rpc" && e.method === "session/prompt",
      ).length,
      promptsAtCap,
      "must stop carrying on after resume limit",
    );
  },
);

test(
  "7: with a saved conversation, runner serves immediately and reports starting until agy finishes loading",
  { timeout: 30_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-bg-start-"));
    const store = join(dir, "store");
    await mkdir(store, { recursive: true });
    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const lifecycle = await startPodLifecycle({ authorityUrl });

    let runner1;
    let runner2;
    let startingRunner2;
    t.after(async () => {
      await runner1?.stop();
      if (!runner2 && startingRunner2)
        runner2 = await startingRunner2.catch(() => undefined);
      await runner2?.stop();
      await lifecycle.close();
      await authority.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    // Runner 1: create a saved session.
    runner1 = await startPodRunner(dir, lifecycle, {
      id: "agy-bg",
      name: "agy-bg",
      role: "coding",
      harness: "agy",
      env: { ADM_AGY_BIN: fakeAgy, FAKE_AGY_STORE: store },
    });
    const first = await runner1.request("/input", "POST", {
      message: "saved turn",
      requestId: "bg-1",
      waitMs: 5000,
    });
    assert.equal(first.status, 200);
    await runner1.stop();

    // Runner 2: fake-agy holds initialize indefinitely until SIGUSR1.
    // The runner MUST become ready and serve HTTP immediately, reporting "starting".
    startingRunner2 = startPodRunner(dir, lifecycle, {
      id: "agy-bg",
      name: "agy-bg",
      role: "coding",
      harness: "agy",
      env: {
        ADM_AGY_BIN: fakeAgy,
        FAKE_AGY_STORE: store,
        FAKE_AGY_HOLD_INIT: "1",
        ADM_AGY_START_DEADLINE_MS: "3000",
      },
    });
    runner2 = await Promise.race([
      startingRunner2,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("runner blocked waiting for agy to start")),
          2_500,
        ),
      ),
    ]);

    await waitForFile(store, async () =>
      readFile(join(store, "init-held"), "utf8").catch(() => undefined),
    );
    const statusWhileStarting = await runner2.request("");
    assert.equal(statusWhileStarting.status, 200);
    assert.equal(statusWhileStarting.body.status, "starting");

    const rtWhileStarting = await runner2.request("/runtime-status");
    assert.equal(rtWhileStarting.status, 200);
    assert.equal(rtWhileStarting.body.activity.status, "starting");

    // Release initialize: agy finishes session/load and status transitions to idle with history.
    const pid = Number((await readFile(join(store, "pid"), "utf8")).trim());
    process.kill(pid, "SIGUSR1");

    const deadline = Date.now() + 5_000;
    let statusAfter;
    while (Date.now() < deadline) {
      statusAfter = (await runner2.request("")).body;
      if (statusAfter.status === "idle") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(statusAfter.status, "idle");
    const hist = await runner2.request("/history");
    assert.equal(hist.body.events.length, 2);
    assert.equal(hist.body.events[1].text, "echo: saved turn");
  },
);

test(
  "review 4: failed tools/list returns JSON-RPC error and reloads agy via session/load before next prompt",
  { timeout: 60_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "adm-agy-tools-list-err-"));
    const store = join(dir, "store");
    const repo = join(dir, "repo");
    await mkdir(store, { recursive: true });
    await mkdir(repo, { recursive: true });

    const oauth = await startMcpOAuthServer();
    const authority = await createProviderAuthAuthority({
      authPath: join(dir, "authority", "auth.json"),
      log: () => {},
    });
    await new Promise((r) => authority.server.listen(0, "127.0.0.1", r));
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    await addAndSignInConnector(authorityUrl, oauth, "tracker");

    const lifecycle = await startPodLifecycle({ authorityUrl });
    const runner = await startPodRunner(dir, lifecycle, {
      id: "agy-list-err",
      name: "agy-list-err",
      role: "coding",
      harness: "agy",
      cwd: repo,
      env: {
        ADM_AGY_BIN: fakeAgy,
        FAKE_AGY_STORE: store,
        ADM_CONNECTOR_CHECK_INTERVAL_MS: "0",
      },
    });
    t.after(async () => {
      await runner.stop();
      await lifecycle.close();
      await authority.close();
      await oauth.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 10 });
    });

    // Lifecycle connector route is briefly down when tools/list runs.
    lifecycle.failConnectors = true;
    const failedList = await runner.request("/input", "POST", {
      message: "mcp-list:tracker",
      requestId: "list-fail-1",
      waitMs: 10_000,
    });
    assert.equal(failedList.status, 200);
    assert.equal(failedList.body.turn.status, "completed");
    const failedBody = JSON.parse(failedList.body.turn.reply);
    assert.ok(
      failedBody.error && typeof failedBody.error.code === "number",
      `failed tools/list must return a JSON-RPC error, got: ${JSON.stringify(failedBody)}`,
    );

    // While the connector stays broken, subsequent prompts must NOT restart agy.
    for (let i = 1; i <= 3; i++) {
      const res = await runner.request("/input", "POST", {
        message: "mcp-list:tracker",
        requestId: `still-down-${i}`,
        waitMs: 10_000,
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.turn.status, "completed");
    }
    const logWhileBroken = await readLog(store);
    assert.equal(
      logWhileBroken.filter((e) => e.event === "spawn").length,
      1,
      "a connector that stays broken must not restart agy before every prompt",
    );
    assert.equal(
      logWhileBroken.filter(
        (e) => e.event === "rpc" && e.method === "session/load",
      ).length,
      0,
    );

    // Lifecycle recovers: next prompt probes, sees the list works again, and reloads agy once.
    lifecycle.failConnectors = false;
    const okList = await runner.request("/input", "POST", {
      message: "mcp-list:tracker",
      requestId: "list-ok-2",
      waitMs: 10_000,
    });
    assert.equal(okList.status, 200);
    const okBody = JSON.parse(okList.body.turn.reply);
    assert.ok(
      Array.isArray(okBody.tools) &&
        okBody.tools.some((tool) => tool.name === "lookup"),
      JSON.stringify(okBody),
    );
    const log = await readLog(store);
    assert.equal(
      log.filter((e) => e.event === "rpc" && e.method === "session/load")
        .length,
      1,
      "agy must be reloaded once via session/load once the failed tools/list works again",
    );
  },
);
