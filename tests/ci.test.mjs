// CI's verify job, `npm run ci` and the images use the same steps and the same
// tool versions (ADM-213).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import YAML from "yaml";
import { cleanEnvironment, steps } from "../scripts/ci.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const workflow = YAML.parse(await read(".github/workflows/build.yml"));
const dockerfile = await read("image/Dockerfile");
const argument = (name) => dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

test("npm run ci runs exactly what the verify job runs, in its order", () => {
  const runs = workflow.jobs.verify.steps.map((step) => step.run).filter(Boolean);
  const first = runs.indexOf(steps[0]);
  assert.deepEqual(runs.slice(first), steps);
  // Before them, verify only sets up its machine. Anything else belongs in both.
  assert.equal(first, 2, "only the Rust toolchain and the system packages come before the shared steps");
  assert.equal(runs[0], "rustup toolchain install");
  assert.match(runs[1], /apt-get install/);
  for (const step of workflow.jobs.verify.steps) assert.equal(step.env, undefined, "a step's env would not reach npm run ci");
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
    HOME: "/tmp/empty",
    CARGO_HOME: "/home/node/.cargo",
    RUSTUP_HOME: "/home/node/.rustup",
    GOPATH: "/home/node/go",
    GOCACHE: "/var/lib/adm-node-cache/go-build",
    GOMODCACHE: "/home/node/go/pkg/mod",
    npm_config_cache: "/home/node/.npm",
  });
});
