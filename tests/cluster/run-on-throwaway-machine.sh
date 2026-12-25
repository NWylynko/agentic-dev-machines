#!/bin/bash
# Builds the checked-out commit and runs one part of the cluster tests on this
# machine, start to finish (ADM-245). The steps are those of the image,
# binaries and cluster jobs in .github/workflows/build.yml.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 2
. tests/cluster/download.sh
# Out of the environment, so that the build never sees it.
github_token=${CLUSTER_GITHUB_TOKEN:-}
unset CLUSTER_GITHUB_TOKEN
# So is the login to Déjà vu, which only run_tests gets (ADM-242).
declare -A login
for name in DEJAVU_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN; do
  login[$name]=${!name:-}
  unset "$name"
done
work=$HOME/adm-cluster-tests
logs=$work/logs
usage() {
  cat <<USAGE
usage: CLUSTER_GITHUB_TOKEN=... tests/cluster/run-on-throwaway-machine.sh --throwaway-machine (--part NAME [--built DIR] | --release TAG)

Builds the checked-out commit's images and binaries, brings up k3s with that ADM,
and runs one part of the cluster tests, on the same kind of cluster as the job
cluster in build.yml. Takes about 15 minutes.

It takes over the machine: as root it installs packages and a cluster, changes
kernel settings and deletes preinstalled software to free disk. Run it only on
a fresh Ubuntu 24.04 machine (x86_64, 3 CPUs, 5 GB memory, 40 GB free disk)
with Docker and passwordless sudo, and delete the machine afterwards. It
publishes nothing.

CLUSTER_GITHUB_TOKEN must be a real GitHub token that can only read public
repositories: it becomes the test cluster's GitHub login, and tests clone from
github.com with it. In a GitHub workflow the job's own read-only token will do.
It is never printed or written to the logs.

  --throwaway-machine  this machine may be wrecked; nothing runs without it
  --part NAME          workspaces, queue or storage. Each needs a machine of its own
  --built DIR          don't build: use DIR/dist (release assets) and
                       DIR/registry (an image registry's files) of this commit
  --release TAG        don't build or test: install the published release TAG
                       (sha-...) and leave its cluster running, to try things on

Logs, with the time per phase in summary.txt: $logs
Exit code: 0 all tests passed (with --release: the cluster is up), 1 a test failed, 2 refused to run,
3 building or bringing up the cluster failed, so the tests say nothing.
USAGE
}

throwaway='' part='' built='' published=''
while [ $# -gt 0 ]; do
  case "$1" in
    --throwaway-machine) throwaway=1 ;;
    --part)
      part=${2:-}
      case "$part" in workspaces | queue | storage) ;; *) usage >&2; exit 2 ;; esac
      shift ;;
    --built)
      built=$(realpath -e "${2:-}") || { usage >&2; exit 2; }
      shift ;;
    --release)
      published=${2:-}
      [ -n "$published" ] || { usage >&2; exit 2; }
      shift ;;
    --help | -h) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
# One of --part and --release, and --built only with a part.
if [ -z "$throwaway" ] || [ -z "$part$published" ] || { [ -n "$part$built" ] && [ -n "$published" ]; }; then
  usage >&2
  exit 2
fi

# Every reason not to touch this machine, before anything is changed.
reasons=()
refuse() { reasons+=("$1"); }
if [ -n "${ADM_POD_UID:-}${ADM_LIFECYCLE_URL:-}" ] || [ -e /workspace/.adm ]; then refuse "this is an ADM workspace"; fi
if [ -n "${KUBERNETES_SERVICE_HOST:-}" ] || [ -e /var/run/secrets/kubernetes.io ]; then refuse "this is a Kubernetes Pod"; fi
[ -z "${KUBECONFIG:-}" ] || refuse "KUBECONFIG is set: this machine is a client of a cluster"
for path in "$HOME/.kube/config" /etc/rancher /var/lib/rancher /etc/kubernetes /var/lib/kubelet; do
  [ ! -e "$path" ] || refuse "$path exists: this machine has or knows a cluster"
