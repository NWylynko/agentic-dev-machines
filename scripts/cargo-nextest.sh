#!/bin/sh
# Runs a command with cargo-nextest on PATH (ADM-242):
#   scripts/cargo-nextest.sh cargo nextest run
# The prebuilt program is pinned and checksummed, and kept in node_modules/.cache.
set -eu
version=0.9.154
sha256=20e8811cceb5e48aadaec635b5f8429933d358ab701891f2eebb31a8e1c080a1
if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "cargo-nextest.sh has a pinned build for Linux x86_64 only; elsewhere, run cargo test" >&2
  exit 1
fi
name="cargo-nextest-$version-x86_64-unknown-linux-musl"
cache="$(cd "$(dirname "$0")/.." && pwd)/node_modules/.cache/adm-cargo-nextest"
if [ ! -x "$cache/$name/cargo-nextest" ]; then
  mkdir -p "$cache/$name"
  curl -fsSL -o "$cache/$name.tgz" "https://github.com/nextest-rs/nextest/releases/download/cargo-nextest-$version/$name.tar.gz"
  echo "$sha256  $cache/$name.tgz" | sha256sum --check --quiet
  tar -xzf "$cache/$name.tgz" -C "$cache/$name"
  rm "$cache/$name.tgz"
fi
PATH="$cache/$name:$PATH" exec "$@"
