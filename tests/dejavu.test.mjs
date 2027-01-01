// `npm run ci` leaves out the tests that Déjà vu knows have passed on this code,
// says for certain when it left none out, and shows no test the login (ADM-242).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, matchesGlob, resolve } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { builtSuites, clusterSuites, jobSuites, packageSuites, programSuites, steps } from "../scripts/ci.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const { suites } = JSON.parse(await read("dejavu.json"));
const repository = resolve(import.meta.dirname, "..");

// The real command, not the one `npm run ci` puts in front of it.
const folders = process.env.PATH.split(delimiter).filter((folder) => folder && resolve(folder) !== join(repository, "scripts/dejavu-verdict"));
const works = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const dejavuFolder = folders.find((folder) => works(join(folder, "dejavu")));
const pathWithoutDejavu = folders.filter((folder) => !existsSync(join(folder, "dejavu"))).join(delimiter);

// The image the small project names in .dev-image, and another build of it.
const devImage = `ghcr.io/example/dev:sha-1@sha256:${"0a".repeat(32)}`;
const otherBuild = `ghcr.io/example/dev@sha256:${"0b".repeat(32)}`;

const LOGIN = "the-login-no-test-may-see";

// Déjà vu's service and GitHub's login, as far as `dejavu` uses them.
async function startService(t) {
  const runs = [];
  const service = { runs, down: false, requests: 0, audiences: [] };
  const server = createServer(async (request, response) => {
    service.requests++;
    let body = "";
    for await (const part of request) body += part;
    const { pathname, searchParams } = new URL(request.url, "http://service");
    const answer = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (service.down) return answer(503, {});
    if (request.headers.authorization !== `Bearer ${LOGIN}`) return answer(401, {});
    if (pathname === "/github") {
      // A login that `dejavu` asks for must be of no use to any other service.
      service.audiences.push(...searchParams.getAll("audience"));
      return answer(200, { value: LOGIN });
    }
    if (request.method === "POST") {
      runs.push({ ...JSON.parse(body), at: new Date().toISOString() });
      return answer(201, {});
    }
    const known = new Map();
    for (const run of runs)
      for (const { name, outcome } of run.results)
        if (run.rerun || known.get(name)?.outcome !== "failed")
          known.set(name, { name, outcome, runId: run.id, commit: run.commit, recordedAt: run.at });
    answer(200, { now: new Date().toISOString(), complete: runs.some((run) => run.completion === "complete"), results: [...known.values()] });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.closeAllConnections() ?? server.close());
  service.url = `http://127.0.0.1:${server.address().port}`;
  return service;
}

// A small project with ADM's own scripts: a step of its own, then a suite of
// two tests. All three write down the environment they see.
// `useDejavu` is the switch in scripts/ci-plan.mjs.
async function startProject(t, { useDejavu = true } = {}) {
  const folder = await mkdtemp(join(tmpdir(), "adm-dejavu-"));
  t.after(() => rm(folder, { recursive: true }));
  const project = join(folder, "project"), seen = join(folder, "seen");
  await mkdir(join(project, "scripts"), { recursive: true });
  for (const path of ["ci.mjs", "ci-plan.mjs", "run-suites.mjs", "run-cluster-suite.mjs", "dejavu", "dejavu-verdict"])
    await cp(join(repository, "scripts", path), join(project, "scripts", path), { recursive: true });
  await mkdir(join(project, "tests/cluster"), { recursive: true });
  await cp(join(repository, "tests/cluster/one-start.mjs"), join(project, "tests/cluster/one-start.mjs"));
  const switchLine = /^export const useDejavu = (true|false);$/m;
  const planner = await readFile(join(project, "scripts/ci-plan.mjs"), "utf8");
  assert.match(planner, switchLine);
  await writeFile(join(project, "scripts/ci-plan.mjs"), planner.replace(switchLine, `export const useDejavu = ${useDejavu};`));
  const write = `import { writeFileSync } from "node:fs";\nconst see = (name) => writeFileSync(${JSON.stringify(seen)} + "-" + name, JSON.stringify(process.env));\n`;
  await writeFile(join(project, "step.mjs"), `${write}see("step");\n`);
  await writeFile(
    join(project, "a.test.mjs"),
    `import "./tests/cluster/one-start.mjs";\n${write}import { existsSync } from "node:fs";\nimport { test } from "node:test";\ntest("one", () => see("one"));\ntest("two", () => { see("two"); if (existsSync(${JSON.stringify(join(folder, "break"))})) throw new Error("broken"); });\n`,
  );
  await writeFile(join(project, ".gitignore"), "/target/\n");
  await writeFile(join(project, ".dev-image"), `${devImage}\n`);
  await writeFile(join(project, "package.json"), JSON.stringify({ type: "module", scripts: { suite: "node scripts/run-suites.mjs small" } }));
  const command = ["node", "--test", "*.test.mjs"], language = `node@${process.versions.node}`;
  const cluster = { command, language, max_age_hours: 24 };
  await writeFile(
    join(project, "dejavu.json"),
    JSON.stringify({ suites: { small: { command, language }, workspaces: cluster, queue: { ...cluster, one_result: true }, storage: cluster, ...Object.fromEntries(builtSuites.map((name) => [name, cluster])) } }),
  );
  await writeFile(
    join(project, "run.mjs"),
    `import { runCi } from "./scripts/ci.mjs";\nprocess.exitCode = runCi([{ run: "node step.mjs" }, { run: "npm run suite", dejavu: true }], process.argv.slice(2));\n`,
  );
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: project, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "agent/small");
  git("add", ".");
  git("commit", "-qm", "small");
  return {
    folder,
    project,
    git,
    tree: git("rev-parse", "HEAD^{tree}"),
    // In the image that .dev-image names, unless `env` says otherwise.
    async ci({ args = [], env, ...more }) {
      const result = await this.run(["node", "run.mjs", ...args], { ...more, env: { DEV_IMAGE: devImage, ...env } });
      assert.deepEqual(result.seen.filter((name) => name.startsWith("GITHUB_")), [], result.output);
      return result;
    },
    // As the job of a cluster part does, on GitHub's machine: not in that image. `handedOn` is the tree it says it ran in full.
    async part(name, { args = [], env, ...more }) {
      const output = join(folder, "github-output");
      await writeFile(output, "");
      const result = await this.run(["node", "scripts/run-cluster-suite.mjs", name, ...args], { ...more, env: { ...env, GITHUB_OUTPUT: output } });
      return { ...result, handedOn: await readFile(output, "utf8") };
    },
    async run([command, ...args], { path, env }) {
      for (const name of await readdir(folder)) if (name.startsWith("seen-")) await rm(join(folder, name));
      const child = spawn(command, args, { cwd: project, env: { HOME: folder, PATH: path, ...env } });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (output += text));
      const [status] = await once(child, "close");
      const ran = {};
      for (const name of await readdir(folder))
        if (name.startsWith("seen-")) ran[name.slice(5)] = JSON.parse(readFileSync(join(folder, name), "utf8"));
      for (const [name, environment] of Object.entries(ran)) {
        assert.doesNotMatch(JSON.stringify(environment), new RegExp(LOGIN), `${name} sees the login\n${output}`);
        assert.deepEqual(Object.keys(environment).filter((key) => /^(DEJAVU_(TOKEN|URL)$|ACTIONS_)/.test(key)), [], `${name}\n${output}`);
      }
      const record = join(project, "target/ci-ran-every-test");
      const seen = Object.values(ran).flatMap(Object.keys);
      return { status, output, seen, ran: Object.keys(ran).sort(), everyTestRan: existsSync(record) ? readFileSync(record, "utf8") : undefined };
    },
  };
}