done
[ ! -e "$HOME/.local/bin/adm" ] || refuse "$HOME/.local/bin/adm exists: ADM is installed here"
[ ! -e "$work" ] || refuse "$work exists: a run already used this machine"
if ! grep -qs '^ID=ubuntu$' /etc/os-release || ! grep -qs '^VERSION_ID="24.04"$' /etc/os-release || [ "$(uname -m)" != x86_64 ]; then refuse "not Ubuntu 24.04 on x86_64"; fi
[ -d /run/systemd/system ] || refuse "no systemd, which k3s and iSCSI need"
[ "$(nproc)" -ge 3 ] || refuse "fewer than 3 CPUs: the queue tests don't fit"
[ "$(awk '/^MemTotal/ { print int($2 / 1024) }' /proc/meminfo)" -ge 4700 ] || refuse "less than 5 GB of memory"
[ "$(df --output=avail -BG "$HOME" | tail -1 | tr -dc 0-9)" -ge 40 ] || refuse "less than 40 GB of free disk"
sudo -n true 2>/dev/null || refuse "no passwordless sudo"
if ! docker info >/dev/null 2>&1; then
  refuse "Docker doesn't answer $(id -un)"
elif [ -n "$(docker ps --quiet)" ]; then
  refuse "Docker containers are running: somebody uses this machine"
fi
docker buildx version >/dev/null 2>&1 || refuse "Docker has no buildx"
[ -z "$(git -c core.fsmonitor=false status --porcelain 2>&1)" ] || refuse "the checkout isn't a clean Git commit, so the result would belong to no commit"
[ -n "$github_token" ] || refuse "CLUSTER_GITHUB_TOKEN is not set: give it a read-only GitHub token (see --help)"
if [ ${#reasons[@]} -gt 0 ]; then
  echo "refused to run, nothing was changed:" >&2
  printf -- '- %s\n' "${reasons[@]}" >&2
  exit 2
fi

release=${published:-sha-$(git rev-parse HEAD | cut -c1-12)}
images=nwylynko/agentic-dev-machines
version_of() { sed -n "s/^ARG $1=//p" image/Dockerfile; }
node_version=v$(version_of NODE_VERSION)
export PATH=$work/node-$node_version-linux-x64/bin:$PATH
mkdir -p "$logs"
summary=$logs/summary.txt
echo "cluster tests${part:+ ($part)} of $release" > "$summary"

finish() {
  echo "$2" >> "$summary"
  cp /tmp/outside-services.log "$logs/" 2>/dev/null
  printf '\n'
  cat "$summary"
  echo "logs: $logs"
  exit "$1"
}
# phase NAME COMMAND...: its output also goes to NAME.log, its time to the
# summary, and a failure ends the run. Never call it in a condition or before
# || or &&: bash then ignores set -e in the command, which would carry on
# after a failed step.
phase() {
  local name=$1 start=$SECONDS status
  shift
  printf '\n==> %s\n' "$name"
  (set -e; "$@") 2>&1 | tee "$logs/$name.log"
  status=${PIPESTATUS[0]}
  printf '%-18s %-7s %3d min %02d s\n' "$name" "$([ "$status" = 0 ] && echo ok || echo FAILED)" \
    $(((SECONDS - start) / 60)) $(((SECONDS - start) % 60)) >> "$summary"
  [ "$status" != 0 ] || return 0
  case "$name" in cluster | *-tests) tests/cluster/diagnose.sh > "$logs/diagnose.log" 2>&1 ;; esac
  case "$name" in
    *-tests) finish 1 "FAILED: see $name.log and diagnose.log" ;;
    *) finish 3 "NOT TESTED: $name failed (see $name.log), so this says nothing about the tests" ;;
  esac
}

install_tools() {
  sudo apt-get update -qq
  sudo apt-get install -y -qq curl jq python3 xz-utils
  download "https://nodejs.org/dist/$node_version/node-$node_version-linux-x64.tar.xz" "$work/node.tar.xz"
  tar -xJ -C "$work" -f "$work/node.tar.xz"
}

