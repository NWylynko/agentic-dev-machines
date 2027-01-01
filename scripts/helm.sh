#!/bin/sh
# Runs the Helm that the chart's tests use (ADM-311):
#   scripts/helm.sh lint DIRECTORY
# Only for tests: nobody needs Helm to use ADM. The program is pinned and
# checksummed, and kept in node_modules/.cache.
set -eu
version=4.3.3
case "$(uname -sm)" in
  "Linux x86_64") platform=linux-amd64; sha256=6cdf79e68da335e67f615c89c9ff090ff4733dbfef5ee8fd5f93ffbdd7460656 ;;
  "Linux aarch64") platform=linux-arm64; sha256=4df87b2eb63600185b960efb3eb16524e4cc50a0165555943639fae4ca462637 ;;
  *) echo "helm.sh has a pinned build for Linux only" >&2; exit 1 ;;
esac
cache="$(cd "$(dirname "$0")/.." && pwd)/node_modules/.cache/adm-helm"
helm="$cache/helm-$version-$platform"
if [ ! -x "$helm" ]; then
  mkdir -p "$cache"
  # Tests that start together each download it, and the last one's stays.
  folder=$(mktemp -d "$cache/download.XXXXXX")
  trap 'rm -rf "$folder"' EXIT
  # Every run of the Rust tests in CI needs this, so one 503 or a connection
  # that breaks must not fail it (ADM-327). Waits 1, 2, 4, 8 and 16 s.
  curl -fsSL --retry 5 --retry-connrefused --retry-all-errors --connect-timeout 10 --max-time 300 \
    -o "$folder/helm.tgz" "https://get.helm.sh/helm-v$version-$platform.tar.gz"
  echo "$sha256  $folder/helm.tgz" | sha256sum --check --quiet
  tar -xzf "$folder/helm.tgz" -C "$folder"
  mv "$folder/$platform/helm" "$helm"
  rm -rf "$folder"
  trap - EXIT
fi
exec "$helm" "$@"
