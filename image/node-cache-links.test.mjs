// TASK-176: adm-node-cache-links puts Cargo's registry, git checkouts and
// package cache locks in the node's shared cache folder, but only for ADM's
// own CARGO_HOME: an image's own CARGO_HOME, or an existing folder, wins.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("./adm-node-cache-links", import.meta.url).pathname;
const run = (env) =>
  execFileSync("sh", [script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });

const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), "adm-node-cache-links-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const nodeCache = join(root, "node-cache");
  mkdirSync(home);
  mkdirSync(nodeCache);
  return { root, home, nodeCache };
};

test("an unset CARGO_HOME (~/.cargo) gets its registry, git and locks from the node cache", (t) => {
  const { home, nodeCache } = fixture(t);
  run({ HOME: home, ADM_NODE_CACHE: nodeCache });
  for (const name of [
    "registry",
    "git",
    ".package-cache",
    ".package-cache-mutate",
  ]) {
    assert.equal(
      readlinkSync(join(home, ".cargo", name)),
      join(nodeCache, "cargo", name),
    );
  }
  assert.ok(lstatSync(join(nodeCache, "cargo/registry")).isDirectory());
  assert.ok(lstatSync(join(nodeCache, "cargo/git")).isDirectory());
  // Running again (every Pod start) changes nothing.
  run({ HOME: home, ADM_NODE_CACHE: nodeCache });
  assert.equal(
    readlinkSync(join(home, ".cargo/registry")),
    join(nodeCache, "cargo/registry"),
  );
});

// adm-dev's CARGO_HOME on the scratch disk is covered by the adm-dev image smoke
// (image/role-smoke.mjs), which runs the real image.

test("an image's own CARGO_HOME, an existing registry, and a missing node cache are left alone", (t) => {
  const { root, home, nodeCache } = fixture(t);
  const own = join(root, "project-cargo");
  run({ HOME: home, CARGO_HOME: own, ADM_NODE_CACHE: nodeCache });
  assert.ok(!existsSync(own));
  mkdirSync(join(home, ".cargo/registry"), { recursive: true });
  run({ HOME: home, ADM_NODE_CACHE: nodeCache });
  assert.ok(
    lstatSync(join(home, ".cargo/registry")).isDirectory(),
    "an existing registry is not replaced",
  );
  assert.equal(
    readlinkSync(join(home, ".cargo/git")),
    join(nodeCache, "cargo/git"),
  );
  const other = join(root, "other-home");
  mkdirSync(other);
  run({ HOME: other, ADM_NODE_CACHE: join(root, "missing") });
  assert.ok(!existsSync(join(other, ".cargo")));
});
