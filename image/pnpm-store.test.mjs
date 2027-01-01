// ADM-106: coding workspaces on a node share pnpm's store, and their packages are copies. Real pnpm
// with the image's own settings (the Dockerfile's ENV for pnpm 11 and later, the rc for 8 to 10), a
// made-up registry, and the real cleanup (`adm node-cache-serve`).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execute = promisify(execFile);
const root = new URL("..", import.meta.url).pathname;
const adm = process.env.ADM_BIN ?? join(root, "target/debug/adm");
const SHARED = "/var/lib/adm-node-cache";
const PNPM = {
  "pnpm 10": join(root, "node_modules/pnpm-10/bin/pnpm.cjs"),
  "pnpm 12": join(root, "node_modules/pnpm-12/bin/pnpm.mjs"),
};

/** What the image sets for pnpm, with the shared folder moved to a test's own. */
const imageSettings = async (nodeCache) => {
  const dockerfile = await readFile(join(root, "image/Dockerfile"), "utf8");
  const env = Object.fromEntries(
    [...dockerfile.matchAll(/^ +(pnpm_config_\w+)=(\S+)/gm)].map(
      ([, name, value]) => [name, value],
    ),
  );
  const rc = dockerfile
    .match(/printf '([^']+)' > \/home\/node\/\.config\/pnpm\/rc/)[1]
    .replaceAll("\\n", "\n");
  // Both must name the shared folder, or this test would write to wherever they point.
  assert.equal(env.pnpm_config_store_dir, `${SHARED}/pnpm`);
  assert.match(rc, new RegExp(`^store-dir=${SHARED}/pnpm$`, "m"));
  env.pnpm_config_store_dir = join(nodeCache, "pnpm");
  return { env, rc: rc.replaceAll(SHARED, nodeCache) };
};

const startRegistry = async (directory) => {
  const packages = {};
  for (const [name, dependencies] of [
    ["alpha", { beta: "1.0.0" }],
    ["beta", {}],
  ]) {
    const source = join(directory, name, "package");
    await mkdir(source, { recursive: true });
    const manifest = {
      name,
      version: "1.0.0",
      main: "index.js",
      bin: "index.js",
      dependencies,
    };
    await writeFile(join(source, "package.json"), JSON.stringify(manifest));
    await writeFile(
      join(source, "index.js"),
      `#!/usr/bin/env node\nmodule.exports = "${name}";\n`,
    );
    await writeFile(join(source, "data.txt"), `${name}\n`.repeat(2000));
    await execute("tar", [
      "czf",
      join(directory, `${name}.tgz`),
      "-C",
      join(directory, name),
      "package",
    ]);
    packages[name] = {
      manifest,
      tarball: await readFile(join(directory, `${name}.tgz`)),
    };
  }
  const downloads = [];
  const server = createServer((request, response) => {
    const file = request.url.slice(1);
    const found = packages[file.replace(/\.tgz$/, "")];
    if (!found) return response.writeHead(404).end("{}");
    if (file.endsWith(".tgz")) {
      downloads.push(file);
      return response.end(found.tarball);
    }
    const integrity = `sha512-${createHash("sha512").update(found.tarball).digest("base64")}`;
    const old = "2020-01-01T00:00:00.000Z";
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        name: file,
        "dist-tags": { latest: "1.0.0" },
        time: { created: old, modified: old, "1.0.0": old },
        versions: {
          "1.0.0": {
            ...found.manifest,
            dist: {
              tarball: `http://${request.headers.host}/${file}.tgz`,
              integrity,
            },
          },
        },
      }),
    );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    downloads,
    url: `http://127.0.0.1:${server.address().port}/`,
  };
};

