// tests/cluster/up.sh and its neighbours download through tests/cluster/download.sh.
// One 503 from GitHub for Longhorn's files used to fail the whole CI run, with
// "no objects passed to apply" as its last line (ADM-327). These run the real
// shell and the real curl against a server that answers as told. Only `sleep`
// is a fake, which writes down how long it was asked to wait.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const here = new URL(".", import.meta.url).pathname;
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const lines = (text) => text.split("\n").filter(Boolean);

// A server whose nth request gets the nth of `answers`, and every later one the
// last. "cut" closes the connection in the middle of the file.
async function start(t, answers) {
  const dir = mkdtempSync(join(tmpdir(), "adm-download-"));
  let requests = 0;
  const server = createServer((_, response) => {
    const answer = answers[Math.min(requests++, answers.length - 1)];
    if (answer !== "cut") return response.writeHead(answer).end(answer === 200 ? "the file\n" : "an error page\n");
    response.writeHead(200, { "content-length": 1000 });
    response.write("half a fi", () => response.destroy());
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const fake = (name, script) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, name), 0o755);
  };
  fake("sleep", `echo "$1" >> "${dir}/waits"`);
  return {
    dir,
    fake,
    url: `http://127.0.0.1:${server.address().port}/longhorn.yaml`,
    requests: () => requests,
    waits: () => lines(read(join(dir, "waits"))).map(Number),
    sh: (script) =>
      new Promise((resolve) => {
        const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, no_proxy: "127.0.0.1" };
        execFile("sh", ["-eu", "-c", script], { encoding: "utf8", env, timeout: 60_000 }, (error, stdout, stderr) =>
          resolve({ status: error ? error.code : 0, stdout, stderr }));
      }),
  };
}

const download = ({ url, dir }) => `. "${here}download.sh"; download "${url}" "${dir}/file"; echo went on`;

test("a download that gets 503 twice and then 200 passes", async (t) => {
  const server = await start(t, [503, 503, 200]);
  const run = await server.sh(download(server));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(read(join(server.dir, "file")), "the file\n");
  assert.equal(server.requests(), 3);
  assert.equal(server.waits().length, 2);
});

test("a download that always gets 503 waits longer each time, then fails naming the address and the answer", async (t) => {
  const server = await start(t, [503]);
  const run = await server.sh(download(server));
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(lines(run.stderr).at(-1), `download failed after 6 tries: ${server.url} answered 503`);
  assert.equal(server.requests(), 6);
  assert.deepEqual(server.waits(), server.waits().toSorted((a, b) => a - b));
  assert.equal(server.waits().length, 5);
  assert.equal(existsSync(join(server.dir, "file")), false, "the error page is not left behind as the file");
});

test("a download that gets 404 fails at once", async (t) => {
  const server = await start(t, [404]);
  const run = await server.sh(download(server));
  assert.equal(run.status, 1);
  assert.equal(lines(run.stderr).at(-1), `download failed: ${server.url} answered 404`);
  assert.equal(server.requests(), 1);
  assert.deepEqual(server.waits(), []);
});

test("a download whose connection breaks half-way starts again and has the file once", async (t) => {
  const server = await start(t, ["cut", 200]);
  const run = await server.sh(download(server));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(read(join(server.dir, "file")), "the file\n");
});

test("a download that nobody answers is tried again, then fails naming the address and why", async (t) => {
  const server = await start(t, [200]);
  const url = "http://127.0.0.1:1/k3s";
  const run = await server.sh(download({ url, dir: server.dir }));
  assert.equal(run.status, 1);
  assert.match(lines(run.stderr).at(-1), /^download failed after 6 tries: http:\/\/127\.0\.0\.1:1\/k3s gave no whole answer: curl: \(7\) /);
  assert.equal(server.waits().length, 5);
});

// k3s's installer and ADM's install.sh run curl themselves, with these options.
const installer = ({ url, dir }) =>
  `. "${here}download.sh"; curl_tries_again "${dir}"; export CURL_HOME="${dir}"; curl -o "${dir}/file" -sfL "${url}"`;

test("curl inside an installer tries a 503 again", async (t) => {
  const server = await start(t, [503, 200]);
  const run = await server.sh(installer(server));
  assert.equal(run.status, 0, run.stderr);
  assert.equal(read(join(server.dir, "file")), "the file\n");
  assert.equal(server.requests(), 2);
  assert.doesNotMatch(run.stderr, /download failed/);
});

test("curl inside an installer fails at once on a 404 and names the address", async (t) => {
  const server = await start(t, [404]);
  const run = await server.sh(installer(server));
  assert.equal(run.status, 22);
  assert.equal(server.requests(), 1);
  assert.ok(lines(run.stderr).includes(`download failed: ${server.url} answered 404`), run.stderr);
});

test("the image registry's own image is pulled again after a failed pull", async (t) => {
  const server = await start(t, [200]);
  server.fake("docker", `echo "$1" >> "${server.dir}/docker-calls"
[ "$1" != pull ] || [ "$(grep -c pull "${server.dir}/docker-calls")" -ge 3 ] || { echo "503 Service Unavailable" >&2; exit 1; }`);
  server.fake("curl", "exit 0");
  const run = await server.sh(`"${here}registry.sh" "${server.dir}"`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(lines(read(join(server.dir, "docker-calls"))), ["pull", "pull", "pull", "run"]);
  assert.equal(server.waits().length, 2);
});

test("the scripts that set up a cluster download nothing from outside with plain curl", () => {
  for (const script of ["up.sh", "registry.sh", "run-on-throwaway-machine.sh"]) {
    const plain = lines(read(join(here, script))).filter((line) => /^[^#]*\bcurl -/.test(line));
    for (const line of plain) assert.match(line, /http:\/\/(\$outside_address|127\.0\.0\.1):/, `${script}: ${line.trim()}`);
  }
});
