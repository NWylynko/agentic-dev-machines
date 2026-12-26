// The commit a release is made of (ADM-305): scripts/release-pick.mjs on a real
// Git repository, with a stand-in for GitHub and for the image registry.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import YAML from "yaml";

const execute = promisify(execFile);
const roles = ["adm-bot", "adm-code", "adm-control", "adm-dev", "adm-repositories", "adm-workspace"];
const digestOf = (role, commit) => `sha256:${Buffer.from(`${role}${commit}`).toString("hex").padEnd(64, "0").slice(0, 64)}`;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "adm-release-pick-"));
  // Tags in the registry: `ROLE:sha-COMMIT`, with their digest.
  const images = new Map();
  let registryAnswers = 200;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://registry");
    if (url.pathname === "/token") return response.end(JSON.stringify({ token: "anonymous" }));
    const [, role, tag] = url.pathname.match(/^\/v2\/nwylynko\/agentic-dev-machines\/([\w-]+)\/manifests\/(.+)$/) ?? [];
    const digest = images.get(`${role}:${tag}`);
    if (request.headers.authorization !== "Bearer anonymous") response.statusCode = 401;
    else if (registryAnswers !== 200) response.statusCode = registryAnswers;
    else if (!digest) response.statusCode = 404;
    else response.setHeader("docker-content-digest", digest);
    response.end();
  });
  t.after(async () => {
    server.close();
    await rm(directory, { recursive: true });
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const work = join(directory, "work"), commands = join(directory, "commands");
  await mkdir(work);
  await mkdir(commands);
  // Answers only the question for the latest release and when it was published.
  await writeFile(
    join(commands, "gh"),
    `#!/bin/sh
[ "$*" = "api repos/NWylynko/agentic-dev-machines/releases/latest --jq .tag_name, .published_at" ] || { echo "unexpected gh $*" >&2; exit 1; }
cat "${directory}/latest" || { echo "gh: Bad Gateway (HTTP 502)" >&2; exit 1; }
`,
  );
  await chmod(join(commands, "gh"), 0o755);
  const env = {
    PATH: `${commands}:${process.env.PATH}`,
    HOME: directory,
    GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    GITHUB_REPOSITORY: "NWylynko/agentic-dev-machines",
    GITHUB_REF: "refs/heads/main",
    ADM_GHCR_URL: `http://127.0.0.1:${server.address().port}`,
  };
  const git = async (...args) => (await execute("git", args, { cwd: work, env })).stdout.trim();
  await git("init", "-q", "-b", "main");
  const self = {
    git,
    /** A merge to main; `images: false` is one whose build failed or still runs. */
    async merge(files, { images: built = true } = {}) {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(work, path)), { recursive: true });
        await writeFile(join(work, path), content);
      }
      await git("add", "-A");
      await git("commit", "-q", "-m", `change ${Object.keys(files)[0]}`);
      const commit = await git("rev-parse", "HEAD");
      await git("update-ref", "refs/remotes/origin/main", commit);
      if (built) self.push(commit);
      return commit;
    },
    push(commit, only = roles) {
      for (const role of only) images.set(`${role}:sha-${commit.slice(0, 12)}`, digestOf(role, commit));
    },
    /** Published long before any window here, unless `published` says when. */
    async release(commit, published = "2026-01-01T00:00:00Z") {
      const tag = `sha-${commit.slice(0, 12)}`;
      await git("tag", "--force", tag, commit);
      await writeFile(join(directory, "latest"), `${tag}\n${published}\n`);
    },
    registry: (status) => (registryAnswers = status),
    forgetRelease: () => rm(join(directory, "latest")),
    /** Everything the workflow gets to see. `now` is the time it runs at. */
    async pick(reason, more = {}, now) {
      const output = join(directory, "output"), summary = join(directory, "summary");
      await writeFile(output, "");
      await writeFile(summary, "");
      const result = await execute(process.execPath, [...(now ? ["--import", `data:text/javascript,Date.now=()=>${Date.parse(now)}`] : []), resolve("scripts/release-pick.mjs")], {
        cwd: work,
        env: { ...env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, ...(reason === undefined ? {} : { RELEASE_REASON: reason }), ...more },
      }).catch((error) => error);
      const outputs = Object.fromEntries((await readFile(output, "utf8")).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      return { status: result.code ?? 0, said: `${result.stdout}${result.stderr}`, summary: await readFile(summary, "utf8"), ...outputs };
    },
    notes: async (tag, ...options) => (await execute(process.execPath, [resolve("scripts/release-notes.mjs"), "--tag", tag, ...options], { cwd: work, env })).stdout,
  };
  await self.release(await self.merge({ "src/main.rs": "0", "changes/ADM-1.md": "feature\nReleased before.\n" }));
  return self;
}