const all = ["one", "step", "two"];
const lastLine = (output) => output.trimEnd().split("\n").at(-1);
// As in a workspace, and as in CI's verify.
const logins = {
  "a token": (url) => ({ DEJAVU_URL: url, DEJAVU_TOKEN: LOGIN }),
  "GitHub's login": (url) => ({ DEJAVU_URL: url, ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/github?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: LOGIN, GITHUB_ACTIONS: "true", GITHUB_RUN_ATTEMPT: "1" }),
};

test("without the dejavu command, npm run ci runs every test, and none sees the login", async (t) => {
  const project = await startProject(t);
  for (const login of Object.values(logins)) {
    const { status, output, ran, everyTestRan } = await project.ci({ path: pathWithoutDejavu, env: login("http://127.0.0.1:9") });
    assert.equal(status, 0, output);
    assert.deepEqual(ran, all);
    assert.equal(everyTestRan, project.tree);
    assert.match(output, /nothing is recorded/);
  }
});

test("with dejavu but no login, npm run ci runs every test and says that nothing is recorded", { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
  const project = await startProject(t);
  const { status, output, ran, everyTestRan } = await project.ci({ path: `${dejavuFolder}${delimiter}${pathWithoutDejavu}` });
  assert.equal(status, 0, output);
  assert.deepEqual(ran, all);
  assert.equal(everyTestRan, project.tree);
  assert.match(output, /no DEJAVU_TOKEN[^]*nothing is recorded/);
});

