// TASK-87: an agent hears about disk only when it can act on it inside its
// own workspace: its work volume (~, agent history, /repos edits) or its
// scratch disk (caches, node_modules) at 90% or more. Node disk, Longhorn and
// image cleanup are the operator's (adm doctor) and never reach the agent.
import "./host-environment.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startPodLifecycle, startPodRunner } from "./pod-fixture.ts";

let lastSeq = 0;
const systemPrompt = async (runner, requestId) => {
  await runner.request("/input", "POST", {
    message: "/faux-inspect-system-prompt",
    requestId,
  });
  const event = await runner.event(
    (event) =>
      event.kind === "assistant" && event.data.text.includes('"sections"'),
    lastSeq,
  );
  lastSeq = event.seq;
  return Object.values(JSON.parse(event.data.text).at(-1).content).join("\n");
};

test(
  "an agent is told its own work volume or scratch disk is nearly full, with the biggest folders",
  { timeout: 90000 },
  async (t) => {
    const holder = {};
    t.after(async () => {
      await holder.runner?.stop();
      await holder.lifecycle?.close();
      holder.authority?.close();
      if (holder.directory) await rm(holder.directory, { recursive: true });
    });
    holder.directory = await mkdtemp(join(tmpdir(), "adm-disk-full-"));
    const work = join(holder.directory, "workspace");
    const scratch = join(holder.directory, "scratch");
    const bin = join(holder.directory, "bin");
    for (const dir of [
      join(work, "home", "promo-video"),
      join(work, "home", "notes"),
      join(scratch, "cache", "npm"),
      bin,
    ])
      await mkdir(dir, { recursive: true });
    await writeFile(join(work, "home", "promo-video", "cut.mp4"), Buffer.alloc(3 << 20));
    await writeFile(join(work, "home", "notes", "a.md"), "notes");
    await writeFile(join(scratch, "cache", "npm", "blob"), Buffer.alloc(2 << 20));
    // `df -Pk PATH` as the kernel would report it; used KiB per mount in files.
    const usage = (name) => join(holder.directory, `${name}-used-kib`);
    await writeFile(
      join(bin, "df"),
      `#!/bin/sh\n[ "$1" = -Pk ] || exit 2\ncase "$2" in\n  ${work}) used=$(cat "${usage("work")}"); size=8388608 ;;\n  ${scratch}) used=$(cat "${usage("scratch")}"); size=16777216 ;;\n  *) exit 1 ;;\nesac\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x %s %s %s %s%% %s\\n' "$size" "$used" $((size-used)) $((used*100/size)) "$2"\n`,
    );
    await chmod(join(bin, "df"), 0o755);
    await writeFile(usage("work"), String(1 << 20)); // 1Gi of 8Gi
    await writeFile(usage("scratch"), String(1 << 20)); // 1Gi of 16Gi
    holder.authority = createServer((request, response) =>
      response.writeHead(404, { "content-type": "application/json" }).end("{}"),
    ).listen(0, "127.0.0.1");
    await once(holder.authority, "listening");
    holder.lifecycle = await startPodLifecycle({
      authorityUrl: `http://127.0.0.1:${holder.authority.address().port}`,
    });
    holder.runner = await startPodRunner(holder.directory, holder.lifecycle, {
      id: "coder",
      name: "coder",
      role: "coding",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        ADM_WORK_VOLUME: work,
        ADM_SCRATCH: scratch,
      },
    });
    assert.doesNotMatch(await systemPrompt(holder.runner, "roomy"), /full/);

    await writeFile(usage("work"), String(Math.round(7.4 * (1 << 20))));
    const workFull = await systemPrompt(holder.runner, "work-full");
    assert.match(
      workFull,
      /This workspace's volume is 92% full \(7\.4Gi of 8\.0Gi\)/,
    );
    assert.match(workFull, /Largest in ~: promo-video 3\.0Mi/);
    const note = workFull
      .split("\n")
      .find((line) => line.includes("This workspace's volume"));
    assert.doesNotMatch(note, /Longhorn|\bnodes?\b/i, "operator matters stay out");

    await writeFile(usage("work"), String(1 << 20));
    await writeFile(usage("scratch"), String(Math.round(15.3 * (1 << 20))));
    const scratchFull = await systemPrompt(holder.runner, "scratch-full");
    assert.doesNotMatch(scratchFull, /This workspace's volume is/);
    assert.match(scratchFull, /scratch disk is 95% full \(15\.3Gi of 16\.0Gi\)/);
    assert.match(scratchFull, /npm 2\.0Mi/);

    await writeFile(usage("scratch"), String(1 << 20));
    assert.doesNotMatch(await systemPrompt(holder.runner, "freed"), /full/);
  },
);