test("a window takes the newest commit on main with its images' digests, and its notes cover every merge since the last release", async (t) => {
  const repo = await fixture(t);
  await repo.merge({ "src/main.rs": "1", "changes/ADM-2.md": "fix\nThe first merge.\n" });
  await repo.merge({ "docs/x.md": "x", "changes/ADM-3.md": "change\nThe second merge.\n" });
  // This window is red, so it makes no tag. Another merge follows.
  const red = await repo.merge({ "src/main.rs": "2" });
  assert.equal((await repo.pick()).commit, red);
  const newest = await repo.merge({ "src/main.rs": "3", "changes/ADM-4.md": "feature\nThe third merge.\n" });
  // A branch that isn't merged is never picked.
  await repo.git("checkout", "-q", "-b", "feature");
  await writeFile(join(await repo.git("rev-parse", "--show-toplevel"), "src/main.rs"), "unmerged");
  await repo.git("commit", "-qam", "unmerged");
  repo.push(await repo.git("rev-parse", "HEAD"));

  const picked = await repo.pick();
  assert.equal(picked.status, 0, picked.said);
  assert.equal(picked.commit, newest);
  assert.deepEqual(JSON.parse(picked.digests), Object.fromEntries(roles.map((role) => [role, digestOf(role, newest)])));
  assert.match(picked.summary, /change src\/main\.rs/);

  await repo.git("checkout", "-q", newest);
  const notes = await repo.notes(`sha-${newest.slice(0, 12)}`);
  for (const line of ["The first merge.", "The second merge.", "The third merge."]) assert.ok(notes.includes(line), line);
  assert.ok(!notes.includes("Released before."));

  await repo.release(newest);
  const empty = await repo.pick();
  assert.deepEqual([empty.status, empty.commit], [0, ""], empty.said);
  assert.match(empty.summary, /Nothing to release/);
});

test("a window with only documentation, tests and CI changes is empty, and an unknown path is not", async (t) => {
  const repo = await fixture(t);
  await repo.merge({ "README.md": "x", "docs/images/a.png": "x", ".github/workflows/build.yml": "x", ".dev-image": "x" });
  await repo.merge({ "tests/cluster/a.test.mjs": "x", "packages/runner/test/a.test.mjs": "x", "image/a.test.mjs": "x", "changes/ADM-5.md": "internal\nTests.\n" });
  assert.equal((await repo.pick()).commit, "");
  for (const path of ["image/Dockerfile", "deploy/x.yaml", "Cargo.lock", "packages/runner/src/a.ts", "new-folder/x"]) {
    const commit = await repo.merge({ [path]: path });
    assert.equal((await repo.pick()).commit, commit, path);
    await repo.release(commit);
  }
});