for (const [kind, login] of Object.entries(logins))
  test(`with dejavu and ${kind}, npm run ci leaves out what passed, and no test sees the login`, { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
    const service = await startService(t), project = await startProject(t);
    const env = login(service.url);
    const ci = (more = {}) => project.ci({ path: `${dejavuFolder}${delimiter}${pathWithoutDejavu}`, ...more, env: { ...env, ...more.env } });
    const breakIt = join(project.folder, "break");

    const first = await ci();
    assert.equal(first.status, 0, first.output);
    assert.deepEqual(first.ran, all);
    assert.equal(first.everyTestRan, project.tree);
    assert.equal(lastLine(first.output), "ci passed, with every test run");
    assert.equal(service.runs[0].branch, "agent/small");
    assert.equal(service.runs[0].tree, project.tree);

    const second = await ci();
    assert.equal(second.status, 0, second.output);
    assert.deepEqual(second.ran, ["step"], second.output);
    assert.equal(second.everyTestRan, undefined, "a run that left tests out never counts as a full one");
    assert.equal(lastLine(second.output), "ci passed, without the tests that had passed on this code before");

    // Some passed: the rest runs, and that is no full run either.
    service.runs[0].completion = "incomplete";
    service.runs[0].results.splice(service.runs[0].results.findIndex(({ name }) => name.endsWith(" two")), 1);
    const partly = await ci();
    assert.equal(partly.status, 0, partly.output);
    assert.deepEqual(partly.ran, ["step", "two"], partly.output);
    assert.equal(partly.everyTestRan, undefined);
    assert.equal(lastLine(partly.output), "ci passed, without the tests that had passed on this code before");

    const full = await ci({ args: ["--no-skip"] });
    assert.equal(full.status, 0, full.output);
    assert.deepEqual(full.ran, all, "main leaves nothing out");
    assert.equal(full.everyTestRan, project.tree);
    assert.equal(lastLine(full.output), "ci passed, with every test run");

    // A failure is recorded once, stops the next run at once, and runs again only on purpose.
    await writeFile(breakIt, "");
    assert.equal((await ci({ args: ["--no-skip"] })).status, 1);
    await rm(breakIt);
    const known = await ci();
    assert.equal(known.status, 1);
    assert.deepEqual(known.ran, ["step"]);
    assert.equal(known.everyTestRan, undefined);
    assert.match(known.output, /two already failed on this code/);
    const again = await ci(kind === "a token" ? { args: ["--rerun"] } : { env: { GITHUB_RUN_ATTEMPT: "2" } });
    assert.equal(again.status, 0, again.output);
    assert.ok(again.ran.includes("two"));

    service.down = true;
    const down = await ci();
    assert.equal(down.status, 0, down.output);
    assert.deepEqual(down.ran, all);
    assert.equal(down.everyTestRan, project.tree);
    assert.equal(lastLine(down.output), "ci passed, with every test run");
  });

// ADM-303: Déjà vu doesn't compare images, so a workspace on another build
// neither uses its results nor adds to them. The tests still run.
test("in another image than .dev-image names, npm run ci runs every test and tells Déjà vu nothing", { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
  const service = await startService(t), project = await startProject(t);
  const path = `${dejavuFolder}${delimiter}${pathWithoutDejavu}`;
  const login = logins["a token"](service.url);
  assert.equal((await project.ci({ path, env: login })).status, 0);
  assert.equal(service.runs.length, 1);
  const before = service.requests;
  for (const DEV_IMAGE of [otherBuild, "ghcr.io/example/dev:sha-1", ""]) {
    const { status, output, ran, everyTestRan } = await project.ci({ path, env: { ...login, DEV_IMAGE } });
    assert.equal(status, 0, output);
    assert.deepEqual(ran, all, output);
    assert.equal(everyTestRan, undefined, output);
    assert.match(output, /nothing is saved/);
    assert.equal(lastLine(output), "ci passed, without a verdict from dejavu for every suite");
  }
  assert.equal(service.requests, before);
  const sameBuild = await project.ci({ path, env: { ...login, DEV_IMAGE: devImage.replace(":sha-1", "") } });
  assert.deepEqual(sameBuild.ran, ["step"], sameBuild.output);
  assert.equal(sameBuild.everyTestRan, undefined, sameBuild.output);
  assert.equal(lastLine(sameBuild.output), "ci passed, without the tests that had passed on this code before");
});

