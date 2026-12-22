#!/bin/sh
# Checks Cargo.lock for known vulnerabilities (ADM-163). Unsound, unmaintained
# and yanked crates only warn. The prebuilt cargo-audit is pinned and
# checksummed, and kept in node_modules/.cache.
set -eu
version=0.23.0
sha256=4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811
if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "cargo-audit.sh has a pinned build for Linux x86_64 only; elsewhere, run your own cargo audit" >&2
  exit 1
fi
cd "$(dirname "$0")/.."
name="cargo-audit-x86_64-unknown-linux-musl-v$version"
cache="node_modules/.cache/adm-cargo-audit"
if [ ! -x "$cache/$name/cargo-audit" ]; then
  mkdir -p "$cache"
  curl -fsSL -o "$cache/$name.tgz" "https://github.com/rustsec/rustsec/releases/download/cargo-audit%2Fv$version/$name.tgz"
  echo "$sha256  $cache/$name.tgz" | sha256sum --check --quiet
  tar -xzf "$cache/$name.tgz" -C "$cache"
  rm "$cache/$name.tgz"
fi
exec "$cache/$name/cargo-audit" audit
