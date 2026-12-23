// CI's verify job is `npm run ci` in the adm-dev image, and the images and CI
// use the same tool versions (ADM-213, ADM-214).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { cleanEnvironment } from "../scripts/ci.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const workflow = YAML.parse(await read(".github/workflows/build.yml"));
const dockerfile = await read("image/Dockerfile");
const argument = (name) => dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

test("verify runs only npm run ci, as a workspace's user in a pinned adm-dev image, and installs no tools", () => {
  const { verify } = workflow.jobs;
  assert.match(verify.container.image, /^ghcr\.io\/nwylynko\/agentic-dev-machines\/adm-dev:sha-[0-9a-f]{12}@sha256:[0-9a-f]{64}$/);
  // Any other step belongs in scripts/ci.mjs or, for a tool, in image/Dockerfile.
  assert.deepEqual(
    verify.steps.map((step) => step.run ?? step.uses.split("@")[0]),
    [
      "actions/checkout",
      "actions/cache",
      "Swatinem/rust-cache",
      "install -d /workspace && chown -R node:node . /workspace /var/lib/adm-node-cache /var/lib/adm-scratch",
      "npm run ci",
    ],
  );
  assert.equal(verify.steps.at(-1).shell, "setpriv --reuid=node --regid=node --init-groups env HOME=/home/node bash -e {0}");
  for (const step of verify.steps) assert.equal(step.env, undefined, "npm run ci drops a step's env");
  // Pull requests run it on a public repository: read access, no secrets.
  assert.equal(verify.permissions, undefined);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|github\.token/);
});

test("the images and CI name the same Rust, Go and Node", async () => {
  const rust = (await read("rust-toolchain.toml")).match(/^channel = "(\d+\.\d+\.\d+)"$/m)?.[1];
  assert.ok(rust, "rust-toolchain.toml pins an exact version");
  assert.equal(argument("RUST_VERSION"), rust);
  const go = (await read("packages/repositories/go.mod")).match(/^go (\d+\.\d+\.\d+)$/m)?.[1];
  assert.ok(go, "go.mod names an exact version");
  assert.equal(argument("GO_VERSION"), go);
  assert.equal(argument("NODE_VERSION"), workflow.env.NODE_VERSION);

  // And nothing names a version of its own.
  const bases = [...dockerfile.matchAll(/(?:^FROM |--from=)((?:rust|golang|node):\S+)/gm)].map((match) => match[1]);
  assert.ok(bases.length >= 5);
  for (const base of bases) assert.match(base, /^(rust:\$\{RUST_VERSION\}|golang:\$\{GO_VERSION\}|node:\$\{NODE_VERSION\})-bookworm$/);
  for (const [name, job] of Object.entries(workflow.jobs))
    for (const step of job.steps) {
      if (step.uses?.startsWith("actions/setup-node@"))
        assert.equal(step.with["node-version"], "${{ env.NODE_VERSION }}", name);
      if (step.uses?.startsWith("actions/setup-go@"))
        assert.equal(step.with["go-version-file"], "packages/repositories/go.mod", name);
      assert.doesNotMatch(step.uses ?? "", /rust-toolchain/, `${name}: rustup reads rust-toolchain.toml`);
    }
});

test("npm run ci hides the workspace's own variables, hook and logins from the tests", () => {
  const environment = cleanEnvironment(
    {
      PATH: "/usr/bin",
      SHELL: "/usr/bin/zsh",
      LANG: "C.UTF-8",
      HOME: "/home/node",
      HTTPS_PROXY: "http://proxy",
      GOCACHE: "/var/lib/adm-node-cache/go-build",
      ADM_LIFECYCLE_URL: "http://lifecycle",
      ADM_POD_UID: "pod",
      BASH_ENV: "/usr/local/share/adm/infisical-env.sh",
      INFISICAL_TOKEN: "x",
      GH_TOKEN: "x",
      ANTHROPIC_API_KEY: "x",
      CLAUDE_CONFIG_DIR: "/workspace/.adm/claude/config",
      NODE_PATH: "/opt/adm/node_modules",
      TMUX: "/tmp/tmux",
    },
    "/home/node",
    "/tmp/empty",
  );
  assert.deepEqual(environment, {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    HTTPS_PROXY: "http://proxy",
    CI: "true",
    SHELL: "/bin/bash",
    HOME: "/tmp/empty",
    CARGO_HOME: "/home/node/.cargo",
    RUSTUP_HOME: "/home/node/.rustup",
    GOPATH: "/home/node/go",
    GOCACHE: "/var/lib/adm-node-cache/go-build",
    GOMODCACHE: "/home/node/go/pkg/mod",
    npm_config_cache: "/home/node/.npm",
  });
});

// In adm-code every new zsh runs adm-infisical-token (/etc/zsh/zshenv).
test("a shell the tests start from $SHELL under npm run ci has no INFISICAL_TOKEN", async (t) => {
  const bin = await mkdtemp(join(tmpdir(), "adm-ci-hook-"));
  t.after(() => rm(bin, { recursive: true }));
  await writeFile(join(bin, "adm-infisical-token"), "#!/bin/sh\necho from-the-hook\n", { mode: 0o755 });
  const env = cleanEnvironment({ ...process.env, PATH: `${bin}:${process.env.PATH}`, SHELL: "/usr/bin/zsh" }, "/home/node", bin);
  assert.equal(execFileSync(env.SHELL, ["-c", 'printf %s "${INFISICAL_TOKEN-none}"'], { env, encoding: "utf8" }), "none");
});
