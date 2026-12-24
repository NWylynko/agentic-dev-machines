// ADM-167: the server as the image runs it, one bundled file, with the MCP
// SDK's own client on the other side and the real lifecycle and `adm` behind.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import {
  authorize,
  awaitApproval,
  claudeRedirect,
  connect,
  execute,
  mcp,
  pkce,
  register,
  startCluster,
  token,
} from "./fixture.mjs";

const repository = new URL("../../../", import.meta.url).pathname;
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
let built;
let bundle;

// Built with the image's own command, next to a node_modules as in /opt/adm.
before(async () => {
  built = await mkdtemp(join(tmpdir(), "adm-external-mcp-bundle-"));
  bundle = join(built, "external-mcp.mjs");
  await symlink(join(repository, "node_modules"), join(built, "node_modules"));
  const dockerfile = await readFile(
    join(repository, "image/Dockerfile"),
    "utf8",
  );
  const command =
    /esbuild (packages\/external-mcp\/src\/main\.ts .*?)(?: \\)?$/m.exec(
      dockerfile,
    )[1];
  await promisify(execFile)(
    join(repository, "node_modules/.bin/esbuild"),
    command.replace("/out/external-mcp.mjs", bundle).split(" "),
    { cwd: repository },
  );
});
after(() => rm(built, { recursive: true, force: true }));

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function startBundle(t, cluster) {
  const port = await freePort();
  const publicUrl = `http://127.0.0.1:${port}/mcp`;
  const home = join(cluster.root, "bundle-home");
  const child = spawn(process.execPath, [bundle], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      PATH: `${join(cluster.root, "bin")}:${process.env.PATH}`,
      HOME: home,
      ADM_STATE_DIR: join(home, "adm"),
      KUBECONFIG: join(home, "kubeconfig"),
      ADM_LIFECYCLE_NAMESPACE: "adm-system",
      ADM_EXTERNAL_MCP_ADM: join(cluster.root, "bin", "adm-logged"),
      ADM_EXTERNAL_MCP_HOST: "127.0.0.1",
      ADM_EXTERNAL_MCP_PORT: String(port),
      ADM_EXTERNAL_MCP_LIFECYCLE_URL: cluster.lifecycleUrl,
      ADM_EXTERNAL_MCP_LIFECYCLE_TOKEN_FILE: join(
        cluster.root,
        "lifecycle-token",
      ),
      ADM_EXTERNAL_MCP_URL: publicUrl,
    },
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await once(child, "exit");
  });
  let log = "";
  await new Promise((resolve, reject) => {
    createInterface({ input: child.stderr }).on("line", (line) => {
      log += `${line}\n`;
      if (line.includes("listening on")) resolve();
    });
    child.on("exit", () => reject(new Error(`the bundle exited: ${log}`)));
  });
  return { publicUrl, origin: new URL(publicUrl).origin, log: () => log };
}

function inDatabase(cluster, use) {
  const database = new DatabaseSync(cluster.database);
  try {
    return use(database);
  } finally {
    database.close();
  }
}

test("the bundle carries the SDK, and needs only the package that stays outside", async () => {
  const code = await readFile(bundle, "utf8");
  const imported = [...code.matchAll(/^(?:import|\} from) .*?"([^"]+)";$/gm)]
    .map(([, name]) => name)
    .filter((name) => !name.startsWith("node:"));
  assert.deepEqual([...new Set(imported)], ["@earendil-works/pi-codemode"]);
});

