#!/usr/bin/env node
// Fails when a Linux binary asks for a newer glibc than ADM supports (ADM-222):
//   node scripts/check-glibc.mjs target/release/adm
// Weak versions count too. The binary starts without them, but the dynamic
// loader prints "weak version `GLIBC_2.39' not found" on every run.
import { execFileSync } from "node:child_process";

export const oldestGlibc = "2.34";

const compare = (a, b) => {
  const [x, y] = [a, b].map((version) => version.split(".").map(Number));
  return x[0] - y[0] || x[1] - y[1];
};

// `readelf --version-info` lists each needed version once, weak or not.
export function neededGlibc(versionInfo) {
  const versions = [...versionInfo.matchAll(/Name: GLIBC_(\d+\.\d+)/g)].map((match) => match[1]);
  return [...new Set(versions)].sort(compare);
}

export const tooNew = (versions) => versions.filter((version) => compare(version, oldestGlibc) > 0);

if (import.meta.main) {
  const [binary] = process.argv.slice(2);
  if (!binary) throw new Error("usage: check-glibc.mjs BINARY");
  const versions = neededGlibc(
    execFileSync("readelf", ["--version-info", "--wide", binary], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }),
  );
  if (!versions.length) throw new Error(`${binary} names no glibc version: not a dynamic Linux binary?`);
  const refused = tooNew(versions);
  if (refused.length) {
    console.error(`${binary} asks for glibc ${refused.join(", ")}; ADM supports ${oldestGlibc} and newer`);
    process.exit(1);
  }
  console.log(`${binary} needs glibc ${versions.at(-1)} at most`);
}
