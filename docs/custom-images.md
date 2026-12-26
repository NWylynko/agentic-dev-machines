# Custom coding images

A coding workspace runs the `adm-code` image. If a project needs toolchains that `adm-code` does not have (Rust, Go, a JDK, a database client), build an image on top of it and create the project's workspaces from that image. This repository does the same for itself: the `adm-dev` target in [`image/Dockerfile`](../image/Dockerfile) adds Rust, Go and kubectl.

## What `adm-code` already has

- Node from the image (`/usr/local/bin/node`, version in `ADM_NODE_VERSION`), plus fnm for any other version.
- Build tools: `build-essential`, `curl`, `python3`, `pkg-config`, `openssh-client`, `unzip`, `xz-utils`, `bzip2`, `file`, `patch`, `gnupg`.
- `git`, `gh` (signed in through the cluster's GitHub login), Chromium, `tmux`, `nano`, zsh and passwordless `sudo`.
- Claude Code and the Docker CLI with compose and buildx, which talk to the workspace's own Docker engine.

Don't add something just because it is missing from your laptop. Check the image first:

```sh
docker run --rm --user 1000:1000 --entrypoint sh ghcr.io/nwylynko/agentic-dev-machines/adm-code:latest -c 'command -v cargo go java'
```

## Rules

### Build on the release your cluster runs

- Start `FROM ghcr.io/nwylynko/agentic-dev-machines/adm-code:latest`. `latest` is the newest release, which is what `adm update` installs.
- Only if your cluster is deliberately held on an older release, build from that release's tag instead (`adm-code:sha-<commit>`). The installed client records its release: `cat "$(dirname "$(dirname "$(readlink -f "$(command -v adm)")")")/VERSION"` prints e.g. `sha-1b6ed3a97cc5`. Take no `sha-` tag that isn't on the [Releases](https://github.com/NWylynko/agentic-dev-machines/releases) page: every merge to ADM pushes one, and those aren't fully tested.
- Rebuild on every `adm update`, with `docker build --pull` so Docker fetches the new `latest` rather than reusing its cached copy. Your image includes the agent runtime, Claude Code and the Docker CLI from the release you built on. Workspaces created from an old build keep running that old runtime.
- Push the image to a registry that every cluster node can pull from. ttl.sh images expire (24 h at most). A private GHCR package pulls with the cluster GitHub login: run `adm repos login github` with an account that can read the package (logins from before the `read:packages` scope was added need logging in again), then create the workspace. Other private registries are not supported.

### Only `/workspace` and `~` survive

- The workspace volume is mounted at `/workspace`, and `~` (`/home/node`) is a folder on it. Everything else, including `/usr` and `/opt`, comes from the image and resets when the Pod restarts or moves to another node. Anything an agent installs at runtime with `sudo apt` is gone after a restart.
- So put toolchains in the image.
- Put tools installed with `cargo install` or `go install` on the volume, with their `bin` directories on `PATH`:

  ```dockerfile
  ENV CARGO_INSTALL_ROOT=/workspace/.adm/cargo \
      GOPATH=/workspace/.adm/go \
      PATH=/workspace/.adm/cargo/bin:/workspace/.adm/go/bin:$PATH
  ```

- Don't put caches on the volume. It keeps up to 3 copies of everything, and a cache can always be downloaded or rebuilt. See the next section.

### Use ADM's shared cache

Coding workspaces on the same node share one cache folder, `/var/lib/adm-node-cache`. A second workspace on the same repository then starts with a warm build. `adm-code` already points these caches there with `ENV`, so an image built on it gets this unless it sets the variable itself:

| Cache | Set by `adm-code` |
| --- | --- |
| Go build cache | `GOCACHE=/var/lib/adm-node-cache/go-build` |
| Go module cache | `GOMODCACHE=/var/lib/adm-node-cache/go-mod` |
| npm cache | `npm_config_cache=/var/lib/adm-node-cache/npm` |
| pnpm store | `pnpm_config_store_dir=/var/lib/adm-node-cache/pnpm`, `pnpm_config_package_import_method=copy` and `pnpm_config_enable_global_virtual_store=false`; for pnpm 8 to 10, `~/.config/pnpm/rc` |
| Cargo registry and git checkouts | links in `CARGO_HOME` to `/var/lib/adm-node-cache/cargo/registry` and `cargo/git` |

Cargo has no setting of its own for the registry, so the entrypoint makes those links when the container starts. It does this only when `CARGO_HOME` is unset (`~/.cargo`) or under `/var/lib/adm-scratch`, the Pod's own scratch disk. An existing `registry` folder is never replaced.

What that means for your image:

- **Don't set** `GOCACHE`, `GOMODCACHE`, `npm_config_cache` or the `pnpm_config_` variables above. If you already do, delete the line.
- **Set `CARGO_HOME` only under `/var/lib/adm-scratch`**, as `adm-dev` does (`CARGO_HOME=/var/lib/adm-scratch/cache/cargo`), or leave it unset. Set `CARGO_INSTALL_ROOT` so `cargo install` still lands on the volume.
- **Don't write into `/var/lib/adm-node-cache` at build time.** The node's folder is mounted over it, so anything the image puts there is hidden. Run build-time installs with their own cache, e.g. `RUN --mount=type=cache,target=/root/.npm npm ci`.
- Other caches (pip, Gradle, Maven) are not shared yet. Put them under `/var/lib/adm-scratch/cache`, the Pod's scratch disk, not on the volume.

The image wins. ADM doesn't override a location your image sets. If that location is on the volume (under `/workspace` or `~`), `adm status NAME` and `adm doctor` print a warning naming the variable and what to set instead:

```text
Warning: GOCACHE is /workspace/.adm/go-build-cache, on the replicated work volume: up to 3 copies of a cache that can be rebuilt, shared with no other workspace; set GOCACHE=/var/lib/adm-node-cache/go-build in the image (docs/custom-images.md)
```

Check your image before pushing it:

```sh
docker run --rm --user 1000:1000 --entrypoint sh "$IMAGE" -c 'echo "$GOCACHE $GOMODCACHE $npm_config_cache $pnpm_config_store_dir ${CARGO_HOME:-~/.cargo}"'
```

The folder is capped per node (20Gi by default) and least recently used entries are deleted first, so a cache entry can disappear. The tools download or rebuild it. Bots never get the folder. Workspaces on a node trust each other's build caches (see [operations](operations.md)).

### Leave the base alone

The workspace runtime depends on these. Don't replace, move or reconfigure them:

- the entrypoint (`tini` → `/usr/local/bin/adm-dev-entrypoint`); don't set `ENTRYPOINT` or `CMD`
- user `node` (UID/GID 1000) and its home `/home/node`
- `/usr/local/bin/node`, `NODE_PATH` and everything under `/opt/adm`
- `/usr/local/share/adm/` (zsh setup), `/usr/local/bin/gh` (a wrapper ahead of `/usr/bin/gh`), the `adm-*` helpers in `/usr/local/bin`, and the system git config

**Don't change the image's Node.** A project gets its own Node version from `.node-version` or `.nvmrc`. Interactive shells switch to it when you `cd` into the repository, after you run `fnm install` once; fnm keeps installed versions on the workspace volume. Don't install another Node from apt or NodeSource on top.

**Install as root, check as UID 1000.** The Dockerfile runs as root, but the Pod runs as UID 1000 with most capabilities dropped. A tool installed under `/root`, or with files only root can read, works in `docker build` but fails in the workspace. Run every check as `--user 1000:1000`.

### Installing tools

- Copy toolchains from official images with versions pinned, e.g. `COPY --from=golang:1.26.5-bookworm /usr/local/go /usr/local/go`. You get a signed upstream build with no download script to maintain.
- For direct downloads, pin the version and check a sha256 in the Dockerfile. [`image/Dockerfile`](../image/Dockerfile) does this for fnm and kubectl.
- Keep it lean: run `rm -rf /var/lib/apt/lists/*` after apt, and leave package caches and docs out. Each node pulls the image the first time a workspace lands there, so a large image means a slow start.
- Toolchain test data can fail the credential scan. Go's standard library tests contain sample private keys. Remove them (see the `go-toolchain` stage) rather than adding a scanner exception.

## Example

The `adm-dev` image for this repository, written as a standalone Dockerfile:

```dockerfile
ARG ADM_RELEASE=latest

# Go without its own tests; their private-key fixtures fail the credential scan.
FROM golang:1.26.5-bookworm AS go-toolchain
RUN find /usr/local/go/src \( -name testdata -type d -o -name '*_test.go' \) -prune -exec rm -r {} + \
 && rm /usr/local/go/src/crypto/x509/platform_root_key.pem

FROM ghcr.io/nwylynko/agentic-dev-machines/adm-code:${ADM_RELEASE}
COPY --from=rust:1-bookworm /usr/local/rustup /usr/local/rustup
COPY --from=rust:1-bookworm /usr/local/cargo/bin /usr/local/cargo/bin
COPY --from=go-toolchain /usr/local/go /usr/local/go
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/var/lib/adm-scratch/cache/cargo \
    CARGO_INSTALL_ROOT=/workspace/.adm/cargo \
    GOPATH=/workspace/.adm/go \
    PATH=/workspace/.adm/cargo/bin:/workspace/.adm/go/bin:/usr/local/cargo/bin:/usr/local/go/bin:$PATH
RUN rustup component add clippy rustfmt && cargo --version && go version
```

`RUSTUP_HOME` stays in the image. The toolchain is part of the image, and the `rustup component add` at build time is what puts clippy and rustfmt there. Go's caches come from `adm-code`'s `ENV`, and `CARGO_HOME`'s registry is linked to the shared cache at start (see [Use ADM's shared cache](#use-adms-shared-cache)).

## Testing

A `--version` check proves little. Test the image the way a workspace uses it.

1. **Run the project's real CI on a volume, as UID 1000.** This mirrors a workspace: an initialized volume at `/workspace` and the project checked out on it.

   ```sh
   IMAGE=my-project-dev:test
   docker volume create dev-test
   docker run --rm --mount type=volume,src=dev-test,dst=/workspace --entrypoint /usr/local/bin/adm-init-workspace "$IMAGE" plain
   git archive HEAD | docker run --rm -i --user 1000:1000 --mount type=volume,src=dev-test,dst=/workspace \
     --entrypoint sh "$IMAGE" -ec 'mkdir /workspace/project && tar -x -C /workspace/project'
   docker run --rm --user 1000:1000 --mount type=volume,src=dev-test,dst=/workspace --entrypoint zsh "$IMAGE" \
     -ec 'cd /workspace/project && <install> && <lint> && <test>'
   docker volume rm dev-test
   ```

   Use a volume, not `--tmpfs`. Docker mounts tmpfs `noexec`, so binaries installed there (fnm's Node versions, for one) fail with confusing errors.

2. **Check you didn't break the base.** From an ADM checkout (`npm ci` first), run the `adm-code` smoke test against your image. It covers the runner's startup checks, Claude Code under tmux, the browser, fnm, the Docker CLI and sudo:

   ```sh
   npm run test:image -- "$IMAGE" adm-code
   ```

3. **Scan for credentials,** as CI does for every ADM image:

   ```sh
   root=$(mktemp -d); id=$(docker create "$IMAGE")
   docker export "$id" | tar -x -C "$root"; docker rm "$id"
   node image/scan-secrets.mjs "$root"
   ```

## Use it

```sh
adm create my-project --repo OWNER/REPO --role coding --image registry.example.com/my-project-dev:sha-<commit>
```

`--image` replaces only the agent container. The init and repositories containers still come from the release. The Pod also gets `DOCKER_HOST`, `TESTCONTAINERS_HOST_OVERRIDE=docker`, `DEV_IMAGE` (the image it was started from) and `TZ` from the lifecycle, so don't set them in the image.

### Let the repository name the image

With `--image`, everyone who starts an agent has to know the image. Instead the repository can name it, in the same file its CI can run from, so an agent starts in the build that CI uses.

1. Put one line in `.dev-image` at the top of the repository: the image with its whole digest. The tag is optional and only for people.

   ```text
   registry.example.com/my-project-dev:sha-<commit>@sha256:<digest>
   ```

2. Allow it, once per repository. An image runs with the workspace's logins, so the file can only pick a build in the image repository you name here:

   ```sh
   adm repos dev-image OWNER/REPO registry.example.com/my-project-dev
   ```

Then `adm create NAME --repo OWNER/REPO`, and a bot's `createAgent` for that repository, start from that build and print it.

- **What wins:** `--image` (or a bot's `image`), then the template's image, then `.dev-image`, then the default image. A named image that isn't the repository's works, with a warning.
- **Which file:** the one on GitHub's default branch when the agent is created. An agent that waits in the queue keeps that image.
- **If the image can't be had,** because GitHub doesn't answer, the file is missing or not one such line, or the build is gone, nothing is created and the reason is shown. ADM never takes another image instead.
- **Its age:** from 10 days after the ADM release it is built on, or if that can't be told, create warns. It never refuses an image for its age.
- **To move it,** change the line with a pull request.
- **In CI,** run the tests in the image that the file names, and set `DEV_IMAGE` to that same line, as a workspace has it. If the project uses [Déjà vu](https://github.com/NWylynko/deja-vu), its `scripts/dejavu` (from commit `bd4f5c5` on) compares the two: on another build it says so, runs every test and saves nothing. A suite that never runs in that image always needs `run --outside-dev-image`.
- **Existing agents:** `adm update-workspace NAME` moves an agent that was created with `--repo` and runs a build of that image to the one `.dev-image` names now, instead of to `latest`. It never goes back by itself: if the named image is older than the one that runs, or ADM can't tell, it leaves the agent alone and says why. The ADM release an image is built on counts first, then when it was built. To go back anyway, use `--image`. An agent on another image, the stock one included, keeps following its own.
- `adm repos list` shows what is allowed. `adm repos dev-image OWNER/REPO --clear` takes it back, and so does `adm repos remove`.
- Without `--repo`, or for a repository that isn't allowed one, create works as before. If such a repository has the file, create says that it isn't used.

### Move it to a newer build

Moving a workspace to the newest build of your image:

```sh
adm update-workspace my-project
```

- ADM looks up the `latest` tag of the image repository the workspace already runs and deploys that build by its digest (`my-project-dev@sha256:…`), so a Pod restart never changes the build. Have your image's build push `latest` alongside its `sha-<commit>` tag. The old and new image are printed, with the build's `sha-` tag or commit when the image has `org.opencontainers.image.version` or `org.opencontainers.image.revision` labels.
- This replaces the workspace's Pod with one running the new build, and the init and repositories containers with the installed release's. The workspace keeps its ID and volume: `~`, `/workspace`, agent history and anything you logged into from `~` (a Tailscale login, say). As with every update, the Pod's scratch disk, Docker data and shell sessions are reset.
- If the workspace already runs the `latest` build and everything else from the installed release, ADM says so and leaves it running. If only ADM's own containers or settings are behind, which is normal after `adm update`, it moves them and keeps the same image build.
- If the repository has no `latest` tag or the registry can't be read, that workspace is left alone with the reason. The other workspaces in the command still update, stock ones included, and the command exits non-zero at the end, naming the ones it left. A custom image is never replaced with the release's stock `adm-code` (or `adm-bot`).
- The cluster looks the image up, using its GitHub login for ghcr.io (`adm repos login github`, the login that pulls private packages) and no login for other registries.
- `--image` picks the build yourself, for example to go back to an older one or when there is no `latest` tag. A workspace that already runs that build is left running, whatever the tag is called. A tag you pushed again counts as a new build and is deployed as `TAG@sha256:…`, because a node keeps the build it first pulled for a tag. If the registry can't be read, the update goes ahead with the image you named. It takes one workspace at a time, since images are per workspace:

  ```sh
  adm update-workspace my-project --image registry.example.com/my-project-dev:sha-<commit>
  ```

- A custom image is any role image outside the release's own `adm-code`/`adm-bot` repository, `adm-dev` included. ADM reads it from the workspace's record.
- ADM warns when the `latest` build is built on another ADM release than the installed one, because the workspace then gets that release's agent runtime and Claude Code. Rebuild the image and run the command again. The release comes from the `dev.adm.release` label on ADM's images, which yours inherits; don't set it yourself. Images built on a release from before the label existed get no warning.
- Run `adm update` first if the cluster is on an older release than your build: the release check refuses a mismatched client.
- `adm list`'s `VERSION` is about the stock init and repositories containers, not your image's base, so a custom-image workspace looks current after an update on the current release even if your image was built on an older one.

## Run CI in the same image

Name the image in one file at the top of the repository, `.dev-image`: one line, with the digest.

```text
ghcr.io/OWNER/my-project-dev:sha-<commit>@sha256:<digest>
```

`docker buildx imagetools inspect IMAGE:TAG` prints the digest. A workflow job then starts from it:

```yaml
jobs:
  dev-image:
    runs-on: ubuntu-24.04
    permissions:
      contents: read
    outputs:
      image: ${{ steps.read.outputs.image }}
    steps:
      - uses: actions/checkout@<commit>
        with:
          persist-credentials: false
      - id: read
        run: |
          image=$(cat .dev-image)
          [[ "$image" =~ ^ghcr\.io/OWNER/my-project-dev:sha-[0-9a-f]+@sha256:[0-9a-f]{64}$ ]] || { echo "::error::.dev-image doesn't name our image by digest"; exit 1; }
          echo "image=$image" >> "$GITHUB_OUTPUT"

  test:
    needs: dev-image
    runs-on: ubuntu-24.04
    container:
      image: ${{ needs.dev-image.outputs.image }}
      env:
        DEV_IMAGE: ${{ needs.dev-image.outputs.image }}
```

- **Check the name and the digest,** as above. A pull request can change the file, and the job should run your image or none.
- **Both jobs must check out the same commit.** If the tests use the pull request's own commit (`ref: ${{ github.event.pull_request.head.sha }}`), so does the first job.
- **A private image** also needs `packages: read` on the job, and `credentials` under `container` with `username: ${{ github.actor }}` and `password: ${{ github.token }}`.
- **To move to a new build,** change that line in a pull request. It is tested in the new image.

This repository does the same in `build.yml`, where `scripts/ci-plan.mjs` reads the file. Its `.dev-image` names only released builds of `adm-dev`, because ADM finds an image's age by its GitHub release.

## Limits

- No FUSE and no privileged containers in the workspace Pod. Tests that mount filesystems have to skip.
- Containers run through the workspace's Docker engine Pod (`DOCKER_HOST`), which runs rootless. `docker run --privileged` fails, and `--memory`/`--cpus` are not enforced. Published ports are at `docker:PORT`.
- `kubectl` in the image has no cluster credentials. The Pod's service account token only works with the ADM lifecycle.
