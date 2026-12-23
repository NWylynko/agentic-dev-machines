#!/usr/bin/env node
// Runs every check a commit has to pass before it is built into a release, and
// stops at the first failure: `npm run ci` (ADM-213). CI's `verify` job runs
// this same command in the adm-dev image (ADM-214).
//
// It installs no system tools: the adm-dev image has them all. It downloads
// what the lockfiles and the scripts themselves pin.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const steps = [
  "npm ci",
  "npm run test:pi-patch",
  "CGO_ENABLED=0 go build -C packages/repositories -trimpath -ldflags='-s -w' -o /tmp/adm-repositories .",
  // Both fail on a known vulnerability, so a new advisory can fail a commit
  // that passed before. govulncheck counts only code that is reachable.
  "npm run audit:go",
  "npm run audit:rust",
  "cargo fmt --check",
  "cargo clippy --all-targets -- -D warnings",
  "cargo test",
  "npm run check",
  "npm test",
  "npm run test:install",
  "npm run test:publish",
];

// Kept from the caller: how to find tools, reach the network and draw. All
// else is dropped, so a workspace's ADM_* variables, NODE_PATH, Infisical hook
// (BASH_ENV), agent session and tokens never reach a test. SHELL is bash: in a
// workspace it is zsh, whose /etc/zsh/zshenv runs that hook in every zsh.
const kept =
  /^(PATH|USER|LOGNAME|LANG|LC_\w+|TERM|TZ|TMPDIR|CARGO_TERM_COLOR|(https?|no|all)_proxy|(HTTPS?|NO|ALL)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR))$/;

// `home` is an empty folder in place of the caller's, whose logins and
// settings a CI runner doesn't have. Tools and caches stay where they are.
export function cleanEnvironment(environment, realHome, home) {
  const clean = Object.fromEntries(Object.entries(environment).filter(([name]) => kept.test(name)));
  const cache = environment.XDG_CACHE_HOME || join(realHome, ".cache");
  const go = environment.GOPATH || join(realHome, "go");
  return {
    ...clean,
    CI: "true",
    SHELL: "/bin/bash",
    HOME: home,
    CARGO_HOME: environment.CARGO_HOME || join(realHome, ".cargo"),
    RUSTUP_HOME: environment.RUSTUP_HOME || join(realHome, ".rustup"),
    GOPATH: go,
    GOCACHE: environment.GOCACHE || join(cache, "go-build"),
    GOMODCACHE: environment.GOMODCACHE || join(go, "pkg/mod"),
    npm_config_cache: environment.npm_config_cache || join(realHome, ".npm"),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = mkdtempSync(join(tmpdir(), "adm-ci-home-"));
  const env = cleanEnvironment(process.env, homedir(), home);
  let failed;
  try {
    for (const step of steps) {
      console.log(`\n==> ${step}`);
      const start = Date.now();
      const { status, signal } = spawnSync("bash", ["-e", "-o", "pipefail", "-c", step], {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env,
        stdio: "inherit",
      });
      const seconds = Math.round((Date.now() - start) / 1000);
      if (status !== 0) {
        failed = `${step} (${signal ?? `exit ${status}`}, ${seconds} s)`;
        break;
      }
      console.log(`==> passed in ${seconds} s: ${step}`);
    }
  } finally {
    // Go's module cache is read-only, but it is never in here.
    rmSync(home, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`\nci failed: ${failed}`);
    process.exit(1);
  }
  console.log("\nci passed");
}