test("a commit without all six images is left behind and named, and an urgent release stops there", async (t) => {
  const repo = await fixture(t);
  const built = await repo.merge({ "src/main.rs": "1" });
  const half = await repo.merge({ "src/main.rs": "2" }, { images: false });
  repo.push(half, roles.slice(1));
  // Markdown alone starts no build, so it has no images and nobody waits for them.
  const text = await repo.merge({ "README.md": "x" }, { images: false });

  const picked = await repo.pick();
  assert.equal(picked.commit, built, picked.said);
  assert.ok(picked.summary.includes(half.slice(0, 12)), "the summary names what it left behind");
  assert.ok(!picked.summary.includes(text.slice(0, 12)));

  const urgent = await repo.pick("agents can't start");
  assert.notEqual(urgent.status, 0);
  assert.equal(urgent.commit, undefined);
  assert.ok(urgent.said.includes(half.slice(0, 12)), urgent.said);

  repo.push(half);
  assert.equal((await repo.pick("agents can't start")).commit, half);
});

test("when no commit since the last release has images, the window is empty and warns", async (t) => {
  const repo = await fixture(t);
  const commit = await repo.merge({ "src/main.rs": "1" }, { images: false });
  const picked = await repo.pick();
  assert.deepEqual([picked.status, picked.commit], [0, ""], picked.said);
  assert.match(picked.said, new RegExp(`::warning::.*${commit.slice(0, 12)}`));
});

test("an urgent release says why, on one plain line that opens its notes", async (t) => {
  const repo = await fixture(t);
  // A window has an empty reason.
  assert.deepEqual([(await repo.pick("")).status, (await repo.pick("")).commit], [0, ""]);
  const nothing = await repo.pick("nothing was merged");
  assert.notEqual(nothing.status, 0, "an urgent release never ends quietly with nothing");
  assert.match(nothing.said, /Nothing to release/);

  const commit = await repo.merge({ "src/main.rs": "1", "changes/ADM-6.md": "fix\nAgents start again.\n" });
  for (const reason of [" ", "two\nlines", "x".repeat(201), "ask @someone", "<img src=x>", "a `command`", "[a](https://example.invalid)", "bell\u0007"]) {
    const refused = await repo.pick(reason);
    assert.notEqual(refused.status, 0, JSON.stringify(reason));
    assert.match(refused.said, /reason/);
    if (reason.trim()) assert.ok(!refused.said.includes(reason), "the refused text isn't printed");
  }
  const elsewhere = await repo.pick("a trial", { GITHUB_REF: "refs/heads/feature" });
  assert.notEqual(elsewhere.status, 0);
  assert.match(elsewhere.said, /only from main/);
  const reason = "ADM-6: agents can't start since this morning (#12)";
  const picked = await repo.pick(reason);
  assert.equal(picked.commit, commit, picked.said);
  assert.ok(picked.summary.includes(reason));
  assert.ok((await repo.notes("sha-urgent", "--reason", reason)).startsWith(`**Urgent release:** ${reason}\n\n## What's new\n`));
});

// ADM-346. adm-dev starts each window, and GitHub's own start comes hours later
// or not at all, so a window can be started twice.
const planned = { RELEASE_PLANNED: "true" };
const starts = { "a planned start": planned, "a scheduled start": { RELEASE_PLANNED: "" } };

test("a second start in the same window releases nothing, also when something was merged after the first release", async (t) => {
  const repo = await fixture(t);
  const first = await repo.merge({ "src/main.rs": "1" });
  assert.equal((await repo.pick("", planned, "2026-12-27T05:15:20Z")).commit, first);
  await repo.release(first, "2026-12-27T05:38:00Z");
  const later = await repo.merge({ "src/main.rs": "2" });
  for (const [name, start] of Object.entries(starts)) {
    // GitHub's own start for this window can come hours late, up to the next one.
    for (const now of ["2026-12-27T05:38:01Z", "2026-12-27T09:50:00Z", "2026-12-27T11:14:59Z"]) {
      const second = await repo.pick("", start, now);
      assert.deepEqual([second.status, second.commit, second.digests], [0, "", "{}"], `${name} ${now}: ${second.said}`);
      assert.match(second.said, new RegExp(`::notice::.*sha-${first.slice(0, 12)}.*2026-12-27T05:15`), name);
    }
    assert.equal((await repo.pick("", start, "2026-12-27T11:15:00Z")).commit, later, `${name}: the next window takes it`);
  }
  // An urgent release waits for no window.
  assert.equal((await repo.pick("agents can't start", {}, "2026-12-27T05:40:00Z")).commit, later);
});