// ADM-349: without verdicts from dejavu, npm run ci doesn't record a full run,
// and its last line doesn't claim that tests were left out.
test("when dejavu gives no verdict, npm run ci doesn't claim that tests were left out", async (t) => {
  const project = await startProject(t);
  const broken = await mkdtemp(join(project.folder, "broken-"));
  await writeFile(join(broken, "dejavu"), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
  const { status, output, ran, everyTestRan } = await project.ci({ path: `${broken}${delimiter}${pathWithoutDejavu}` });
  assert.equal(status, 0, output);
  assert.deepEqual(ran, all, output);
  assert.equal(everyTestRan, undefined, output);
  assert.equal(lastLine(output), "ci passed, without a verdict from dejavu for every suite");
});

test("exactly the suites of the jobs outside the image say so, every time", async (t) => {
  const { project, run } = await startProject(t);
  await writeFile(join(project, "dejavu.json"), await read("dejavu.json"));
  await writeFile(join(project, "scripts/dejavu"), '#!/bin/sh\necho "asked: $*"\n');
  for (const options of [[], ["--no-skip"], ["--rerun"]]) {
    const { status, output } = await run(["node", "scripts/run-suites.mjs", ...options, ...Object.keys(suites)], { path: pathWithoutDejavu, env: { GITHUB_ACTIONS: "true" } });
    assert.equal(status, 0, output);
    const asked = [...output.matchAll(/^asked: run --suite (\S+) (.*?)-- /gm)];
    assert.deepEqual(asked.map(([, name]) => name), Object.keys(suites));
    const outside = asked.filter(([, , given]) => given.split(" ").includes("--outside-dev-image")).map(([, name]) => name);
    assert.deepEqual(outside.sort(), [...jobSuites].sort());
  }
});

// Also with the command installed and a login that the service knows, in a
// workspace and in CI, and through the scripts that npm run ci calls.
test("with the switch off, every test runs, and Déjà vu is neither asked nor told anything", async (t) => {
  const service = await startService(t), project = await startProject(t, { useDejavu: false });
  const paths = [pathWithoutDejavu, ...(dejavuFolder ? [`${dejavuFolder}${delimiter}${pathWithoutDejavu}`] : [])];
  for (const path of paths)
    for (const login of Object.values(logins)) {
      const env = login(service.url);
      for (const args of [[], ["--no-skip"], ["--rerun"]]) {
        const { status, output, ran, everyTestRan } = await project.ci({ path, env, args });
        assert.equal(status, 0, output);
        assert.deepEqual(ran, all, output);
        assert.equal(everyTestRan, project.tree, "tested records the tree, as before ADM-242");
      }
      const { GITHUB_ACTIONS, GITHUB_RUN_ATTEMPT, ...direct } = env;
      const { status, output, ran } = await project.run(["npm", "run", "suite"], { path, env: direct });
      assert.equal(status, 0, output);
      assert.deepEqual(ran, ["one", "two"], output);
    }
  await writeFile(join(project.folder, "break"), "");
  const failed = await project.run(["npm", "run", "suite"], { path: paths.at(-1), env: logins["a token"](service.url) });
  assert.equal(failed.status, 1, failed.output);
  assert.equal(service.requests, 0);
});

// The cluster suites: the same project, run the way the workflows' cluster jobs do.
const tests = ["one", "two"];
const github = (url, more) => ({ ...logins["GitHub's login"](url), ...more });
const withDejavu = `${dejavuFolder}${delimiter}${pathWithoutDejavu}`;

for (const [part, oneResult] of [["queue", true], ["storage", false]])
  test(`a cluster part (${part}) leaves out what passed, and names its tree only if it ran in full`, { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
    const service = await startService(t), project = await startProject(t);
    const breakIt = join(project.folder, "break");
    const run = (args = [], more = {}) => project.part(part, { path: withDejavu, args, env: github(service.url, more) });
    const full = `${part}=${project.tree}\n`;

    // A test that is run many times to find a flake says nothing new about the code.
    const hunt = await run(["--no-skip"], { KUEUE_QUEUE_RUNS: "3" });
    assert.deepEqual([hunt.status, hunt.ran, hunt.handedOn], [0, tests, full], hunt.output);
    assert.equal(service.requests, 0, hunt.output);

    const first = await run([], { KUEUE_QUEUE_RUNS: "1" });
    assert.deepEqual([first.status, first.ran, first.handedOn], [0, tests, full], first.output);
    assert.deepEqual([service.runs[0].suite, service.runs[0].completion, service.runs[0].results.length], [part, "complete", oneResult ? 1 : 2]);

    const second = await run();
    assert.deepEqual([second.status, second.ran, second.handedOn], [0, [], ""], second.output);
    const main = await run(["--no-skip"]);
    assert.deepEqual([main.status, main.ran, main.handedOn], [0, tests, full], main.output);

    await writeFile(breakIt, "");
    const broken = await run(["--no-skip"]);
    assert.deepEqual([broken.status, broken.handedOn], [1, ""], broken.output);
    await rm(breakIt);
    const known = await run();
    assert.deepEqual([known.status, known.ran, known.handedOn], [1, [], ""], known.output);
    assert.match(known.output, /already failed on this code/);
    // "Re-run jobs". Tests that need each other all run again; the others only if they failed.
    const again = await run([], { GITHUB_RUN_ATTEMPT: "2" });
    assert.deepEqual([again.status, again.ran, again.handedOn], [0, oneResult ? tests : ["two"], oneResult ? full : ""], again.output);

    assert.deepEqual([...new Set(service.audiences)], ["https://dejavu.wylynko.dev"], "GitHub is asked for Déjà vu's own login only");

    service.down = true;
    const down = await run();
    assert.deepEqual([down.status, down.ran, down.handedOn], [0, tests, full], down.output);
  });

// On another machine the image could be an old build (ADM-304).
test("a suite that tests something built is asked about and recorded by a workflow only", { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
  for (const suite of builtSuites) {
    const service = await startService(t), project = await startProject(t);
    const here = await project.part(suite, { path: withDejavu, env: logins["a token"](service.url) });
    assert.deepEqual([here.status, here.ran, here.handedOn, service.requests], [0, tests, "", 0], here.output);

    const run = (args = []) => project.part(suite, { path: withDejavu, args, env: github(service.url) });
    const first = await run();
    assert.deepEqual([first.status, first.ran, first.handedOn], [0, tests, `${suite}=${project.tree}\n`], first.output);
    const second = await run();
    assert.deepEqual([second.status, second.ran, second.handedOn], [0, [], ""], second.output);
    const main = await run(["--no-skip"]);
    assert.deepEqual([main.status, main.ran, main.handedOn], [0, tests, `${suite}=${project.tree}\n`], main.output);
  }
});

test("a cluster part runs in full without Déjà vu, and with the switch off never asks or tells it", async (t) => {
  const service = await startService(t);
  for (const useDejavu of [true, false]) {
    const project = await startProject(t, { useDejavu });
    for (const path of [pathWithoutDejavu, ...(dejavuFolder && !useDejavu ? [withDejavu] : [])])
      for (const part of clusterSuites)
        for (const args of [[], ["--no-skip"]]) {
          const { status, output, ran, handedOn } = await project.part(part, { path, args, env: github(service.url) });
          assert.deepEqual([status, ran, handedOn], [0, tests, `${part}=${project.tree}\n`], output);
        }
    await writeFile(join(project.folder, "break"), "");
    const failed = await project.part("queue", { path: pathWithoutDejavu, env: github(service.url) });
    assert.deepEqual([failed.status, failed.handedOn], [1, ""], failed.output);
    assert.equal((await project.part("small", { path: pathWithoutDejavu, env: {} })).status, 1, "only a job's suite");
  }
  assert.equal(service.requests, 0);
});

// What the tests of a part leave on its cluster would fail them the second time.
test("a cluster part never runs twice on one cluster, whatever dejavu does", async (t) => {
  const project = await startProject(t);
  // Stands in for a `dejavu` that breaks: \$tests is the command it was given.
  const broken = async (script) => {
    const folder = await mkdtemp(join(project.folder, "broken-"));
    const starts = join(folder, "starts");
    await writeFile(
      join(folder, "dejavu"),
      `#!/bin/bash\nwhile [ "$1" != -- ]; do shift; done; shift\ntests() { echo x >> ${starts}; "$@"; }\n${script}\n`,
      { mode: 0o755 },
    );
    const part = await project.part("storage", { path: `${folder}${delimiter}${pathWithoutDejavu}` });
    return { ...part, starts: existsSync(starts) ? readFileSync(starts, "utf8").length / 2 : 0 };
  };
  const message = /::error::storage: its tests had already started on this cluster.*Re-run failed jobs/;

  // Nothing had started, so the plain command is the first to run.
  const early = await broken("exit 3");
  assert.deepEqual([early.status, early.ran, early.handedOn, early.starts], [0, tests, "", 0], early.output);
  assert.doesNotMatch(early.output, message);

  for (const [what, script] of [
    ["no verdict, so scripts/dejavu runs the tests again", 'tests "$@"; exit 3'],
    ["killed while the tests run", 'tests "$@"; kill -9 $$'],
    ["it runs them again itself, and its verdict counts", 'tests "$@"; tests "$@"; s=$?; [ $s = 0 ] && w=passed || w=failed; echo "dejavu-verdict-1 $w exit=$s ran=1 skipped=0" > "$DEJAVU_REPORT_DIR/verdict"; exit $s'],
  ]) {
    const late = await broken(script);
    assert.deepEqual([late.status, late.handedOn], [1, ""], `${what}\n${late.output}`);
    assert.match(late.output, message, what);
    assert.equal(late.output.match(/✔ two/g).length, 1, `${what}\n${late.output}`);
  }

  // The next one has a cluster of its own.
  assert.equal((await project.part("storage", { path: pathWithoutDejavu })).status, 0);
});

// ADM-332: Git ignores target/ and node_modules/, so `dejavu` can't see that they are of older code.
// The program and the package both say which version they are, and the test writes that down.
async function startProjectWithProgram(t) {
  const made = await startProject(t);
  const { folder, project, git } = made;
  const saw = join(folder, "saw.json");
  const execute = (command, args, cwd = project) =>
    execFileSync(command, args, { cwd, encoding: "utf8", stdio: "pipe", env: { ...tools, HOME: folder, PATH: process.env.PATH } });
  const tools = {
    CARGO_HOME: process.env.CARGO_HOME ?? join(homedir(), ".cargo"),
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(homedir(), ".rustup"),
  };
  await writeFile(join(project, ".gitignore"), "/target/\n/node_modules/\n");
  await mkdir(join(project, "src"));
  await writeFile(join(project, "Cargo.toml"), '[package]\nname = "adm"\nversion = "0.1.0"\nedition = "2024"\n');
  await writeFile(
    join(project, "a.test.mjs"),
    `import { execFileSync } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nimport { test } from "node:test";\nimport version from "versioned";\ntest("one", () => writeFileSync(${JSON.stringify(saw)}, JSON.stringify([execFileSync(process.env.ADM_BIN ?? "target/debug/adm", { encoding: "utf8" }), version])));\n`,
  );
  const command = ["node", "--test", "*.test.mjs"], language = `node@${process.versions.node}`;
  await writeFile(join(project, "dejavu.json"), JSON.stringify({ suites: { node: { command, language }, terminal: { command, language } } }));
  const commit = async (version) => {
    // A file moved into place keeps its old time, and Cargo compares times.
    const source = join(folder, "main.rs");
    await writeFile(source, `fn main() { print!("${version}"); }\n`);
    await utimes(source, new Date("2020-01-01"), new Date("2020-01-01"));
    await rename(source, join(project, "src/main.rs"));
    const packed = join(folder, `package-${version}`);
    await mkdir(packed);
    await writeFile(join(packed, "package.json"), JSON.stringify({ name: "versioned", version: `${version}.0.0`, type: "module", main: "index.js" }));
    await writeFile(join(packed, "index.js"), `export default "${version}";\n`);
    execute("npm", ["pack", "--silent", "--pack-destination", project], packed);
    // postinstall writes down the environment that npm ci gets.
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "small", type: "module", scripts: { postinstall: "node step.mjs", suite: "node scripts/run-suites.mjs node terminal" }, dependencies: { versioned: `file:versioned-${version}.0.0.tgz` } }),
    );
    execute("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]);
    git("add", ".");
    git("commit", "-qm", version);
  };
  await commit("1");
  execute("npm", ["ci", "--no-audit", "--no-fund"]);
  execute("cargo", ["build", "--quiet"]);
  git("add", ".");
  git("commit", "-qm", "Cargo.lock");
  // What the running `npm test` itself uses, such as the pinned Claude, is in here.
  await mkdir(join(project, "node_modules/.cache/tool"), { recursive: true });
  await writeFile(join(project, "node_modules/.cache/tool/program"), "kept");
  return {
    ...made,
    commit,
    async suite({ path, env, args = ["npm", "run", "suite"] }) {
      await rm(saw, { force: true });
      const result = await made.run(args, { path, env: { ...tools, DEV_IMAGE: devImage, ...env } });
      assert.equal(await readFile(join(project, "node_modules/.cache/tool/program"), "utf8"), "kept", result.output);
      return { ...result, saw: existsSync(saw) ? JSON.parse(readFileSync(saw, "utf8")) : undefined };
    },
  };
}

