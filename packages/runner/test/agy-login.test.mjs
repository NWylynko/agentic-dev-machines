// `adm login agy` (ADM-393, piece 5a): one Google Antigravity login per
// installation, kept and renewed only in provider-auth via `agy login --no-browser`
// and `agy usage` in clean temporary HOME directories. Workspaces never see it.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  createOwnerEpochGuard,
  createProviderAuthAuthority,
} from "../src/provider-auth-authority.ts";

const admBinary =
  process.env.ADM_BIN ??
  join(
    process.env.CARGO_TARGET_DIR ??
      new URL("../../../target", import.meta.url).pathname,
    "debug",
    "adm",
  );

const MINUTE = 60_000;
const SIGN_IN_URL =
  "https://accounts.google.com/o/oauth2/auth?client_id=fixture&state=fixture-state";

function run(command, args, { env, input = "" }) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  return once(child, "close").then(([code]) => ({ code, stdout, stderr }));
}

function createManualRefreshScheduler(startAt = Date.now()) {
  const scheduler = {
    time: startAt,
    timers: [],
    now: () => scheduler.time,
    setTimer(run, delayMs) {
      const timer = { run, delayMs, at: scheduler.time + delayMs };
      scheduler.timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      scheduler.timers = scheduler.timers.filter((item) => item !== timer);
    },
    async fireNext() {
      scheduler.timers.sort((a, b) => a.at - b.at);
      const timer = scheduler.timers.shift();
      assert.ok(timer, "a refresh should be scheduled");
      scheduler.time = Math.max(scheduler.time, timer.at);
      await timer.run();
      return timer;
    },
  };
  return scheduler;
}

