import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
const script = resolve("scripts/release-notes.mjs");
const shipped = ["--shipped", "src/,packages/,image/,deploy/,install.sh"];

async function repository(t) {
  const directory = await mkdtemp(join(tmpdir(), "release-notes-"));
  t.after(() => rm(directory, { recursive: true }));
  const git = (...args) =>
    execute("git", args, {
      cwd: directory,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).then((result) => result.stdout.trim());
  await git("init", "-q", "-b", "main");
  let day = 1;
  return {
    directory,
    git,
    async commit(message, files) {
      for (const [path, content] of Object.entries(files)) {
        await mkdir(dirname(join(directory, path)), { recursive: true });
        await writeFile(join(directory, path), content);
      }
      await git("add", "-A");
      const date = `2026-12-${String(day++).padStart(2, "0")}T12:00:00Z`;
      await execute("git", ["commit", "-q", "-m", message], {
        cwd: directory,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      return git("rev-parse", "HEAD");
    },
    run(...args) {
      return execute(process.execPath, [script, ...args], { cwd: directory });
    },
  };
}

async function failure(promise) {
  return promise.then(
    () => assert.fail("expected the script to fail"),
    (error) => error,
  );
}

// Two releases, then unreleased work: a docs-only merge (which publishes no
// release of its own) and two code PRs with notes of every kind.
async function twoReleases(t) {
  const repo = await repository(t);
  await repo.commit("first", { "src/main.rs": "1", "changes/TASK-1.md": "feature\nThe first release.\n" });
  await repo.git("tag", "sha-first");
  await repo.commit("second (#2)", {
    "src/main.rs": "2",
    "changes/TASK-2.md": "fix\nadm list no longer hangs\nwhen a node is down.\n",
  });
  await repo.git("tag", "sha-second");
  await repo.commit("docs only (#3)", {
    "docs/x.md": "docs",
    "changes/TASK-3.md": "change\nThe docs say where release notes live.\n",
  });
  await repo.commit("feature (#4)", {
    "src/main.rs": "4",
    "changes/TASK-4.md": "feature\nadm settings lists every setting.\n",
    "changes/TASK-4-tests.md": "internal\nThe lifecycle tests share one fixture.\n",
    "changes/README.md": "How to write a change note.\n",
  });
  await repo.commit("remove (#5)", { "src/main.rs": "5", "changes/TASK-5.md": "removed\nadm serve is gone.\n" });
  return repo;
}

test("release notes list the notes added since the previous release tag, grouped by kind, without internal ones", async (t) => {
  const repo = await twoReleases(t);
  const { stdout } = await repo.run("--tag", "sha-third");
  assert.equal(
    stdout,
    [
      "## What's new",
      "",
      "### New",
      "",
      "- adm settings lists every setting.",
      "",
      "### Changed",
      "",
      "- The docs say where release notes live.",
      "",
      "### Removed",
      "",
      "- adm serve is gone.",
      "",
    ].join("\n"),
  );
  assert.doesNotMatch(stdout, /fixture|first release|hangs|How to write/);
});

test("a range with only internal notes, or none, says there are no user-facing changes", async (t) => {
  const repo = await twoReleases(t);
  await repo.git("tag", "sha-third");
  await repo.commit("refactor (#6)", { "src/main.rs": "6", "changes/TASK-6.md": "internal\nA refactor.\n" });
  assert.equal((await repo.run("--tag", "sha-fourth")).stdout, "## What's new\n\nNo user-facing changes.\n");
  await repo.git("tag", "sha-fourth");
  // A rerun at an already tagged commit looks past that commit's own tags.
  assert.equal((await repo.run("--tag", "v1.0.0")).stdout, "## What's new\n\nNo user-facing changes.\n");
  await repo.commit("docs (#7)", { "docs/y.md": "y" });
  assert.equal((await repo.run("--tag", "sha-fifth")).stdout, "## What's new\n\nNo user-facing changes.\n");
});

test("a multi-line note becomes one bullet, and a release with no earlier tag covers every note", async (t) => {
  const repo = await repository(t);
  await repo.commit("first", {
    "src/main.rs": "1",
    "changes/TASK-1.md": "fix\nadm list no longer hangs\nwhen a node is down.\n",
  });
  assert.equal(
    (await repo.run("--tag", "sha-first")).stdout,
    "## What's new\n\n### Fixed\n\n- adm list no longer hangs\n  when a node is down.\n",
  );
});

test("--all renders every release newest first, including the one being built", async (t) => {
  const repo = await twoReleases(t);
  const { stdout } = await repo.run("--all", "--tag", "sha-third");
  assert.equal(
    stdout,
    [
      "# Changelog",
      "",
      "## sha-third (2026-12-05)",
      "",
      "### New",
      "",
      "- adm settings lists every setting.",
      "",
      "### Changed",
      "",
      "- The docs say where release notes live.",
      "",
      "### Removed",
      "",
      "- adm serve is gone.",
      "",
      "## sha-second (2026-12-02)",
      "",
      "### Fixed",
      "",
      "- adm list no longer hangs",
      "  when a node is down.",
      "",
      "## sha-first (2026-12-01)",
      "",
      "### New",
      "",
      "- The first release.",
      "",
    ].join("\n"),
  );
});

test("--all leaves out releases from before change notes existed and names a tagged release once", async (t) => {
  const repo = await repository(t);
  await repo.commit("old", { "src/main.rs": "0" });
  await repo.git("tag", "sha-old");
  await repo.commit("new", { "src/main.rs": "1", "changes/TASK-1.md": "internal\nA refactor.\n" });
  await repo.git("tag", "v1.0.0");
  const { stdout } = await repo.run("--all", "--tag", "v1.0.0");
  assert.equal(stdout, "# Changelog\n\n## v1.0.0 (2026-12-02)\n\nNo user-facing changes.\n");
});

test("a note with an unknown kind or no text fails loudly", async (t) => {
  const repo = await repository(t);
  await repo.commit("bad", { "src/main.rs": "1", "changes/TASK-1.md": "feat\nSomething.\n" });
  const unknown = await failure(repo.run("--tag", "sha-first"));
  assert.match(unknown.stderr, /changes\/TASK-1\.md.*feat.*feature, fix, change, removed, internal/s);
  await repo.commit("empty", { "changes/TASK-1.md": "fix\n\n" });
  const empty = await failure(repo.run("--tag", "sha-first"));
  assert.match(empty.stderr, /changes\/TASK-1\.md.*no text/s);
});

test("the PR check fails a shipped-code change without a change note and passes it with one", async (t) => {
  const repo = await repository(t);
  const base = await repo.commit("base", { "src/main.rs": "0", "docs/a.md": "a" });
  await repo.commit("code", { "src/main.rs": "1" });
  const missing = await failure(repo.run("--check", base, ...shipped));
  assert.match(missing.stderr, /src\/main\.rs/);
  assert.match(missing.stderr, /changes\/<id>\.md/);
  assert.match(missing.stderr, /feature, fix, change, removed, internal/);

  await repo.commit("note", { "changes/TASK-9.md": "internal\nA refactor.\n" });
  const { stdout } = await repo.run("--check", base, ...shipped);
  assert.match(stdout, /changes\/TASK-9\.md/);

  await repo.git("checkout", "-q", "-b", "docs", base);
  await repo.commit("docs only", { "docs/a.md": "b" });
  await repo.run("--check", base, ...shipped);
});

test("the PR check refuses a malformed note and does not count an edited old note", async (t) => {
  const repo = await repository(t);
  const base = await repo.commit("base", { "install.sh": "0", "changes/TASK-1.md": "fix\nOld.\n" });
  await repo.commit("code", { "install.sh": "1", "changes/TASK-1.md": "fix\nOld, reworded.\n" });
  const edited = await failure(repo.run("--check", base, ...shipped));
  assert.match(edited.stderr, /install\.sh/);
  await repo.commit("bad note", { "changes/TASK-2.md": "bugfix\nNew.\n" });
  const malformed = await failure(repo.run("--check", base, ...shipped));
  assert.match(malformed.stderr, /changes\/TASK-2\.md.*bugfix/s);
});