/** A node with its shared folder; `workspace()` is a workspace of its own on it, with its own home. */
const startNode = async (t, pnpm) => {
  const directory = await mkdtemp(join(tmpdir(), "adm-pnpm-store-"));
  let registry;
  t.after(async () => {
    registry?.server.close();
    await rm(directory, { recursive: true, force: true });
  });
  const nodeCache = join(directory, "node-cache");
  const settings = await imageSettings(nodeCache);
  registry = await startRegistry(join(directory, "registry"));
  await mkdir(nodeCache);
  let lockfile;
  const workspace = async (name) => {
    const home = join(directory, name, "home");
    const project = join(directory, name, "project");
    const tools = join(directory, name, "tools");
    await mkdir(join(home, ".config/pnpm"), { recursive: true });
    await writeFile(join(home, ".config/pnpm/rc"), settings.rc);
    await mkdir(project, { recursive: true });
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({
        name: "project",
        version: "1.0.0",
        dependencies: { alpha: "1.0.0" },
      }),
    );
    if (lockfile) await writeFile(join(project, "pnpm-lock.yaml"), lockfile);
    const run = (...args) =>
      execute(process.execPath, [PNPM[pnpm], ...args], {
        cwd: project,
        timeout: 60_000,
        env: {
          PATH: `${tools}:${tools}/bin:${process.env.PATH}`,
          HOME: home,
          PNPM_HOME: tools,
          XDG_CACHE_HOME: join(directory, name, "cache"),
          npm_config_registry: registry.url,
          pnpm_config_registry: registry.url,
          ...settings.env,
        },
      });
    return {
      tools,
      run,
      file: (path) => join(project, "node_modules/alpha", path),
      /** Installs, and says which packages were downloaded for it. */
      install: async () => {
        registry.downloads.length = 0;
        await run("install");
        lockfile ??= await readFile(join(project, "pnpm-lock.yaml"), "utf8");
        return [...registry.downloads].sort();
      },
    };
  };
  /** Every package file in the store, by path. */
  const store = async () => {
    const files = {};
    for (const entry of await readdir(join(nodeCache, "pnpm"), {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && path.includes("/files/"))
        files[path] = await readFile(path, "utf8");
    }
    return files;
  };
  /** The cleanup with no room at all: it deletes everything not used within a day. */
  const cleanUp = async () => {
    const { stderr } = await execute(
      adm,
      ["node-cache-serve", "--once", "--root", nodeCache],
      {
        env: {
          PATH: process.env.PATH,
          ADM_NODE_CACHE_CAP: "0",
          ADM_STATE_DIR: join(directory, "state"),
        },
      },
    );
    return stderr;
  };
  return { nodeCache, workspace, store, cleanUp };
};

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000);
const INDEX = '#!/usr/bin/env node\nmodule.exports = "alpha";\n';

for (const pnpm of Object.keys(PNPM)) {
  test(`${pnpm}: a second workspace downloads nothing, and an edit in one reaches neither the store nor the other`, async (t) => {
    const node = await startNode(t, pnpm);
    const first = await node.workspace("first");
    assert.deepEqual(await first.install(), ["alpha.tgz", "beta.tgz"]);
    const second = await node.workspace("second");
    assert.deepEqual(await second.install(), []);

    const before = await node.store();
    assert.ok(
      Object.values(before).includes(INDEX),
      Object.keys(before).join("\n"),
    );
    for (const workspace of [first, second])
      assert.equal((await stat(workspace.file("index.js"))).nlink, 1);
    await appendFile(first.file("index.js"), "// edited\n");
    assert.deepEqual(await node.store(), before);
    assert.equal(await readFile(second.file("index.js"), "utf8"), INDEX);
    // Nor a workspace that installs afterwards.
    const third = await node.workspace("third");
    assert.deepEqual(await third.install(), []);
    assert.equal(await readFile(third.file("index.js"), "utf8"), INDEX);
  });

  test(`${pnpm}: a package that the cleanup deleted in part, or all of the store, is downloaded again`, async (t) => {
    const node = await startNode(t, pnpm);
    await (await node.workspace("first")).install();
    const indexFile = Object.entries(await node.store()).find(
      ([, text]) => text === INDEX,
    )[0];
    await utimes(indexFile, daysAgo(3), daysAgo(3));
    assert.match(await node.cleanUp(), /evicted 1 entry/);
    assert.ok(!(indexFile in (await node.store())));
    const second = await node.workspace("second");
    assert.deepEqual(await second.install(), ["alpha.tgz"]);
    assert.equal(await readFile(second.file("index.js"), "utf8"), INDEX);
    assert.equal(
      (await readFile(second.file("data.txt"), "utf8")).length,
      12_000,
    );

    // Nobody installed anything for days.
    for (const entry of await readdir(node.nodeCache, {
      recursive: true,
      withFileTypes: true,
    }))
      if (entry.isFile())
        await utimes(
          join(entry.parentPath, entry.name),
          daysAgo(3),
          daysAgo(3),
        );
    await node.cleanUp();
    assert.deepEqual(await node.store(), {});
    if (pnpm !== "pnpm 10")
      assert.ok(
        (await stat(join(node.nodeCache, "pnpm/v11/index.db"))).size > 0,
        "pnpm's index is kept",
      );
    const third = await node.workspace("third");
    assert.deepEqual(await third.install(), ["alpha.tgz", "beta.tgz"]);
    assert.equal(await readFile(third.file("index.js"), "utf8"), INDEX);
  });

  test(`${pnpm}: a tool from pnpm add -g is in its workspace, not in the shared store`, async (t) => {
    const node = await startNode(t, pnpm);
    const workspace = await node.workspace("first");
    await workspace.run("add", "-g", "alpha");
    const inStore = await readdir(join(node.nodeCache, "pnpm"), {
      recursive: true,
    });
    assert.deepEqual(
      inStore.filter((path) => path.split("/").includes("links")),
      [],
    );
    const inWorkspace = await readdir(workspace.tools, { recursive: true });
    assert.ok(
      inWorkspace.some((path) => path.endsWith("node_modules/alpha/data.txt")),
      inWorkspace.join("\n"),
    );
  });
}
