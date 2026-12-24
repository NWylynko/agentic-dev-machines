// `npm run ci` leaves out the tests that Déjà vu knows have passed on this code,
// says for certain when it left none out, and shows no test the login (ADM-242).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import YAML from "yaml";
import { steps } from "../scripts/ci.mjs";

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

const LOGIN = "the-login-no-test-may-see";

// Déjà vu's service and GitHub's login, as far as `dejavu` uses them.
async function startService(t) {
  const runs = [];
  const service = { runs, down: false, requests: 0 };
  const server = createServer(async (request, response) => {
    service.requests++;
    let body = "";
    for await (const part of request) body += part;
    const { pathname } = new URL(request.url, "http://service");
    const answer = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (service.down) return answer(503, {});
    if (request.headers.authorization !== `Bearer ${LOGIN}`) return answer(401, {});
    if (pathname === "/github") return answer(200, { value: LOGIN });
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
  for (const path of ["ci.mjs", "ci-plan.mjs", "run-suites.mjs", "dejavu", "dejavu-verdict"])
    await cp(join(repository, "scripts", path), join(project, "scripts", path), { recursive: true });
  const switchLine = /^export const useDejavu = (true|false);$/m;
  const planner = await readFile(join(project, "scripts/ci-plan.mjs"), "utf8");
  assert.match(planner, switchLine);
  await writeFile(join(project, "scripts/ci-plan.mjs"), planner.replace(switchLine, `export const useDejavu = ${useDejavu};`));
  const write = `import { writeFileSync } from "node:fs";\nconst see = (name) => writeFileSync(${JSON.stringify(seen)} + "-" + name, JSON.stringify(process.env));\n`;
  await writeFile(join(project, "step.mjs"), `${write}see("step");\n`);
  await writeFile(
    join(project, "a.test.mjs"),
    `${write}import { existsSync } from "node:fs";\nimport { test } from "node:test";\ntest("one", () => see("one"));\ntest("two", () => { see("two"); if (existsSync(${JSON.stringify(join(folder, "break"))})) throw new Error("broken"); });\n`,
  );
  await writeFile(join(project, ".gitignore"), "/target/\n");
  await writeFile(join(project, "package.json"), JSON.stringify({ type: "module", scripts: { suite: "node scripts/run-suites.mjs small" } }));
  await writeFile(join(project, "dejavu.json"), JSON.stringify({ suites: { small: { command: ["node", "--test", "*.test.mjs"], language: `node@${process.versions.node}` } } }));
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
    tree: git("rev-parse", "HEAD^{tree}"),
    ci({ args = [], ...more }) {
      return this.run(["node", "run.mjs", ...args], more);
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
        assert.deepEqual(Object.keys(environment).filter((key) => /^(DEJAVU_(TOKEN|URL)$|ACTIONS_|GITHUB_)/.test(key)), [], `${name}\n${output}`);
      }
      const record = join(project, "target/ci-ran-every-test");
      return { status, output, ran: Object.keys(ran).sort(), everyTestRan: existsSync(record) ? readFileSync(record, "utf8") : undefined };
    },
  };
}

const all = ["one", "step", "two"];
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
  }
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
    assert.equal(service.runs[0].branch, "agent/small");
    assert.equal(service.runs[0].tree, project.tree);

    const second = await ci();
    assert.equal(second.status, 0, second.output);
    assert.deepEqual(second.ran, ["step"], second.output);
    assert.equal(second.everyTestRan, undefined, "a run that left tests out never counts as a full one");

    // Some passed: the rest runs, and that is no full run either.
    service.runs[0].completion = "incomplete";
    service.runs[0].results.splice(service.runs[0].results.findIndex(({ name }) => name.endsWith(" two")), 1);
    const partly = await ci();
    assert.equal(partly.status, 0, partly.output);
    assert.deepEqual(partly.ran, ["step", "two"], partly.output);
    assert.equal(partly.everyTestRan, undefined);

    const full = await ci({ args: ["--no-skip"] });
    assert.equal(full.status, 0, full.output);
    assert.deepEqual(full.ran, all, "main leaves nothing out");
    assert.equal(full.everyTestRan, project.tree);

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

test("npm run ci runs every suite of dejavu.json once, and gives no other step the login", async () => {
  const { scripts } = JSON.parse(await read("package.json"));
  const ran = [];
  for (const { run, dejavu } of steps) {
    const script = /^npm (?:run )?(\S+)$/.exec(run)?.[1];
    const [, names] = /run-suites\.mjs ([a-z ]+)$/.exec(scripts[script] ?? "") ?? [];
    assert.equal(Boolean(names), Boolean(dejavu), run);
    if (names) ran.push(...names.split(" "));
  }
  assert.deepEqual(ran.sort(), Object.keys(suites).sort());
  // The Node tests start target/debug/adm, which Déjà vu does not build when every Rust test has passed.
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
  assert.deepEqual(uses.map(([, action]) => action).sort(), ["/deleted-branch", undefined].sort());
  for (const [use, , commit] of uses) assert.equal(commit, copied, use);
});