test("nothing is built again when nothing is going to be recorded", async (t) => {
  const service = await startService(t), project = await startProjectWithProgram(t);
  await project.commit("2");
  const login = logins["a token"](service.url);
  const runs = [{ path: pathWithoutDejavu, env: login }, ...(dejavuFolder ? [{ path: withDejavu, env: {} }] : [])];
  for (const run of runs) {
    const { status, output, saw } = await project.suite(run);
    assert.deepEqual([status, saw], [0, ["1", "1"]], output);
  }
  // Not committed, so not recorded either.
  await writeFile(join(project.project, "draft"), "");
  const { status, output, saw } = await project.suite({ path: runs.at(-1).path, env: login });
  assert.deepEqual([status, saw], [0, ["1", "1"]], output);
  await rm(join(project.project, "draft"));
  // Another build of the image, or none that is known (ADM-303).
  if (dejavuFolder)
    for (const DEV_IMAGE of [otherBuild, ""]) {
      const { status, output, saw } = await project.suite({ path: withDejavu, env: { ...login, DEV_IMAGE } });
      assert.deepEqual([status, saw], [0, ["1", "1"]], output);
      assert.match(output, /scripts\/dejavu: .*nothing is saved/);
      assert.doesNotMatch(output, /made again/);
    }
  assert.equal(service.requests, 0);
});

