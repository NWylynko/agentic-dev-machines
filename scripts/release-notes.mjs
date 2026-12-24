#!/usr/bin/env node
// Release notes from change notes (TASK-267). Nothing here is specific to one
// project, so other repositories can copy it as is.
//
// A change note is a file `changes/<id>.md` that a pull request adds. Its first
// line is the kind (feature, fix, change, removed or internal), the rest is one
// to three plain lines on what a user sees. `changes/README.md` is not a note.
// Notes are never deleted, so any release's notes can be rendered again.
//
//   release-notes.mjs --tag NAME
//       "What's new" for the release being built at HEAD: the notes added
//       between the previous release tag (the nearest tag in HEAD's history,
//       other than tags on HEAD itself) and HEAD, grouped by kind. Internal
//       notes are left out. Commits that published no release of their own in
//       between (docs-only pushes, red builds) are covered too.
//       --reason TEXT puts a line above them that says why this release
//       didn't wait for the next window.
//   release-notes.mjs --all --tag NAME
//       The full changelog: every release in HEAD's history, newest first,
//       with NAME for HEAD. Releases that added no notes at all (from before
//       the convention) are left out.
//   release-notes.mjs --check BASE --shipped PATH[,PATH...]
//       Pull request check: when the change from BASE to HEAD touches a
//       shipped path (prefix match) it must add at least one well-formed note.
//
// Option: --notes-dir DIR (default `changes`).

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const kinds = ["feature", "fix", "change", "removed", "internal"];
const headings = { feature: "New", fix: "Fixed", change: "Changed", removed: "Removed" };
const noChanges = "No user-facing changes.";

const { values: options } = parseArgs({
  options: {
    tag: { type: "string" },
    all: { type: "boolean", default: false },
    check: { type: "string" },
    shipped: { type: "string" },
    reason: { type: "string" },
    "notes-dir": { type: "string", default: "changes" },
  },
});
const notesDirectory = options["notes-dir"].replace(/\/+$/, "");

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trimEnd();
}

function lines(text) {
  return text.split("\n").filter(Boolean);
}

function isNote(path) {
  return path.startsWith(`${notesDirectory}/`) && path.endsWith(".md") && path !== `${notesDirectory}/README.md`;
}

class NoteError extends Error {}

function parseNote(path, text) {
  const [first = "", ...rest] = text.replace(/\r\n/g, "\n").split("\n");
  const kind = first.trim();
  if (!kinds.includes(kind))
    throw new NoteError(`${path}: the first line is "${kind}", but it must be one of: ${kinds.join(", ")}`);
  const body = rest.map((line) => line.trim()).filter(Boolean);
  if (body.length === 0) throw new NoteError(`${path}: no text after the kind line`);
  return { path, kind, body };
}

function noteAt(commit, path) {
  return parseNote(path, git("show", `${commit}:${path}`));
}

// Notes added between two commits (from = null: every note in `to`), in the
// order they were added.
function notesBetween(from, to) {
  const added = from
    ? lines(git("diff", "--diff-filter=A", "--name-only", from, to, "--", notesDirectory))
    : lines(git("ls-tree", "-r", "--name-only", to, "--", notesDirectory));
  const paths = new Set(added.filter(isNote));
  const range = from ? `${from}..${to}` : to;
  const order = lines(
    git("log", "--reverse", "--diff-filter=A", "--format=", "--name-only", range, "--", notesDirectory),
  );
  const ordered = [...new Set(order.filter((path) => paths.has(path)))];
  for (const path of [...paths].sort()) if (!ordered.includes(path)) ordered.push(path);
  return ordered.map((path) => noteAt(to, path));
}

function tagsAt(commit) {
  return lines(git("tag", "--points-at", commit));
}

function commitOf(ref) {
  return git("rev-parse", `${ref}^{commit}`);
}

// The nearest tag in the commit's history, ignoring tags on the commit itself.
function previousTag(commit) {
  const excluded = tagsAt(commit).map((tag) => `--exclude=${tag}`);
  try {
    return execFileSync("git", ["describe", "--tags", "--abbrev=0", ...excluded, commit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function renderNotes(notes, heading) {
  const shown = notes.filter((note) => note.kind !== "internal");
  const out = [heading, ""];
  if (shown.length === 0) return [...out, noChanges, ""];
  for (const kind of kinds.filter((value) => value !== "internal")) {
    const group = shown.filter((note) => note.kind === kind);
    if (group.length === 0) continue;
    out.push(`### ${headings[kind]}`, "");
    for (const note of group) out.push(`- ${note.body[0]}`, ...note.body.slice(1).map((line) => `  ${line}`));
    out.push("");
  }
  return out;
}

function releaseNotes() {
  const head = commitOf("HEAD");
  const notes = renderNotes(notesBetween(previousTag(head), head), "## What's new").join("\n");
  return options.reason ? `**Urgent release:** ${options.reason}\n\n${notes}` : notes;
}

function changelog(tag) {
  const head = commitOf("HEAD");
  const order = new Map(lines(git("rev-list", "--topo-order", head)).map((commit, index) => [commit, index]));
  const releases = [{ name: tag, commit: head }];
  for (const name of lines(git("tag", "--merged", head))) {
    if (name === tag) continue;
    releases.push({ name, commit: commitOf(name) });
  }
  releases.sort((a, b) => order.get(a.commit) - order.get(b.commit) || b.name.localeCompare(a.name));
  const out = ["# Changelog", ""];
  for (const release of releases) {
    const notes = notesBetween(previousTag(release.commit), release.commit);
    if (notes.length === 0) continue;
    const date = git("show", "-s", "--format=%cs", release.commit);
    out.push(...renderNotes(notes, `## ${release.name} (${date})`));
  }
  return out.join("\n");
}

function check(base, shippedPaths) {
  const head = commitOf("HEAD");
  const changed = lines(git("diff", "--name-only", `${base}...${head}`));
  const shipped = changed.filter((path) => shippedPaths.some((prefix) => path === prefix || path.startsWith(prefix)));
  const added = lines(git("diff", "--diff-filter=A", "--name-only", `${base}...${head}`, "--", notesDirectory)).filter(
    isNote,
  );
  const notes = added.map((path) => noteAt(head, path));
  if (shipped.length > 0 && notes.length === 0) {
    throw new NoteError(
      [
        "This change touches shipped code but adds no change note:",
        ...shipped.slice(0, 20).map((path) => `  ${path}`),
        ...(shipped.length > 20 ? [`  … and ${shipped.length - 20} more`] : []),
        "",
        `Add ${notesDirectory}/<id>.md (for example the ticket ID). First line: the kind, one of`,
        `${kinds.join(", ")}. Then one to three plain lines on what a user sees.`,
        "Use internal for refactors and test-only work; internal notes stay out of release notes.",
      ].join("\n"),
    );
  }
  return notes.length > 0
    ? `Change notes: ${notes.map((note) => `${note.path} (${note.kind})`).join(", ")}`
    : "No shipped code changed; no change note needed.";
}

try {
  if (options.check !== undefined) {
    if (!options.shipped) throw new NoteError("--check needs --shipped PATH[,PATH...]");
    const shipped = options.shipped.split(",").map((value) => value.trim()).filter(Boolean);
    console.log(check(options.check, shipped));
  } else {
    if (!options.tag) throw new NoteError("--tag NAME (the release being built) is required");
    process.stdout.write(options.all ? changelog(options.tag) : releaseNotes());
  }
} catch (error) {
  if (!(error instanceof NoteError)) throw error;
  console.error(error.message);
  process.exit(1);
}
