// CI's verify job is `npm run ci` in the adm-dev image, and the images and CI
// use the same tool versions (ADM-213, ADM-214).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { cleanEnvironment, jobSuites } from "../scripts/ci.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const workflow = YAML.parse(await read(".github/workflows/build.yml"));
const dockerfile = await read("image/Dockerfile");
const dejavu = await read("dejavu.json");
const { verify } = workflow.jobs;
const [checkout, ask, , , give, ci, say] = verify.steps;
const argument = (name) => dockerfile.match(new RegExp(`^ARG ${name}=(\\S+)$`, "m"))?.[1];

test("verify asks Déjà vu, then runs only npm run ci, as a workspace's user in a pinned adm-dev image, and installs no tools", () => {
  // The image .dev-image names, through plan, and DEV_IMAGE says the same (ADM-303).
  assert.equal(workflow.jobs.plan.outputs["dev-image"], "${{ steps.plan.outputs.dev-image }}");
  assert.equal(verify.container.image, "${{ needs.plan.outputs.dev-image }}");
  assert.deepEqual(verify.container.env, { DEV_IMAGE: verify.container.image });
  assert.doesNotMatch(JSON.stringify(verify.steps), /dev-image/, "a shell gets it only as DEV_IMAGE");
  assert.deepEqual(verify.needs, "plan");
  // Any other step belongs in scripts/ci.mjs or, for a tool, in image/Dockerfile.
  assert.deepEqual(
    verify.steps.map((step) => step.run ?? step.uses.split("@")[0]),
    [
      "actions/checkout",
      "NWylynko/deja-vu",
      "actions/cache",
      "Swatinem/rust-cache",
      give.run,
      ci.run,
      say.run,
    ],
  );
  assert.match(give.run, /^install -d \/workspace\nchown -R node:node \. \/workspace \/var\/lib\/adm-node-cache \/var\/lib\/adm-scratch\n/m);
  assert.equal(ci.shell, "setpriv --reuid=node --regid=node --init-groups env HOME=/home/node bash -e {0}");
  // Git trusts the runner's checkout for the action's root, and nothing else is set.
  const git = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" };
  for (const step of verify.steps) assert.deepEqual(step.env, step === ask ? git : undefined, "npm run ci drops a step's env");
  // No answer of Déjà vu leaves out a step: npm run ci also has checks that it doesn't know.
  // Only the switch leaves out one, the question itself.
  for (const step of verify.steps) {
    assert.equal(step["continue-on-error"], undefined);
    assert.equal(step.if, step === ask ? "needs.plan.outputs.dejavu == 'true'" : undefined);
  }
  assert.deepEqual(ask.with.suites.split(","), Object.keys(JSON.parse(dejavu).suites).filter((name) => !jobSuites.includes(name)));
  // Pull requests run it on a public repository: read access and Déjà vu's login, no secrets.
  assert.deepEqual(verify.permissions, { contents: "read", "id-token": "write" });
  assert.doesNotMatch(JSON.stringify(verify), /secrets\.|github\.token/);
});

// GitHub's `A && B || C` means the same in JavaScript.
const evaluate = (text, github, dejavu) =>
  text.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => new Function("github", "needs", `return ${expression}`)(github, { plan: { outputs: { dejavu, commit: "" } } }) ?? "");

test("with the switch on, a pull request tests the branch's own commit and may skip; every other run tests its own commit in full", async () => {
  const pull = { event_name: "pull_request", event: { pull_request: { head: { sha: "abc" } } } };
  const others = ["push", "schedule", "workflow_dispatch"].map((event_name) => ({ event_name, event: { pull_request: {} } }));
  assert.equal(evaluate(checkout.with.ref, pull, "true"), "abc");
  // Off, or no answer from plan: the merge with main.
  for (const off of ["false", undefined]) assert.equal(evaluate(checkout.with.ref, pull, off), "", "checkout's default");
  assert.equal(evaluate(ci.run, pull).trim(), "npm run ci");
  for (const github of others) {
    for (const dejavu of ["true", "false"])
      assert.equal(evaluate(checkout.with.ref.replace(".head.sha", ".head?.sha"), github, dejavu), "", "checkout's default");
    assert.equal(evaluate(ci.run, github).trim(), "npm run ci -- --no-skip", github.event_name);
  }
  // The images and binaries are the cluster's, so all test one commit. The other
  // jobs judge what lands on main.
  const tested = ["verify", "image", "binaries", "cluster"];
  for (const [name, job] of Object.entries(workflow.jobs))
    for (const step of job.steps)
      if (step.uses?.startsWith("actions/checkout@")) {
        // A release run's commit is picked by plan (tests/ci-plan.test.mjs).
        const picked = ["repositories", "release"].includes(name) ? "${{ needs.plan.outputs.commit }}" : undefined;
        assert.equal(step.with.ref, tested.includes(name) ? checkout.with.ref : picked, name);
      }
});