build_images() {
  export ADM_IMAGE_RELEASE=$release
  local role digest
  mkdir -p "$built/registry"
  tests/cluster/registry.sh "$built/registry"
  docker buildx create --name adm-cluster-tests --driver docker-container --driver-opt network=host
  PUSH_REPO=localhost:5000/$images docker buildx bake --builder adm-cluster-tests --progress plain \
    -f image/docker-bake.hcl --metadata-file "$work/images.json"
  # The tag this build's binaries name.
  for role in $(jq -r 'keys[] | select(startswith("adm-"))' "$work/images.json"); do
    digest=$(jq -er --arg role "$role" '.[$role]["containerimage.digest"]' "$work/images.json")
    docker buildx imagetools create --tag "localhost:5000/$images/$role:$release" "localhost:5000/$images/$role@$digest"
  done
  # Its cache is as big as the images, and the cluster needs the disk.
  docker buildx rm adm-cluster-tests
  docker rm --force adm-ci-registry
}

build_binaries() {
  local rust go role arguments=()
  rust=$(version_of RUST_VERSION)
  go=$(version_of GO_VERSION)
  mkdir -p "$work/cargo"
  npm ci --ignore-scripts
  # In Debian 12's images, like the release: see the binaries job.
  docker run --rm --user "$(id -u):$(id -g)" --env RUSTUP_TOOLCHAIN="$rust" --env CARGO_HOME="$work/cargo" \
    --volume "$work/cargo:$work/cargo" --volume "$PWD:$PWD" --workdir "$PWD" \
    "rust:$rust-bookworm" cargo build --release --locked
  docker run --rm --user "$(id -u):$(id -g)" --env HOME=/tmp --env GOPATH=/tmp/go --env CGO_ENABLED=0 \
    --volume "$work:$work" --volume "$PWD:$PWD" --workdir "$PWD" \
    "golang:$go-bookworm" go build -C packages/repositories -trimpath -ldflags='-s -w' -o "$work/adm-repositories" .
  for role in control repositories workspace code bot; do
    arguments+=("--$role-image" "ghcr.io/$images/adm-$role:$release")
  done
  node scripts/build-release.mjs --version "$release" "${arguments[@]}" \
    --adm target/release/adm --repositories "$work/adm-repositories" --output "$built/dist"
  cp install.sh "$built/dist/install.sh"
}

# up_cluster ARGUMENTS OF up.sh...
up_cluster() {
  CLUSTER_GITHUB_TOKEN=$github_token tests/cluster/up.sh "$@"
}

bring_up_built_cluster() {
  tests/cluster/registry.sh "$built/registry"
  # k3s asks this registry before ghcr.io, where these images are not.
  sudo mkdir -p /etc/rancher/k3s
  printf 'mirrors:\n  ghcr.io:\n    endpoint: ["http://127.0.0.1:5000"]\n' | sudo tee /etc/rancher/k3s/registries.yaml
  # The storage tests are about Longhorn itself (ADM-243).
  local storage=light
  [ "$part" != storage ] || storage=longhorn
  CLUSTER_STORAGE=$storage up_cluster --base-url "$ADM_RELEASE_BASE_URL"
}

run_tests() {
  local name
  for name in "${!login[@]}"; do [ -z "${login[$name]}" ] || export "$name=${login[$name]}"; done
  node scripts/run-cluster-suite.mjs "$part"
}

phase tools install_tools
if [ -n "$published" ]; then
  phase cluster up_cluster --version "$published"
  finish 0 "READY: the cluster runs ADM $published, no test was run"
fi
if [ -z "$built" ]; then
  built=$work/built
  phase images build_images
  phase binaries build_binaries
fi

export ADM_RELEASE_BASE_URL=http://127.0.0.1:8765
python3 -m http.server 8765 --bind 127.0.0.1 --directory "$built/dist" > "$logs/release-assets.log" 2>&1 &
trap 'kill %1' EXIT
phase cluster bring_up_built_cluster
phase "$part-tests" run_tests
finish 0 "PASSED: $part"