test("a window that released nothing yet can still release when it is started again", async (t) => {
  const repo = await fixture(t);
  await repo.release(await repo.git("rev-parse", "HEAD"), "2026-12-26T23:38:00Z");
  assert.equal((await repo.pick("", planned, "2026-12-27T05:15:20Z")).commit, "", "an empty window");
  const commit = await repo.merge({ "src/main.rs": "1" });
  // Its first run failed, or found nothing.
  for (const [name, start] of Object.entries(starts)) assert.equal((await repo.pick("", start, "2026-12-27T08:03:00Z")).commit, commit, name);
});

test("windows begin when build.yml's schedule says, in UTC, also over midnight", async (t) => {
  const { on } = YAML.parse(await readFile(".github/workflows/build.yml", "utf8"));
  const [, minute, hours] = on.schedule[0].cron.match(/^(\d+) ([\d,]+) \* \* \*$/);
  const repo = await fixture(t);
  const released = await repo.git("rev-parse", "HEAD");
  const commit = await repo.merge({ "src/main.rs": "1" });
  const begins = hours.split(",").map((hour) => Date.UTC(2026, 11, 27, hour, minute));
  const at = (time) => new Date(time).toISOString();
  for (const [index, begin] of begins.entries()) {
    const end = begins[index + 1] ?? begins[0] + 86_400_000;
    for (const [published, expected] of [[begin - 1000, commit], [begin, ""], [end - 2000, ""]]) {
      await repo.release(released, at(published));
      assert.equal((await repo.pick("", planned, at(end - 1000))).commit, expected, `published ${at(published)}, started ${at(end - 1000)}`);
    }
  }
});

test("a planned window is refused outside main, or together with a reason", async (t) => {
  const repo = await fixture(t);
  await repo.merge({ "src/main.rs": "1" });
  const elsewhere = await repo.pick("", { ...planned, GITHUB_REF: "refs/heads/feature" });
  assert.notEqual(elsewhere.status, 0);
  assert.equal(elsewhere.commit, undefined);
  assert.match(elsewhere.said, /window.*only on main/);
  const both = await repo.pick("agents can't start", planned);
  assert.notEqual(both.status, 0);
  assert.equal(both.commit, undefined);
  assert.match(both.said, /planned-window.*release-reason/);
});

test("a latest release without a time stops a window instead of guessing", async (t) => {
  const repo = await fixture(t);
  const commit = await repo.merge({ "src/main.rs": "1" });
  await repo.release(commit, "null");
  const picked = await repo.pick();
  assert.notEqual(picked.status, 0);
  assert.match(picked.said, /when .* was published/);
});

test("a failed lookup stops the release instead of guessing", async (t) => {
  const repo = await fixture(t);
  await repo.merge({ "src/main.rs": "1" });
  repo.registry(500);
  const registry = await repo.pick();
  assert.notEqual(registry.status, 0);
  assert.match(registry.said, /500/);
  repo.registry(200);
  await repo.forgetRelease();
  const github = await repo.pick();
  assert.notEqual(github.status, 0);
  assert.match(github.said, /502/);
});

test("a latest release that main doesn't contain stops the release", async (t) => {
  const repo = await fixture(t);
  await repo.git("checkout", "-q", "--orphan", "elsewhere");
  await repo.git("commit", "-q", "-m", "elsewhere");
  await repo.release(await repo.git("rev-parse", "HEAD"));
  const picked = await repo.pick();
  assert.notEqual(picked.status, 0);
  assert.match(picked.said, /not on main/);
});