test("verify names the branch for Déjà vu, and hands on the tree only if npm run ci ran every test", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "adm-verify-"));
  t.after(() => rm(folder, { recursive: true }));
  const project = join(folder, "project"), bin = join(folder, "bin"), output = join(folder, "output");
  await mkdir(join(project, "target"), { recursive: true });
  await mkdir(bin);
  for (const name of ["install", "chown"]) await writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${folder}/log"\n`, { mode: 0o755 });
  await writeFile(join(bin, "dejavu"), "", { mode: 0o755 });
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: project, encoding: "utf8" }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  git("checkout", "-q", "--detach");
  const run = (step, more) => execFileSync("bash", ["-e", "-c", step.run], { cwd: project, env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_OUTPUT: output, ...more } });

  // Without the command, so with the switch off, the checkout stays as it was.
  await rm(join(bin, "dejavu"));
  run(give, { GITHUB_HEAD_REF: "agent/x" });
  assert.throws(() => git("symbolic-ref", "-q", "HEAD"));
  await writeFile(join(bin, "dejavu"), "", { mode: 0o755 });

  run(give, { GITHUB_HEAD_REF: "agent/x-$(id)" });
  assert.equal(git("symbolic-ref", "--short", "HEAD"), "agent/x-$(id)");
  assert.ok((await readFile(join(folder, "log"), "utf8")).includes(`chown -R node:node ${bin}\n`), "node can start the command that the action installed");
  git("checkout", "-q", "--detach");
  run(give, { GITHUB_HEAD_REF: "" });
  assert.throws(() => git("symbolic-ref", "-q", "HEAD"), "a push has its own branch or tag");

  assert.equal(verify.outputs["fully-tested-tree"], `\${{ steps.${say.id}.outputs.tree }}`);
  await writeFile(output, "");
  run(say);
  assert.equal(await readFile(output, "utf8"), "", "a branch from before ADM-242, or tests left out");
  await writeFile(join(project, "target/ci-ran-every-test"), "abc");
  run(say);
  assert.equal(await readFile(output, "utf8"), "tree=abc\n");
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

test("the Rust tests' Kubernetes API is the version of the cluster tests' k3s", async () => {
  const k3s = (await read("tests/cluster/up.sh")).match(/^K3S_VERSION=v(\d+\.\d+\.\d+)\+k3s\d+$/m)?.[1];
  assert.ok(k3s, "tests/cluster/up.sh pins an exact version");
  assert.equal(argument("KUBERNETES_VERSION"), k3s);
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

// ADM-168: what has moved to kube-rs stays there. The CLI keeps kubectl.
test("the lifecycle's Lease and the failover sweep use kube-rs, not kubectl", async () => {
  for (const file of ["src/cluster.rs", "src/lease.rs", "src/failover.rs"]) {
    const code = (await read(file)).replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /kubectl/, file);
  }
});

test("what the lifecycle reads for a request uses kube-rs, not kubectl", async () => {
  const runs = /\bkubectl(_bounded|_for_list)?\(/g;
  for (const file of ["src/claude_login.rs", "src/manager_messages.rs"]) {
    assert.doesNotMatch(await read(file), runs, file);
  }
  // The one left is the CLI's, for the operator's token.
  assert.equal((await read("src/lifecycle.rs")).match(runs)?.length, 1);
});