test("the SDK's client discovers, registers, signs in with an approved code, lists the tool and runs adm", async (t) => {
  const cluster = await startCluster(t);
  const seeded = await cluster.client(["create", "seeded", "--no-attach"]);
  assert.equal(seeded.code, 0, seeded.stderr);
  const { publicUrl, origin, log } = await startBundle(t, cluster);
  for (const mode of ["legacy", "auto"]) {
    const saved = {};
    const authProvider = {
      redirectUrl: "http://127.0.0.1:43123/callback",
      clientMetadata: {
        client_name: "SDK client",
        redirect_uris: ["http://127.0.0.1:43123/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      state: () => "sdk-state",
      clientInformation: () => saved.client,
      saveClientInformation: (value) => void (saved.client = value),
      tokens: () => saved.tokens,
      saveTokens: (value) => void (saved.tokens = value),
      redirectToAuthorization: (url) => void (saved.url = url),
      saveCodeVerifier: (value) => void (saved.verifier = value),
      codeVerifier: () => saved.verifier,
      saveDiscoveryState: (value) => void (saved.discovery = value),
      discoveryState: () => saved.discovery,
    };
    const transport = () =>
      new StreamableHTTPClientTransport(new URL(publicUrl), { authProvider });
    const client = () =>
      new Client(
        { name: "sdk", version: "1" },
        { versionNegotiation: { mode } },
      );
    const first = transport();
    await assert.rejects(client().connect(first), UnauthorizedError);
    assert.equal(saved.url.origin, origin);
    assert.equal(saved.client.client_secret, undefined);

    const page = await authorize(origin, saved.url.searchParams);
    assert.equal(page.status, 200, page.page);
    const waiting = awaitApproval(origin, page.approval);
    const approved = await cluster.client([
      "external-mcp",
      "approve",
      page.code,
    ]);
    assert.equal(approved.code, 0, approved.stderr);
    const back = new URL((await waiting).redirect).searchParams;
    assert.equal(back.get("state"), "sdk-state");
    await first.finishAuth(back);

    const signedIn = client();
    await signedIn.connect(transport());
    assert.equal(
      signedIn.getNegotiatedProtocolVersion(),
      mode === "auto" ? "2026-07-28" : "2025-11-25",
    );
    const { tools } = await signedIn.listTools();
    assert.deepEqual(
      tools.map(({ name }) => name),
      ["execute"],
    );
    const listed = await signedIn.callTool({
      name: "execute",
      arguments: {
        code: 'return JSON.parse((await adm(["list","--json"])).stdout).map((w) => w.name)',
      },
    });
    assert.deepEqual(listed.structuredContent, { value: ["seeded"] });
    await signedIn.close();
    for (const kept of [
      saved.tokens.access_token,
      saved.tokens.refresh_token,
      saved.verifier,
      back.get("code"),
    ])
      assert.ok(!log().includes(kept), "a credential is in the log");
  }
});

test("a wrong verifier, a reused code, an unapproved client and an expired token are refused", async (t) => {
  const cluster = await startCluster(t);
  const { publicUrl, origin } = await startBundle(t, cluster);
  const { body: client } = await register(origin, {
    client_name: "Claude",
    redirect_uris: [claudeRedirect],
  });
  const { verifier, challenge } = pkce();
  const query = {
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: claudeRedirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
  };
  const redeem = (code, code_verifier = verifier) =>
    token(origin, {
      grant_type: "authorization_code",
      code,
      code_verifier,
      client_id: client.client_id,
      redirect_uri: claudeRedirect,
    });
  const approvedCode = async () => {
    const page = await authorize(origin, query);
    const waiting = awaitApproval(origin, page.approval);
    await cluster.client(["external-mcp", "approve", page.code]);
    return new URL((await waiting).redirect).searchParams.get("code");
  };

  // Not approved: no code to redeem, and what the page shows is not one.
  const pending = await authorize(origin, query);
  for (const guess of [pending.code, pending.approval]) {
    const refused = await redeem(guess);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error, "invalid_grant");
    assert.equal((await mcp(publicUrl, guess, "tools/list")).status, 401);
  }

  const wrong = await redeem(await approvedCode(), pkce().verifier);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.error, "invalid_grant");

  // Reusing a code also ends the sign-in it was for.
  const code = await approvedCode();
  const redeemed = await redeem(code);
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  const access = redeemed.body.access_token;
  assert.equal((await mcp(publicUrl, access, "tools/list")).status, 200);
  assert.equal((await redeem(code)).body.error, "invalid_grant");
  assert.equal((await mcp(publicUrl, access, "tools/list")).status, 401);

  const session = await connect(cluster, origin);
  inDatabase(cluster, (database) =>
    database
      .prepare(
        "UPDATE external_mcp_grants SET access_expires_at=?1 WHERE access_hash=?2",
      )
      .run(Math.floor(Date.now() / 1000) - 1, sha256(session.access_token)),
  );
  const expired = await mcp(publicUrl, session.access_token, "tools/list");
  assert.equal(expired.status, 401);
  assert.match(expired.headers.get("www-authenticate"), /invalid_token/);
  // The refresh token still gets it a new one.
  const refreshed = await token(origin, {
    grant_type: "refresh_token",
    refresh_token: session.refresh_token,
    client_id: session.clientId,
  });
  assert.equal(refreshed.status, 200);
  assert.equal(
    (await mcp(publicUrl, refreshed.body.access_token, "tools/list")).status,
    200,
  );
});

// What the hand-written server left in the lifecycle's store and in Claude.
test("a connector that signed in before the SDK goes on with its tokens, with no new sign-in", async (t) => {
  const cluster = await startCluster(t);
  const { publicUrl, origin } = await startBundle(t, cluster);
  const before = {
    client: "0123456789abcdef0123456789abcdef",
    access: `adma_${"A".repeat(43)}`,
    refresh: `admr_${"R".repeat(43)}`,
  };
  const now = Math.floor(Date.now() / 1000);
  inDatabase(cluster, (database) => {
    database
      .prepare(
        "INSERT INTO external_mcp_clients(client_id,client_name,redirect_uris,created_at) VALUES(?1,'Claude',?2,?3)",
      )
      .run(before.client, JSON.stringify([claudeRedirect]), now - 86_400);
    database
      .prepare(
        "INSERT INTO external_mcp_approvals(id,user_code,client_id,redirect_uri,code_challenge,status,created_at,expires_at) VALUES('approval','ABCDEFGH',?1,?2,'c','used',?3,?3)",
      )
      .run(before.client, claudeRedirect, now - 86_400);
    database
      .prepare(
        "INSERT INTO external_mcp_grants(id,client_id,approval_id,approved_at,last_used_at,access_hash,access_expires_at,refresh_hash) VALUES('grant',?1,'approval',?2,?2,?3,?4,?5)",
      )
      .run(
        before.client,
        now - 86_400,
        sha256(before.access),
        now + 600,
        sha256(before.refresh),
      );
  });
  const goesOn = async (access) => {
    const ran = await execute(
      publicUrl,
      access,
      'return (await adm(["list"])).exitCode',
    );
    assert.equal(ran.value, 0, JSON.stringify(ran));
  };
  await goesOn(before.access);
  const refreshed = await token(origin, {
    grant_type: "refresh_token",
    refresh_token: before.refresh,
    client_id: before.client,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  await goesOn(refreshed.body.access_token);
});