test("a recorded run never tests an old program or old packages", { skip: dejavuFolder ? false : "dejavu is not on PATH" }, async (t) => {
  for (const [kind, login] of Object.entries(logins)) {
    const service = await startService(t), project = await startProjectWithProgram(t);
    await project.commit("2");
    const { status, output, saw, ran } = await project.suite({ path: withDejavu, env: login(service.url) });
    assert.deepEqual([status, saw], [0, ["2", "2"]], `${kind}\n${output}`);
    assert.ok(ran.includes("step"), "npm ci ran, and run() checked that it didn't see the login");
    assert.deepEqual([service.runs[0].suite, service.runs[0].completion], ["node", "complete"], output);
    assert.equal(output.match(/==> made again/g).length, 1, `once for both suites\n${output}`);

    // Another program would be as wrong as an old one.
    await project.commit("3");
    service.runs.length = 0; // This service doesn't look at the commit.
    const other = await project.suite({ path: withDejavu, env: { ...login(service.url), ADM_BIN: "/bin/false" } });
    assert.deepEqual([other.status, other.saw], [0, ["3", "3"]], other.output);
  }
});

test("a suite that starts target/debug/adm or uses packages is known as one", async () => {
  const others = Object.keys(suites).filter((name) => !jobSuites.includes(name));
  assert.deepEqual(packageSuites.toSorted(), others.filter((name) => !["rust", "install"].includes(name)).sort());
  assert.doesNotMatch(await read("tests/install.test.mjs"), /from "(?!node:)/, "install uses no package");
  const starts = execFileSync("git", ["grep", "-lE", "target/debug/adm|env\\.ADM_BIN", "--", "packages/*/test", "image", "tests/*.mjs", "tests/cluster"], { cwd: repository, encoding: "utf8" }).trim().split("\n");
  const folders = (name) => suites[name].command.filter((word) => word.includes(".test."));
  for (const name of others.filter((name) => name !== "rust" && !programSuites.includes(name)))
    for (const pattern of folders(name)) {
      const files = pattern.includes("*") ? starts.filter((file) => file.startsWith(pattern.split("*")[0])) : starts.filter((file) => file === pattern);
      assert.deepEqual(files.filter((file) => file !== "tests/dejavu.test.mjs"), [], `${name} starts target/debug/adm, so it belongs in programSuites`);
    }
});

test("every cluster suite notes that it started", async () => {
  assert.match(await read("tests/cluster/helpers.mjs"), /^import "\.\/one-start\.mjs";$/m);
  for (const { command } of ["workspaces", "queue", "storage"].map((name) => suites[name]))
    assert.match(await read(command.at(-1)), /^import .* from "\.\/helpers\.mjs";$/m, command.at(-1));
});

test("npm run ci runs every suite of dejavu.json but the jobs' own once, and gives no other step the login", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  const ran = [];
  for (const { run, dejavu } of steps) {
    const script = /^npm (?:run )?(\S+)$/.exec(run)?.[1];
    const [, names] = /run-suites\.mjs ([a-z -]+)$/.exec(scripts[script] ?? "") ?? [];
    assert.equal(Boolean(names), Boolean(dejavu), run);
    if (names) ran.push(...names.split(" "));
  }
  // The others take over a machine, or test what a job has built.
  assert.deepEqual([...ran, ...jobSuites].sort(), Object.keys(suites).sort());
  // The Node tests start target/debug/adm. Without a login run-suites.mjs doesn't build it.
  const position = (step) => steps.findIndex(({ run }) => run === step);
  assert.ok(position("cargo build") !== -1 && position("cargo build") < position("npm test"));
});