async function waitFor(check, description, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function remainingAgyHomes(authPath) {
  const entries = await readdir(dirname(authPath));
  return entries.filter((name) => name.startsWith("agy-home-"));
}

/**
 * Writes a fake `agy` script whose state directory is baked into the script so
 * provider-auth's clean env allowlist is never polluted by test env vars.
 */
async function createFakeAgy(directory) {
  const stateDir = join(directory, "fake-agy-state");
  await mkdir(stateDir, { recursive: true });
  const scriptPath = join(directory, "fake-agy");
  const script = `#!/usr/bin/env node
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const STATE_DIR = ${JSON.stringify(stateDir)};
const SIGN_IN_URL = ${JSON.stringify(SIGN_IN_URL)};
const readConfig = () =>
  existsSync(join(STATE_DIR, "config.json"))
    ? JSON.parse(readFileSync(join(STATE_DIR, "config.json"), "utf8"))
    : {};
const nextCall = () => {
  const file = join(STATE_DIR, "count.txt");
  const n = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;
  writeFileSync(file, String(n));
  return n;
};
const args = process.argv.slice(2);
const home = process.env.HOME;
const tokenDir = join(home, ".gemini", "antigravity-cli");
const tokenFile = join(tokenDir, "antigravity-oauth-token-unified");
const sessionFile = join(tokenDir, "antigravity-oauth-token-unified-session");
const record = (extra) => {
  const n = nextCall();
  writeFileSync(
    join(STATE_DIR, \`call-\${n}.json\`),
    JSON.stringify({
      args,
      env: { ...process.env },
      homeMode: statSync(home).mode & 0o777,
      stdinIsTTY: Boolean(process.stdin.isTTY),
      stdoutIsTTY: Boolean(process.stdout.isTTY),
      pid: process.pid,
      ...extra,
    }),
  );
  return n;
};

const config = readConfig();

if (args[0] === "login" && args[1] === "--no-browser") {
  writeFileSync(join(STATE_DIR, "last-login-pid"), String(process.pid));
  const n = record({ kind: "login" });
  if (config.loginMode === "fail-early") {
    process.stdout.write("agy-noisy-output-stdout agy-refresh-leaked-secret\\n");
    process.stderr.write("agy-noisy-output-stderr agy-access-leaked-secret\\n");
    process.exit(config.loginExitCode ?? 42);
  }
  process.stdout.write(
    "Open this URL in a browser to sign in with Google:\\n\\n  " +
      SIGN_IN_URL +
      "\\n\\nPaste the authorization code (or full callback URL) and press Enter:\\n",
  );
  if (config.loginMode === "hang") {
    setInterval(() => {}, 60_000);
  } else {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      input += chunk;
      const idx = input.indexOf("\\n");
      if (idx === -1) return;
      const code = input.slice(0, idx).trim();
      writeFileSync(join(STATE_DIR, \`code-\${n}.txt\`), code);
      if (config.loginMode === "fail-after-code") {
        process.stdout.write(\`agy-noisy-output-stdout \${code}\\n\`);
        process.stderr.write(\`agy-noisy-output-stderr \${code}\\n\`);
        process.exit(config.loginExitCode ?? 42);
      }
      mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      const lifetimeMs = config.loginLifetimeMs ?? 60 * 60 * 1000;
      const payload = {
        token: {
          access_token: \`agy-access-\${n}-secret\`,
          token_type: "Bearer",
          refresh_token: \`agy-refresh-\${n}-secret\`,
          expiry: new Date(Date.now() + lifetimeMs).toISOString(),
          extra_token_field: "keep-token-field",
        },
        auth_method: "oauth",
        unified: true,
        id_token_email: "owner@example.com",
        custom_field: { nested: "keep-top-field" },
      };
      writeFileSync(tokenFile, JSON.stringify(payload), { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      writeFileSync(sessionFile, "", { mode: 0o600 });
      chmodSync(sessionFile, 0o600);
      process.stdout.write("agy-noisy-output-login-done agy-access-" + n + "-secret\\n");
      process.stderr.write("agy-noisy-output-login-stderr agy-refresh-" + n + "-secret\\n");
      process.exit(0);
    });
  }
} else if (args[0] === "usage") {
  writeFileSync(join(STATE_DIR, "last-usage-pid"), String(process.pid));
  const seedRaw = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : null;
  const seed = seedRaw ? JSON.parse(seedRaw) : null;
  const sessionExists = existsSync(sessionFile);
  const sessionSize = sessionExists ? statSync(sessionFile).size : -1;
  const tokenMode = existsSync(tokenFile) ? statSync(tokenFile).mode & 0o777 : 0;
  const n = record({
    kind: "usage",
    seed,
    tokenMode,
    sessionExists,
    sessionSize,
    siblingHomes: readdirSync(dirname(home)).filter((name) => name.startsWith("agy-home-")),
  });
  const finish = () => {
    const mode = readConfig().usageMode ?? "renew";
    if (mode === "hang") {
      setInterval(() => {}, 60_000);
      return;
    }
    if (mode === "fail") {
      process.stdout.write("agy-noisy-output-usage-stdout " + (seed?.token?.access_token ?? "") + "\\n");
      process.stderr.write("agy-noisy-output-usage-stderr " + (seed?.token?.refresh_token ?? "") + "\\n");
      process.exit(readConfig().usageExitCode ?? 23);
    }
    if (mode === "invalid_grant") {
      process.stderr.write(
        "oauth2: HTTP 400 invalid_grant agy-noisy-output-revoked " +
          (seed?.token?.refresh_token ?? "") +
          "\\n",
      );
      process.exit(1);
    }
    if (mode === "unchanged") {
      process.stdout.write("agy-noisy-output-unchanged\\n");
      process.exit(0);
    }
    const nextRefresh = readConfig().rotateRefresh
      ? \`agy-refresh-rotated-\${n}-secret\`
      : seed.token.refresh_token;
    const lifetimeMs = readConfig().usageLifetimeMs ?? 60 * 60 * 1000;
    const updated = {
      ...seed,
      renewed_unknown_field: "from-usage",
      token: {
        ...seed.token,
        access_token: \`agy-access-renewed-\${n}-secret\`,
        refresh_token: nextRefresh,
        expiry: new Date(Date.now() + lifetimeMs).toISOString(),
      },
    };
    writeFileSync(tokenFile, JSON.stringify(updated), { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    process.stdout.write("agy-noisy-output-usage-ok " + updated.token.access_token + "\\n");
    process.stderr.write("agy-noisy-output-usage-warn " + updated.token.refresh_token + "\\n");
    process.exit(0);
  };
  if (config.usageGateFile) {
    writeFileSync(join(STATE_DIR, \`usage-started-\${n}\`), "1");
    const poll = setInterval(() => {
      if (existsSync(config.usageGateFile)) {
        clearInterval(poll);
        finish();
      }
    }, 20);
  } else {
    finish();
  }
} else {
  process.exit(99);
}
`;
  await writeFile(scriptPath, script, { mode: 0o755 });
  await chmod(scriptPath, 0o755);

  const setConfig = (config) =>
    writeFile(join(stateDir, "config.json"), JSON.stringify(config));
  const calls = async () => {
    const names = (await readdir(stateDir))
      .filter((name) => /^call-\d+\.json$/.test(name))
      .sort((a, b) => Number(a.slice(5, -5)) - Number(b.slice(5, -5)));
    return Promise.all(
      names.map(async (name) =>
        JSON.parse(await readFile(join(stateDir, name), "utf8")),
      ),
    );
  };
  return { scriptPath, stateDir, setConfig, calls };
}

test(
  "adm login agy, POST /v1/agy/access-token, renewal, workspace isolation, and clean env/HOME",
  { timeout: 60_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-login-"));
    const fake = await createFakeAgy(directory);
    const logs = [];
    const savedLeak = process.env.ADM_SHOULD_NOT_LEAK;
    const savedProxy = process.env.HTTPS_PROXY;
    const savedCa = process.env.SSL_CERT_FILE;
    process.env.ADM_SHOULD_NOT_LEAK = "top-secret-provider-auth-env";
    process.env.HTTPS_PROXY = "http://proxy.invalid:8080";
    process.env.SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";

    const authPath = join(directory, "authority", "auth.json");
    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      log: (line) => logs.push(line),
    });
    t.after(async () => {
      if (savedLeak === undefined) delete process.env.ADM_SHOULD_NOT_LEAK;
      else process.env.ADM_SHOULD_NOT_LEAK = savedLeak;
      if (savedProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedProxy;
      if (savedCa === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = savedCa;
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const authorityUrl = `http://127.0.0.1:${authority.server.address().port}`;
    const operatorToken = join(directory, "operator-token");
    await writeFile(operatorToken, "operator\n", { mode: 0o600 });
    const adm = (input, ...args) =>
      run(
        admBinary,
        [
          ...args,
          "--lifecycle-url",
          authorityUrl,
          "--lifecycle-token-file",
          operatorToken,
        ],
        {
          input,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            XDG_CONFIG_HOME: join(directory, "client", "config"),
            XDG_STATE_HOME: join(directory, "client", "state"),
            XDG_DATA_HOME: join(directory, "client", "data"),
          },
        },
      );

    // Before login: provider is listed, and /v1/agy/access-token returns 401.
    const providers = await (
      await fetch(`${authorityUrl}/v1/provider-auth/providers`)
    ).json();
    const agyProvider = providers.find((item) => item.provider === "agy");
    assert.deepEqual(agyProvider, {
      provider: "agy",
      name: "Google Antigravity",
      authTypes: ["oauth"],
      authenticated: null,
      status: "unauthenticated",
    });

    const before = await fetch(`${authorityUrl}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(before.status, 401);
    const beforeBody = await before.json();
    assert.equal(beforeBody.error.code, "PROVIDER_AUTH_REQUIRED");
    assert.match(beforeBody.error.message, /run adm login agy/);

    // Sign in via `adm login agy`.
    const pastedCode = "pasted-auth-code-secret-123";
    const login = await adm(`${pastedCode}\n`, "login", "agy");
    assert.equal(login.code, 0, login.stdout + login.stderr);
    assert.ok(login.stdout.includes(SIGN_IN_URL), login.stdout);
    assert.match(
      login.stdout,
      /Authenticated Google Antigravity for all ADM workspaces/,
    );
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    const [loginCall] = await fake.calls();
    assert.deepEqual(loginCall.args, ["login", "--no-browser"]);
    assert.equal(loginCall.homeMode, 0o700);
    assert.equal(loginCall.stdinIsTTY, false);
    assert.equal(loginCall.stdoutIsTTY, false);
    assert.equal(loginCall.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(loginCall.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
    assert.equal(loginCall.env.HTTPS_PROXY, "http://proxy.invalid:8080");
    assert.equal(loginCall.env.SSL_CERT_FILE, "/etc/ssl/certs/ca-certificates.crt");
    assert.equal(loginCall.env.ADM_SHOULD_NOT_LEAK, undefined);
    assert.deepEqual(
      Object.keys(loginCall.env).sort(),
      [
        "AGY_CLI_DISABLE_AUTO_UPDATE",
        "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
        "HOME",
        "HTTPS_PROXY",
        "PATH",
        "SSL_CERT_FILE",
      ],
    );
    assert.equal(
      await readFile(join(fake.stateDir, "code-1.txt"), "utf8"),
      pastedCode,
    );

    const storedAfterLogin = JSON.parse(await readFile(authPath, "utf8"));
    assert.deepEqual(Object.keys(storedAfterLogin), ["agy"]);
    assert.equal(storedAfterLogin.agy.agyTokenFile.custom_field.nested, "keep-top-field");
    assert.equal(
      storedAfterLogin.agy.agyTokenFile.token.extra_token_field,
      "keep-token-field",
    );

    // Valid token (> 10 min left): returned directly without running `agy usage`.
    const fresh = await fetch(`${authorityUrl}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(fresh.status, 200);
    const freshBody = await fresh.json();
    assert.equal(freshBody.accessToken, "agy-access-1-secret");
    assert.ok(freshBody.expires > Date.now() + 50 * MINUTE);
    assert.equal((await fake.calls()).length, 1);

    // Workspaces must never get agy via resolve or catalog.
    for (const [method, path, body] of [
      ["POST", "/v1/provider-auth/resolve", JSON.stringify({ provider: "agy" })],
      ["GET", "/v1/provider-auth/resolve/agy", undefined],
    ]) {
      const refused = await fetch(`${authorityUrl}${path}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body } : {}),
      });
      assert.equal(refused.status, 403, `${method} ${path}`);
      assert.doesNotMatch(await refused.text(), /agy-access-|agy-refresh-/);
    }
    const catalogResponse = await fetch(`${authorityUrl}/v1/provider-auth/catalog`, {
      method: "POST",
    });
    assert.equal(catalogResponse.status, 200);
    const catalogText = await catalogResponse.text();
    const catalog = JSON.parse(catalogText);
    assert.equal(catalog.agy, undefined);
    assert.doesNotMatch(catalogText, /agy-access-|agy-refresh-/);

    // Expiring token (< 10 min left): renews via `agy usage` in a fresh HOME.
    const nearExpiry = JSON.parse(await readFile(authPath, "utf8"));
    nearExpiry.agy.expires = Date.now() + 5 * MINUTE;
    await writeFile(authPath, JSON.stringify(nearExpiry));
    const renewed = await fetch(`${authorityUrl}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(renewed.status, 200);
    const renewedBody = await renewed.json();
    assert.equal(renewedBody.accessToken, "agy-access-renewed-2-secret");
    assert.ok(renewedBody.expires > Date.now() + 50 * MINUTE);
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    const calls = await fake.calls();
    assert.equal(calls.length, 2);
    const usageCall = calls[1];
    assert.deepEqual(usageCall.args, ["usage"]);
    assert.equal(usageCall.homeMode, 0o700);
    assert.equal(usageCall.tokenMode, 0o600);
    assert.equal(usageCall.sessionExists, true);
    assert.equal(usageCall.sessionSize, 0);
    assert.ok(Date.parse(usageCall.seed.token.expiry) < Date.now() - MINUTE);
    assert.equal(usageCall.seed.custom_field.nested, "keep-top-field");
    assert.equal(usageCall.seed.token.extra_token_field, "keep-token-field");
    assert.equal(usageCall.env.ADM_SHOULD_NOT_LEAK, undefined);
    assert.equal(usageCall.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(usageCall.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");

    const storedAfterRenew = JSON.parse(await readFile(authPath, "utf8"));
    assert.equal(storedAfterRenew.agy.refresh, "agy-refresh-1-secret");
    assert.equal(storedAfterRenew.agy.agyTokenFile.renewed_unknown_field, "from-usage");
    assert.equal(storedAfterRenew.agy.agyTokenFile.custom_field.nested, "keep-top-field");

    // Logout removes the stored login; `/v1/agy/access-token` returns 401 again.
    const logout = await adm("", "logout", "agy");
    assert.equal(logout.code, 0, logout.stdout + logout.stderr);
    const afterLogout = await fetch(`${authorityUrl}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(afterLogout.status, 401);
    assert.equal((await afterLogout.json()).error.code, "PROVIDER_AUTH_REQUIRED");

    // `adm login` without a name lists Google Antigravity (agy) and signs in.
    const listIndex =
      providers
        .filter((item) => item.authTypes.length > 0)
        .findIndex((item) => item.provider === "agy") + 1;
    assert.ok(listIndex >= 1);
    const menuLogin = await adm(
      `${listIndex}\n${pastedCode}\n`,
      "login",
    );
    assert.equal(menuLogin.code, 0, menuLogin.stdout + menuLogin.stderr);
    assert.match(menuLogin.stdout, /Google Antigravity \(agy\)/);
    assert.match(
      menuLogin.stdout,
      /Authenticated Google Antigravity for all ADM workspaces/,
    );

    // No tokens, pasted codes, or agy stdout/stderr ever appear in logs or CLI output.
    const sensitive = /agy-(access|refresh)-|pasted-auth-code-secret|agy-noisy-output/;
    assert.doesNotMatch(logs.join("\n"), sensitive);
    assert.doesNotMatch(login.stdout + login.stderr, sensitive);
    assert.doesNotMatch(menuLogin.stdout + menuLogin.stderr, sensitive);
  },
);

test(
  "aborting agy login kills agy and cleans up HOME, and login failures hide agy output",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-abort-"));
    const fake = await createFakeAgy(directory);
    const logs = [];
    const authPath = join(directory, "authority", "auth.json");
    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      log: (line) => logs.push(line),
    });
    t.after(async () => {
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;

    // Abort while waiting for the pasted code.
    await fake.setConfig({ loginMode: "hang" });
    const started = await fetch(`${url}/v1/provider-auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "agy", type: "oauth" }),
    });
    const { operationId } = await started.json();
    const urlEvent = await (
      await fetch(`${url}/v1/provider-auth/login/${operationId}/events`)
    ).json();
    assert.equal(urlEvent.event.type, "auth_url");
    assert.equal(urlEvent.event.url, SIGN_IN_URL);
    const promptEvent = await (
      await fetch(`${url}/v1/provider-auth/login/${operationId}/events`)
    ).json();
    assert.equal(promptEvent.event.type, "prompt");

    const pid = Number(
      await readFile(join(fake.stateDir, "last-login-pid"), "utf8"),
    );
    assert.equal(isPidAlive(pid), true);

    const aborted = await fetch(`${url}/v1/provider-auth/login/${operationId}`, {
      method: "DELETE",
    });
    assert.equal(aborted.status, 200);
    await waitFor(() => !isPidAlive(pid), "aborted agy login process to exit");
    await waitFor(
      async () => (await remainingAgyHomes(authPath)).length === 0,
      "temp HOME cleanup after abort",
    );

    // Non-zero exit hides agy's output and cleans up HOME.
    await fake.setConfig({ loginMode: "fail-after-code", loginExitCode: 42 });
    const failing = await fetch(`${url}/v1/provider-auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "agy", type: "oauth" }),
    });
    const { operationId: failId } = await failing.json();
    await fetch(`${url}/v1/provider-auth/login/${failId}/events`); // auth_url
    const prompt = await (
      await fetch(`${url}/v1/provider-auth/login/${failId}/events`)
    ).json();
    await fetch(`${url}/v1/provider-auth/login/${failId}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        promptId: prompt.event.promptId,
        value: "pasted-secret-code-xyz",
      }),
    });
    const errorEvent = await (
      await fetch(`${url}/v1/provider-auth/login/${failId}/events`)
    ).json();
    assert.equal(errorEvent.done, true);
    assert.equal(errorEvent.event.type, "error");
    assert.match(errorEvent.event.message, /42/);
    assert.match(errorEvent.event.message, /adm login agy/);
    assert.doesNotMatch(
      errorEvent.event.message + "\n" + logs.join("\n"),
      /agy-noisy-output|pasted-secret-code-xyz/,
    );
    assert.deepEqual(await remainingAgyHomes(authPath), []);
  },
);

test(
  "agy renewal failures, timeout cleanup, scheduled renewal, and login_expired hide agy output",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-renew-"));
    const fake = await createFakeAgy(directory);
    const scheduler = createManualRefreshScheduler();
    const logs = [];
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    const seedCredential = (expires) => ({
      agy: {
        type: "oauth",
        access: "agy-access-initial-secret",
        refresh: "agy-refresh-initial-secret",
        expires,
        agyTokenFile: {
          token: {
            access_token: "agy-access-initial-secret",
            token_type: "Bearer",
            refresh_token: "agy-refresh-initial-secret",
            expiry: new Date(expires).toISOString(),
          },
          auth_method: "oauth",
          unified: true,
        },
      },
    });
    await writeFile(
      authPath,
      JSON.stringify(seedCredential(scheduler.now() + 5 * MINUTE)),
    );

    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      agyRefreshTimeoutMs: 400,
      refreshScheduler: scheduler,
      log: (line) => logs.push(line),
    });
    t.after(async () => {
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;

    // Non-zero exit from `agy usage`: error has exit code + advice, never agy output.
    await fake.setConfig({ usageMode: "fail", usageExitCode: 23 });
    const failed = await fetch(`${url}/v1/agy/access-token`, { method: "POST" });
    assert.equal(failed.status, 400);
    const failedBody = await failed.json();
    assert.match(failedBody.error.message, /23/);
    assert.match(failedBody.error.message, /adm login agy/);
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    // Access token unchanged: renewal fails.
    await fake.setConfig({ usageMode: "unchanged" });
    const unchanged = await fetch(`${url}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(unchanged.status, 400);
    assert.match((await unchanged.json()).error.message, /did not renew/);
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    // Timeout: kills `agy usage` and cleans up HOME.
    await fake.setConfig({ usageMode: "hang" });
    const timedOut = await fetch(`${url}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(timedOut.status, 400);
    assert.match((await timedOut.json()).error.message, /timed out/);
    const hungPid = Number(
      await readFile(join(fake.stateDir, "last-usage-pid"), "utf8"),
    );
    await waitFor(() => !isPidAlive(hungPid), "timed-out agy usage to exit");
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    // Scheduled renewal succeeds and reschedules.
    await fake.setConfig({ usageMode: "renew", rotateRefresh: true });
    assert.equal(scheduler.timers.length, 1);
    await scheduler.fireNext();
    const afterScheduled = JSON.parse(await readFile(authPath, "utf8")).agy;
    assert.match(afterScheduled.access, /^agy-access-renewed-/);
    assert.match(afterScheduled.refresh, /^agy-refresh-rotated-/);
    assert.equal(scheduler.timers.length, 1);
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    // Permanent failure (`invalid_grant`) marks `login_expired` without leaking stderr.
    await fake.setConfig({ usageMode: "invalid_grant" });
    await scheduler.fireNext();
    assert.equal(scheduler.timers.length, 0);
    const providers = await (
      await fetch(`${url}/v1/provider-auth/providers`)
    ).json();
    const agy = providers.find((item) => item.provider === "agy");
    assert.equal(agy.status, "login_expired");
    assert.doesNotMatch(agy.cause ?? "", /agy-noisy-output|agy-refresh-/);
    assert.deepEqual(await remainingAgyHomes(authPath), []);

    // No tokens or agy output ever leaked into logs or responses.
    assert.doesNotMatch(
      logs.join("\n"),
      /agy-(access|refresh)-|agy-noisy-output/,
    );
  },
);

test(
  "one agy renewal runs at a time, and a lost owner fence prevents renewal",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-fence-"));
    const fake = await createFakeAgy(directory);
    const scheduler = createManualRefreshScheduler();
    const owner = { epoch: 10 };
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    const expiring = scheduler.now() + 5 * MINUTE;
    await writeFile(
      authPath,
      JSON.stringify({
        agy: {
          type: "oauth",
          access: "agy-access-old-secret",
          refresh: "agy-refresh-old-secret",
          expires: expiring,
          agyTokenFile: {
            token: {
              access_token: "agy-access-old-secret",
              token_type: "Bearer",
              refresh_token: "agy-refresh-old-secret",
              expiry: new Date(expiring).toISOString(),
            },
            auth_method: "oauth",
            unified: true,
          },
        },
      }),
    );

    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      ownerGuard: createOwnerEpochGuard(async () => owner.epoch),
      refreshScheduler: scheduler,
      log: () => {},
    });
    t.after(async () => {
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;

    // Concurrent calls run `agy usage` strictly once.
    const gate = join(directory, "release-usage");
    await fake.setConfig({ usageMode: "renew", usageGateFile: gate });
    const req1 = fetch(`${url}/v1/agy/access-token`, { method: "POST" });
    const req2 = fetch(`${url}/v1/agy/access-token`, { method: "POST" });
    await waitFor(
      async () =>
        (await readdir(fake.stateDir)).some((name) =>
          name.startsWith("usage-started-"),
        ),
      "first agy usage to start",
    );
    await writeFile(gate, "go");
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const [body1, body2] = await Promise.all([res1.json(), res2.json()]);
    assert.equal(body1.accessToken, body2.accessToken);
    assert.equal((await fake.calls()).length, 1);

    // Lost owner fence: HTTP returns 503 and scheduled renewal does not run agy.
    owner.epoch = 11;
    const fencedHttp = await fetch(`${url}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(fencedHttp.status, 503);
    await fake.setConfig({ usageMode: "renew" });
    await scheduler.fireNext();
    assert.equal(
      (await fake.calls()).length,
      1,
      "fenced authority must never start agy usage",
    );
    assert.deepEqual(await remainingAgyHomes(authPath), []);
  },
);

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function agySeed(access, refresh, expires) {
  return {
    type: "oauth",
    access,
    refresh,
    expires,
    agyTokenFile: {
      token: {
        access_token: access,
        token_type: "Bearer",
        refresh_token: refresh,
        expiry: new Date(expires).toISOString(),
      },
      auth_method: "oauth",
      unified: true,
    },
  };
}

test(
  "a hung agy renewal does not block Claude credentials, and logout or a new login during renewal is kept",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-lock-"));
    const fake = await createFakeAgy(directory);
    const scheduler = createManualRefreshScheduler();
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    const expiring = Date.now() + 5 * MINUTE;
    await writeFile(
      authPath,
      JSON.stringify({
        claude: {
          type: "oauth",
          access: "claude-access-1",
          refresh: "claude-refresh-1",
          expires: Date.now() + 5 * MINUTE,
        },
        agy: agySeed("agy-access-1-secret", "agy-refresh-1-secret", expiring),
      }),
    );
    const profile = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          account: { uuid: "account-uuid", email: "owner@example.com" },
          organization: { uuid: "org-uuid", organization_type: "claude_max" },
        }),
      );
    });
    await new Promise((resolve) => profile.listen(0, "127.0.0.1", resolve));

    let claudeRefreshes = 0;
    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      refreshScheduler: scheduler,
      claudeProfileUrl: `http://127.0.0.1:${profile.address().port}/api/oauth/profile`,
      claudeOAuth: {
        name: "Claude Code",
        login: async () => {
          throw new Error("not used");
        },
        refresh: async () => {
          claudeRefreshes += 1;
          return {
            type: "oauth",
            access: `claude-access-refreshed-${claudeRefreshes}`,
            refresh: `claude-refresh-refreshed-${claudeRefreshes}`,
            expires: Date.now() + 60 * MINUTE,
          };
        },
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
      log: () => {},
    });
    const gate1 = join(directory, "gate-1");
    const gate2 = join(directory, "gate-2");
    t.after(async () => {
      await writeFile(gate1, "go").catch(() => {});
      await writeFile(gate2, "go").catch(() => {});
      await authority.close();
      profile.closeAllConnections();
      await new Promise((resolve) => profile.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;

    // 1. Start a hung agy renewal; Claude's credentials (including refresh) answer at once.
    await fake.setConfig({ usageMode: "renew", usageGateFile: gate1 });
    const agyPending = fetch(`${url}/v1/agy/access-token`, { method: "POST" });
    await waitFor(
      async () =>
        (await readdir(fake.stateDir)).includes("usage-started-1"),
      "first agy usage to block on gate1",
    );
    const claudeStarted = Date.now();
    const claudeRes = await fetch(`${url}/v1/runtime/claude/credentials`, {
      method: "POST",
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(claudeRes.status, 200);
    const claudeBody = await claudeRes.json();
    assert.equal(claudeBody.accessToken, "claude-access-refreshed-1");
    assert.ok(Date.now() - claudeStarted < 2_000);

    // 2. While that renewal is still running, log out of agy; releasing the stale renewal keeps logout.
    const logoutRes = await fetch(`${url}/v1/provider-auth/logout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "agy" }),
      signal: AbortSignal.timeout(2_000),
    });
    assert.equal(logoutRes.status, 200);
    await writeFile(gate1, "go");
    const agyAfterLogout = await agyPending;
    assert.equal(agyAfterLogout.status, 401);
    const storedAfterLogout = JSON.parse(await readFile(authPath, "utf8"));
    assert.equal(storedAfterLogout.agy, undefined);

    // 3. Re-seed an expiring login, start another gated renewal, then complete a new login during it.
    storedAfterLogout.agy = agySeed(
      "agy-access-before-relogin-secret",
      "agy-refresh-before-relogin-secret",
      Date.now() + 5 * MINUTE,
    );
    await writeFile(authPath, JSON.stringify(storedAfterLogout));
    await fake.setConfig({ usageMode: "renew", usageGateFile: gate2 });
    const agyPending2 = fetch(`${url}/v1/agy/access-token`, { method: "POST" });
    await waitFor(
      async () =>
        (await readdir(fake.stateDir)).includes("usage-started-2"),
      "second agy usage to block on gate2",
    );

    const relogin = await fetch(`${url}/v1/provider-auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "agy", type: "oauth" }),
    });
    const { operationId } = await relogin.json();
    await fetch(`${url}/v1/provider-auth/login/${operationId}/events`); // auth_url
    const prompt = await (
      await fetch(`${url}/v1/provider-auth/login/${operationId}/events`)
    ).json();
    await fetch(`${url}/v1/provider-auth/login/${operationId}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        promptId: prompt.event.promptId,
        value: "relogin-code-secret",
      }),
    });
    const done = await (
      await fetch(`${url}/v1/provider-auth/login/${operationId}/events`)
    ).json();
    assert.equal(done.event.type, "complete");
    const newLoginAccess = JSON.parse(await readFile(authPath, "utf8")).agy.access;
    assert.match(newLoginAccess, /^agy-access-\d+-secret$/);

    // Release the stale renewal: it must drop its result and keep the new login.
    await writeFile(gate2, "go");
    const pending2Res = await agyPending2;
    assert.equal(pending2Res.status, 200);
    assert.equal((await pending2Res.json()).accessToken, newLoginAccess);
    const storedFinal = JSON.parse(await readFile(authPath, "utf8")).agy;
    assert.equal(storedFinal.access, newLoginAccess);
    assert.deepEqual(await remainingAgyHomes(authPath), []);
  },
);

test(
  "startup removes stale agy-home-* folders before renewal, only when holding the owner fence",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-stale-"));
    const fake = await createFakeAgy(directory);
    const authPath = join(directory, "authority", "auth.json");
    const authDir = dirname(authPath);
    const staleHome = join(authDir, "agy-home-crashed123");
    await mkdir(join(staleHome, ".gemini", "antigravity-cli"), {
      recursive: true,
      mode: 0o700,
    });
    await writeFile(
      join(
        staleHome,
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token-unified",
      ),
      JSON.stringify({
        token: {
          access_token: "leaked-access",
          refresh_token: "leaked-refresh",
          expiry: "2000-01-01T00:00:00Z",
        },
      }),
      { mode: 0o600 },
    );
    await writeFile(
      authPath,
      JSON.stringify({
        agy: agySeed(
          "agy-access-stale-secret",
          "agy-refresh-stale-secret",
          Date.now() - MINUTE,
        ),
      }),
    );

    // Without the owner fence, startup must leave agy-home-* alone.
    const unfenced = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      ownerGuard: async () => false,
      refreshScheduler: createManualRefreshScheduler(),
      log: () => {},
    });
    await unfenced.close();
    assert.deepEqual(await remainingAgyHomes(authPath), ["agy-home-crashed123"]);

    // With the owner fence, startup deletes agy-home-* before any renewal starts.
    const scheduler = createManualRefreshScheduler();
    const fenced = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      ownerGuard: async () => true,
      refreshScheduler: scheduler,
      log: () => {},
    });
    t.after(async () => {
      await fenced.close();
      await rm(directory, { recursive: true, force: true });
    });
    assert.deepEqual(await remainingAgyHomes(authPath), []);
    await scheduler.fireNext();
    const [usageCall] = await fake.calls();
    assert.ok(
      !usageCall.siblingHomes.includes("agy-home-crashed123"),
      `stale home was still present during renewal: ${JSON.stringify(usageCall.siblingHomes)}`,
    );
  },
);

test(
  "POST /v1/agy/access-token supports refusedSha256 forced renewal with deduplication, 60s cooldown, and never logs the hash",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-refused-"));
    const fake = await createFakeAgy(directory);
    const scheduler = createManualRefreshScheduler();
    const logs = [];
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    await writeFile(
      authPath,
      JSON.stringify({
        agy: agySeed(
          "agy-access-valid-1-secret",
          "agy-refresh-1-secret",
          Date.now() + 50 * MINUTE,
        ),
      }),
    );

    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      refreshScheduler: scheduler,
      log: (line) => logs.push(line),
    });
    const gate = join(directory, "forced-gate");
    t.after(async () => {
      await writeFile(gate, "go").catch(() => {});
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;
    const postToken = (body) =>
      fetch(`${url}/v1/agy/access-token`, {
        method: "POST",
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      });

    // Invalid refusedSha256 is refused with 400 and never echoed or logged.
    const badSentinel = "not-a-valid-sha256-sentinel";
    const bad = await postToken({ refusedSha256: badSentinel });
    assert.equal(bad.status, 400);
    assert.ok(!(await bad.text()).includes(badSentinel));

    // Two concurrent requests with the same matching hash force strictly ONE renewal.
    const hash1 = sha256Hex("agy-access-valid-1-secret");
    await fake.setConfig({ usageMode: "renew", usageGateFile: gate });
    const req1 = postToken({ refusedSha256: hash1 });
    const req2 = postToken({ refusedSha256: hash1 });
    await waitFor(
      async () =>
        (await readdir(fake.stateDir)).includes("usage-started-1"),
      "forced agy usage to start",
    );
    await writeFile(gate, "go");
    const [res1, res2] = await Promise.all([req1, req2]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const [body1, body2] = await Promise.all([res1.json(), res2.json()]);
    assert.equal(body1.accessToken, "agy-access-renewed-1-secret");
    assert.equal(body2.accessToken, "agy-access-renewed-1-secret");
    assert.equal((await fake.calls()).length, 1);

    // A non-matching (already superseded) hash returns the stored token without renewing or hitting cooldown.
    const staleHashRes = await postToken({ refusedSha256: hash1 });
    assert.equal(staleHashRes.status, 200);
    assert.equal((await staleHashRes.json()).accessToken, "agy-access-renewed-1-secret");
    assert.equal((await fake.calls()).length, 1);

    // Matching the current token within 60s answers 503 with a plain message and does not renew.
    const hash2 = sha256Hex("agy-access-renewed-1-secret");
    await fake.setConfig({ usageMode: "renew" });
    const throttled = await postToken({ refusedSha256: hash2 });
    assert.equal(throttled.status, 503);
    const throttledText = await throttled.text();
    assert.ok(!throttledText.includes(hash2));
    assert.equal((await fake.calls()).length, 1);

    // After 60s, another forced renewal is allowed.
    scheduler.time += 60_000;
    const afterCooldown = await postToken({ refusedSha256: hash2 });
    assert.equal(afterCooldown.status, 200);
    assert.equal(
      (await afterCooldown.json()).accessToken,
      "agy-access-renewed-2-secret",
    );
    assert.equal((await fake.calls()).length, 2);

    // Neither hash nor bad sentinel ever appeared in any log line.
    const allLogs = logs.join("\n");
    assert.ok(!allLogs.includes(hash1), "hash1 must not be logged");
    assert.ok(!allLogs.includes(hash2), "hash2 must not be logged");
    assert.ok(!allLogs.includes(badSentinel), "bad sentinel must not be logged");
  },
);

test(
  "closing provider-auth ends a hung agy renewal at once, and keeps the stored login",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-close-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const fake = await createFakeAgy(directory);
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    const agy = agySeed(
      "agy-access-close-secret",
      "agy-refresh-close-secret",
      Date.now() + 5 * MINUTE,
    );
    await writeFile(authPath, JSON.stringify({ agy }));
    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      refreshScheduler: createManualRefreshScheduler(),
      log: () => {},
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const gate = join(directory, "never");
    await fake.setConfig({ usageMode: "renew", usageGateFile: gate });
    const pending = fetch(
      `http://127.0.0.1:${authority.server.address().port}/v1/agy/access-token`,
      { method: "POST" },
    ).catch(() => {});
    await waitFor(
      async () => (await readdir(fake.stateDir)).includes("usage-started-1"),
      "agy usage to hang",
    );
    const started = Date.now();
    await authority.close();
    assert.ok(Date.now() - started < 5_000, `${Date.now() - started} ms`);
    await pending;
    assert.deepEqual(JSON.parse(await readFile(authPath, "utf8")).agy, agy);
    assert.deepEqual(
      (await readdir(dirname(authPath))).filter((name) =>
        name.startsWith("agy-home-"),
      ),
      [],
    );
  },
);

test(
  "POST /v1/agy/access-token returns 401 on permanent renewal refusal and not 401 on timeout",
  { timeout: 30_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "adm-agy-renew-status-"));
    const fake = await createFakeAgy(directory);
    const authPath = join(directory, "authority", "auth.json");
    await mkdir(dirname(authPath), { recursive: true });
    await writeFile(
      authPath,
      JSON.stringify({
        agy: agySeed(
          "agy-access-expiring-secret",
          "agy-refresh-expiring-secret",
          Date.now() + 5 * MINUTE,
        ),
      }),
    );

    const authority = await createProviderAuthAuthority({
      authPath,
      agyBin: fake.scriptPath,
      agyRefreshTimeoutMs: 5_000,
      refreshScheduler: createManualRefreshScheduler(),
      log: () => {},
    });
    t.after(async () => {
      await authority.close();
      await rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      authority.server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${authority.server.address().port}`;

    // 1. A renewal that times out is transient, not a 401.
    await fake.setConfig({ usageMode: "hang" });
    const timedOut = await fetch(`${url}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.notEqual(timedOut.status, 401);
    const timedOutBody = await timedOut.json();
    assert.match(timedOutBody.error.message, /timed out/);

    // 2. A login that Google permanently refused (invalid_grant) is a 401.
    await fake.setConfig({ usageMode: "invalid_grant" });
    const revoked = await fetch(`${url}/v1/agy/access-token`, {
      method: "POST",
    });
    assert.equal(revoked.status, 401);
    const revokedBody = await revoked.json();
    assert.equal(revokedBody.error.code, "PROVIDER_AUTH_REQUIRED");
    assert.match(revokedBody.error.message, /run adm login agy/);
  },
);
