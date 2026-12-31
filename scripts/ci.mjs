#!/usr/bin/env node
// Runs every check a commit has to pass before it is built into a release, and
// stops at the first failure: `npm run ci` (ADM-213). CI's `verify` job runs
// this same command in the adm-dev image (ADM-214).
//
// It installs no system tools: the adm-dev image has them all. It downloads
// what the lockfiles and the scripts themselves pin.
//
// Tests that Déjà vu knows have passed on this commit are left out (ADM-242,
// "Déjà vu" in AGENTS.md), once the switch useDejavu in scripts/ci-plan.mjs is on.
// `npm run ci -- --rerun` runs recorded failures again,
// and `npm run ci -- --no-skip`, which main uses, leaves nothing out.
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { useDejavu } from "./ci-plan.mjs";

// A step with `dejavu` is an npm script that runs suites through Déjà vu.
export const steps = [
  { run: "npm ci" },
  { run: "npm run test:pi-patch", dejavu: true },
  { run: "CGO_ENABLED=0 go build -C packages/repositories -trimpath -ldflags='-s -w' -o /tmp/adm-repositories ." },
  // Both fail on a known vulnerability, so a new advisory can fail a commit
  // that passed before. govulncheck counts only code that is reachable.
  { run: "npm run audit:go" },
  { run: "npm run audit:rust" },
  { run: "cargo fmt --check" },
  { run: "cargo clippy --all-targets -- -D warnings" },
  // The Node tests start target/debug/adm. The Rust tests build it too, but not
  // when all of them are left out.
  { run: "cargo build" },
  { run: "npm run test:rust", dejavu: true },
  { run: "npm run check" },
  { run: "npm test", dejavu: true },
  { run: "npm run test:install", dejavu: true },
  { run: "npm run test:publish", dejavu: true },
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

// Only the steps with `dejavu` get these. `dejavu` and scripts/dejavu take them
// away again before a test starts (tests/dejavu.test.mjs).
export const login = ["DEJAVU_TOKEN", "DEJAVU_URL", "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];

// Each needs a cluster of its own: jobs of build.yml and cluster-tests.yml run
// them (scripts/run-cluster-suite.mjs), and this doesn't.
export const clusterSuites = ["workspaces", "queue", "storage"];

// These test what build.yml's jobs image and repositories have just
// built, so npm run ci doesn't run them either (ADM-304). On another machine that
// could be an old build, so only a workflow records them (scripts/run-suites.mjs).
export const builtSuites = ["images", "repositories"];
export const jobSuites = [...clusterSuites, ...builtSuites];

// What these suites use that Git ignores: target/debug/adm, and node_modules/.
// scripts/run-suites.mjs makes it again before it records their results (ADM-332).
export const programSuites = ["node"];
export const packageSuites = ["pi-patch", "node", "terminal", "publish"];

const root = fileURLToPath(new URL("..", import.meta.url));

function programOnPath(name) {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    try {
      accessSync(join(folder, name), constants.X_OK);
      return join(folder, name);
    } catch {
      // Not in this folder.
    }
  }
}

/** Keeps what `dejavu` says of each suite that runs with `env`. */
export function watchDejavu(env) {
  const folder = mkdtempSync(join(tmpdir(), "adm-ci-verdicts-"));
  const verdicts = join(folder, "verdicts");
  // With the switch off, or without the command, the plain test commands run.
  const dejavu = useDejavu && programOnPath("dejavu");
  return {
    env: dejavu
      ? { ...env, PATH: `${join(root, "scripts/dejavu-verdict")}${delimiter}${env.PATH}`, DEJAVU_PROGRAM: dejavu, DEJAVU_VERDICTS: verdicts }
      : env,
    // Whether it said of every suite that it passed with nothing left out.
    // Anything else, also a missing answer, counts as no.
    leftNothingOut(suites) {
      if (!dejavu) return true;
      const said = existsSync(verdicts) ? readFileSync(verdicts, "utf8").trimEnd().split("\n") : [];
      return said.length === suites && said.every((line) => /^dejavu-verdict-1 passed exit=0 ran=[1-9]\d* skipped=0$/.test(line));
    },
    // Whether it gave a passing verdict for every suite and left at least one test out.
    leftTestsOut(suites) {
      if (!dejavu) return false;
      const said = existsSync(verdicts) ? readFileSync(verdicts, "utf8").trimEnd().split("\n") : [];
      return (
        said.length === suites &&
        said.every((line) => /^dejavu-verdict-1 passed exit=0 ran=\d+ skipped=\d+$/.test(line) && !line.endsWith(" ran=0 skipped=0")) &&
        said.some((line) => / skipped=[1-9]\d*$/.test(line))
      );
    },
    stop: () => rmSync(folder, { recursive: true, force: true }),
  };
}

/** Returns the exit status. */
export function runCi(steps, options) {
  const wrong = options.find((option) => !["--rerun", "--no-skip"].includes(option));
  if (wrong) throw new Error(`npm run ci takes --rerun or --no-skip, not ${wrong}`);
  // GitHub's "Re-run jobs" is the deliberate step that --rerun is elsewhere.
  if (Number(process.env.GITHUB_RUN_ATTEMPT) > 1) options = [...options, "--rerun"];

  // The tree that ran in full, for CI's `tested` job. An earlier run's goes first.
  const record = join(root, "target/ci-ran-every-test");
  rmSync(record, { force: true });
  const tree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();

  const home = mkdtempSync(join(tmpdir(), "adm-ci-home-"));
  const env = cleanEnvironment(process.env, homedir(), home);
  const dejavuEnv = { ...env };
  // scripts/dejavu compares DEV_IMAGE with .dev-image (ADM-303).
  if (useDejavu)
    for (const name of [...login, "DEV_IMAGE"]) if (process.env[name]) dejavuEnv[name] = process.env[name];
  const dejavu = watchDejavu(dejavuEnv);
  let failed, ending;
  try {
    for (const step of steps) {
      const command = step.dejavu && options.length ? `${step.run} -- ${options.join(" ")}` : step.run;
      console.log(`\n==> ${command}`);
      const start = Date.now();
      const { status, signal } = spawnSync("bash", ["-e", "-o", "pipefail", "-c", command], {
        cwd: root,
        env: step.dejavu ? dejavu.env : env,
        stdio: "inherit",
      });
      const seconds = Math.round((Date.now() - start) / 1000);
      if (status !== 0) {
        failed = `${command} (${signal ?? `exit ${status}`}, ${seconds} s)`;
        break;
      }
      console.log(`==> passed in ${seconds} s: ${command}`);
    }
    if (!failed) {
      const { suites } = JSON.parse(readFileSync(join(root, "dejavu.json"), "utf8"));
      const count = Object.keys(suites).filter((name) => !jobSuites.includes(name)).length;
      if (dejavu.leftNothingOut(count)) {
        mkdirSync(join(root, "target"), { recursive: true });
        writeFileSync(record, tree);
        ending = "ci passed, with every test run";
      } else if (dejavu.leftTestsOut(count)) {
        ending = "ci passed, without the tests that had passed on this code before";
      } else {
        ending = "ci passed, without a verdict from dejavu for every suite";
      }
    }
  } finally {
    dejavu.stop();
    // Go's module cache is read-only, but it is never in here.
    rmSync(home, { recursive: true, force: true });
  }
  if (failed) {
    console.error(`\nci failed: ${failed}`);
    return 1;
  }
  console.log(`\n${ending}`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = runCi(steps, process.argv.slice(2));