test("dejavu.json names the versions that the images and CI use", async () => {
  const versions = {
    rust: /^channel = "(.+)"$/m.exec(await read("rust-toolchain.toml"))[1],
    node: YAML.parse(await read(".github/workflows/build.yml")).env.NODE_VERSION,
  };
  for (const [name, { language, command }] of Object.entries(suites)) {
    const tool = command[0] === "cargo" ? "rust" : "node";
    assert.equal(language, `${tool}@${versions[tool]}`, `${name}: with another version nothing is recorded`);
  }
});

// ADM-304: CI's tests go through Déjà vu. An exception needs a reason here and in
// AGENTS.md ("What Déjà vu doesn't cover"), and Nick decides about it.
const exceptions = {
  "test:runner": "the runner's part of the suite `node`",
  "test:release": "runs in the job binaries, which builds what is released and gets no login",
  "test:repositories": "the suite `repositories`, without CI's image",
  "test:image": "one role of the suite `images`",
  "test:image:full": "out of date",
  "test:cluster": "needs a live installation",
  "test:cluster-contract": "needs a live installation",
};
// How a workflow or a script may start tests. A suite's own command is in dejavu.json.
const allowed = [
  /^run: npm run ci( \$\{\{[^}]*\}\})?$/,
  /^(run: )?node scripts\/run-cluster-suite\.mjs ("\$SUITE"|"\$part"|[a-z]+)( \$NO_SKIP)?$/,
  /^run: tests\/cluster\/run-on-throwaway-machine\.sh --throwaway-machine --(part "\$PART"|release "\$RELEASE")$/, // --release runs no test
  // An exception: the job builds what is released and gets no login.
  /^run: npm run test:release$/,
  // Repeats of a manual run, to find a flaky test.
  /^node --test --test-concurrency=1 --test-name-pattern "\$PATTERN" "\$TESTS"$/,
  /^run: docker run --rm --init --privileged --device \/dev\/fuse --user 1000:1000 repositories-test:ci "\$RUNS"$/,
];
const startsTests =
  /\b(npm (t|tst|test)\b|npm (run|run-script) (ci|test)\b|(npx|pnpm|yarn)\b.*\btest|node\b.*--test\b|cargo (test|nextest)\b|go test\b|vitest|playwright test|pytest|python3? -m unittest)|run-(cluster-)?suites?\.mjs|run-on-throwaway-machine\.sh --|repositories-test:|\S*\.test\.[cm]?[jt]s\b|smoke[\w-]*\.(mjs|sh)|test-[\w-]+\.mjs|packages\/repositories\/test\.sh/;
