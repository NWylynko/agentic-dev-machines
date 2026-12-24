// A release usually changes a few of ADM's own files. A node downloads only
// the image layers it doesn't have, and a changed file makes every layer above
// it new. So in a workspace's images everything big comes first and ADM's
// files last (ADM-100): before that, one changed line in the runner made
// 683 MB of adm-code new.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import YAML from "yaml";

const text = await readFile(new URL("../image/Dockerfile", import.meta.url), "utf8");
const stages = new Map();
let stage;
for (const line of text.replace(/^\s*#.*\n/gm, "").replace(/\\\n/g, " ").split("\n")) {
  const from = /^FROM (\S+) AS (\S+)/.exec(line);
  if (from) stages.set(from[2], (stage = { base: from[1], lines: [] }));
  else if (stage && line.trim()) stage.lines.push(line.trim());
}
const copies = (lines) =>
  lines
    .filter((line) => /^(COPY|ADD) /.test(line))
    .map((line) => ({ line, link: / --link /.test(line), from: / --from=(\S+)/.exec(line)?.[1] }));
// What a stage is built from: the repository's files copied into it, its base
// and every stage it copies from.
const repositoryFiles = (name) => {
  const found = stages.get(name);
  if (!found) return []; // an image from a registry
  return [
    ...repositoryFiles(found.base),
    ...copies(found.lines).flatMap(({ line, from }) => (from ? repositoryFiles(from) : [`${name}: ${line}`])),
  ];
};

for (const role of ["adm-workspace", "adm-bot", "adm-code", "adm-dev"])
  test(`${role} has its tools first and ADM's own files last`, () => {
    const { base, lines } = stages.get(role);
    // The pin of a downloaded tool is no file of ADM's: it changes with the tool.
    const early = repositoryFiles(base).filter((copy) => !copy.includes("packages/repositories/ARTIFACTFS"));
    assert.deepEqual(early, [], `${base}, below ADM's files, must hold tools only`);
    // --link keeps these layers independent of the ones below, and of each other.
    assert.ok(lines.length > 0 && copies(lines).length === lines.length, `${role} may only copy: a tool goes in ${base}`);
    for (const { line, link, from } of copies(lines)) assert.ok(link && from, `${line} needs --link and --from`);
  });

// ADM-276: CI gives the build a new week, and the packages are installed again.
const weekly = "ARG ADM_PACKAGES_WEEK";
const isWeekly = (name) => {
  const found = stages.get(name);
  return Boolean(found) && (found.lines.includes(weekly) || isWeekly(found.base));
};

test("a new week renews Chromium and the Debian packages, and nothing else big", () => {
  for (const role of ["adm-bot", "adm-code", "adm-dev"]) assert.ok(isWeekly(role), `${role} has no weekly packages`);
  const holders = [...stages].filter(([, { lines }]) => lines.includes(weekly)).map(([name]) => name);
  assert.deepEqual(holders, ["agent-tools"], "the stages on top are new with it");
  const { lines } = stages.get("agent-tools");
  const after = lines.slice(lines.indexOf(weekly) + 1);
  assert.match(after[0], /^RUN apt-get update && .*apt-get upgrade -y/);
  assert.equal(after.length, 1, "whatever isn't a package goes above the week, or nodes download it again every week");
  for (const [name, { base, lines }] of stages)
    if (isWeekly(base)) for (const { line, link } of copies(lines)) assert.ok(link, `${name}: ${line} needs --link, or nodes download it again every week`);
});

test("CI works out the week once, for both builds of the images", async () => {
  const { steps } = YAML.parse(await readFile(new URL("../.github/workflows/build.yml", import.meta.url), "utf8")).jobs.image;
  const sets = steps.filter((step) => step.run?.includes("ADM_PACKAGES_WEEK="));
  assert.deepEqual(sets.map((step) => step.run), ['echo "ADM_PACKAGES_WEEK=$(date -u +%G-W%V)" >> "$GITHUB_ENV"']);
  const bakes = steps.filter((step) => step.uses?.startsWith("docker/bake-action@"));
  assert.equal(bakes.length, 2);
  assert.ok(steps.indexOf(sets[0]) < steps.indexOf(bakes[0]));
  for (const { env, with: options } of bakes) assert.doesNotMatch(JSON.stringify([env, options]), /ADM_PACKAGES_WEEK/);
});