const unknownTestCommands = (text) =>
  text
    .replace(/\\\n\s*/g, "")
    .split("\n")
    .map((line) => line.trim().replace(/^- /, ""))
    .filter((line) => !line.startsWith("#") && !/^echo "[^"$`]*"( >&2)?$/.test(line) && !/^(name|tests|description|usage):/.test(line) && startsTests.test(line) && !allowed.some((form) => form.test(line)));

test("CI has no test command outside dejavu.json", async () => {
  // It finds one, however it is written.
  for (const line of ["run: npm test", "- run: npm run test:new", "npm run test:image -- x y", "node --import tsx --test a.test.ts", "cargo test --locked", "go test ./...", "run: node image/role-smoke.mjs a b", "npx vitest", "node \\\n  --test x", "run: npm run ci && npm test", "node scripts/run-cluster-suite.mjs images; npm test"])
    assert.equal(unknownTestCommands(line).length, 1, line);

  const files = execFileSync("git", ["ls-files", ".github/**/*.yml", ".github/**/*.yaml", "*.sh"], { cwd: repository, encoding: "utf8" }).trim().split("\n");
  // Not CI's: the scripts that are a suite's command, or that one runs.
  const own = ["image/smoke-every-role.sh", "packages/repositories/test.sh"];
  for (const file of files.filter((name) => !own.includes(name))) assert.deepEqual(unknownTestCommands(await read(file)), [], file);
  for (const { run, dejavu } of steps) if (startsTests.test(run)) assert.ok(dejavu, `scripts/ci.mjs: ${run}`);

  const { scripts } = JSON.parse(await read("package.json"));
  for (const [name, command] of Object.entries(scripts))
    if (/^test\b/.test(name)) assert.notEqual(/run-suites\.mjs [a-z -]+$/.test(command), name in exceptions, `package.json: ${name} is a suite, or an exception with a reason`);
  for (const name of Object.keys(exceptions)) assert.ok(scripts[name], `${name} is gone`);

  // Each suite of a job is run by a job, under its own name.
  const { jobs } = YAML.parse(await read(".github/workflows/build.yml"));
  const commands = Object.values(jobs).flatMap((job) => job.steps.map(({ run }) => run ?? ""));
  for (const name of builtSuites) assert.equal(commands.filter((run) => run === `node scripts/run-cluster-suite.mjs ${name} $NO_SKIP`).length, 1, name);
});

test("every test file belongs to one suite, or is a named exception", async () => {
  const files = execFileSync("git", ["ls-files", "*.test.*"], { cwd: repository, encoding: "utf8" }).trim().split("\n");
  const patterns = Object.entries(suites).flatMap(([name, { command }]) => command.filter((word) => word.includes(".test.")).map((pattern) => ({ name, pattern })));
  // tests/cli.rs runs these two.
  const inRust = ["tests/bot-prompt.test.mjs", "tests/shell-management.test.mjs"];
  const cli = await read("tests/cli.rs");
  for (const file of files) {
    const found = patterns.filter(({ pattern }) => matchesGlob(file, pattern)).map(({ name }) => name);
    if (inRust.includes(file)) assert.ok(cli.includes(`"${file}"`), file);
    else if (file === "tests/release.test.mjs") assert.deepEqual([found, "test:release" in exceptions], [[], true], file);
    else assert.equal(found.length, 1, `${file} is in: ${found.join(", ") || "no suite of dejavu.json"}`);
  }
});

// The images' packages, and what a build downloads, are not in the commit.
test("a pass of tests on something built counts for a day", () => {
  for (const name of [...clusterSuites, ...builtSuites]) assert.equal(suites[name].max_age_hours, 24, name);
  // `dejavu` sees one command there, and one skipped test in it would go unnoticed.
  assert.deepEqual(builtSuites.filter((name) => suites[name].one_result), builtSuites);
});

// cargo-nextest runs no doc tests. A program has none; a library would.
test("the Rust suite runs all that cargo test would", () => {
  const { packages } = JSON.parse(execFileSync("cargo", ["metadata", "--no-deps", "--format-version=1"], { encoding: "utf8" }));
  assert.deepEqual(packages.flatMap(({ targets }) => targets).filter((target) => target.doctest), []);
  assert.deepEqual(suites.rust.command, ["cargo", "nextest", "run", "--no-fail-fast"]);
});

// To move to another release: the commit in both workflows, and scripts/dejavu copied from it.
test("one commit of deja-vu is used everywhere", async () => {
  const [, copied] = /NWylynko\/deja-vu at ([0-9a-f]{40})\b/.exec(await read("scripts/dejavu")) ?? [];
  assert.ok(copied, "scripts/dejavu names the commit it was copied from");
  const uses = [];
  for (const file of await readdir(new URL("../.github/workflows/", import.meta.url)))
    uses.push(...(await read(`.github/workflows/${file}`)).matchAll(/NWylynko\/deja-vu(\/[a-z-]+)?@(\S+)/gi));
  assert.deepEqual(uses.map(([, action]) => action).sort(), ["/deleted-branch", ...Array(5).fill(undefined)].sort());
  for (const [use, , commit] of uses) assert.equal(commit, copied, use);
});

// ADM-318: the command that agents have is the one that CI's action installs.
test("adm-dev has the dejavu release that scripts/dejavu and the workflows name", async () => {
  const [, version] = /^# Copied from .* \(dejavu ([\d.]+)\)\.$/m.exec(await read("scripts/dejavu")) ?? [];
  assert.ok(version, "scripts/dejavu names its release");
  assert.equal(/^ARG DEJAVU_VERSION=(\S+)$/m.exec(await read("image/Dockerfile"))?.[1], version);
  for (const file of await readdir(new URL("../.github/workflows/", import.meta.url)))
    for (const [use, named] of (await read(`.github/workflows/${file}`)).matchAll(/NWylynko\/deja-vu\S*@\S+ # dejavu v(\S+)/gi))
      assert.equal(named, version, `${file}: ${use}`);
});
