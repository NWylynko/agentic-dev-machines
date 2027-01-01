# Build all ADM runtime roles from shared, pinned build stages.
# Build from the repository root: docker build -f image/Dockerfile --target adm-code .
#
# The workspace images (adm-workspace, adm-bot, adm-code, adm-dev) are built in two parts, so that a
# release makes a node download ADM's changed files and not the tools again (ADM-100). A changed
# layer makes every layer above it new, so:
# - NAME-tools stages hold everything that is installed, each on top of the one before, and none of
#   ADM's own files. A new tool goes there.
# - NAME-files stages hold ADM's own files at their final paths. Each role copies them in last.
# tests/image-layers.test.mjs fails when a file of ADM's gets below a tool.

# ADM's own Node: the build, the control plane, and the workspaces' runner and helpers.
ARG NODE_VERSION=24.18.0
# The same versions as CI: rust-toolchain.toml, packages/repositories/go.mod and
# NODE_VERSION in .github/workflows/build.yml. tests/ci.test.mjs fails if they differ.
ARG GO_VERSION=1.26.12
ARG RUST_VERSION=1.100.1

FROM golang:${GO_VERSION}-bookworm AS go-build
WORKDIR /src/repositories
COPY packages/repositories/go.mod packages/repositories/go.sum ./
RUN go mod download
COPY packages/repositories/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o /out/adm-repositories .

FROM golang:${GO_VERSION}-bookworm AS artifactfs-build
COPY packages/repositories/ARTIFACTFS /tmp/ARTIFACTFS
RUN go install "github.com/cloudflare/artifact-fs/cmd/artifact-fs@$(tr -d '\n' < /tmp/ARTIFACTFS)"

FROM node:${NODE_VERSION}-bookworm AS js-modules
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/runner/package.json packages/runner/package.json
COPY packages/terminal/package.json packages/terminal/package.json
COPY packages/external-mcp/package.json packages/external-mcp/package.json
COPY scripts/patch-pi-interactive.mjs scripts/patch-pi-interactive.mjs
RUN npm ci --ignore-scripts && node scripts/patch-pi-interactive.mjs

# What the runner loads at run time: new only when a dependency changes.
# zod is only in the external MCP's bundle. npm keeps it as an optional peer of the model SDKs, and
# its test files hold a sample JWT, which image/scan-secrets.mjs refuses.
# @playwright/mcp and playwright only go into the images that run Chromium (browser-modules).
FROM js-modules AS runtime-modules
RUN npm prune --omit=dev --ignore-scripts \
 && rm -r node_modules/zod node_modules/@playwright node_modules/playwright node_modules/playwright-core \
 && rm -f node_modules/.bin/playwright node_modules/.bin/playwright-core node_modules/.bin/playwright-mcp

FROM js-modules AS browser-modules
RUN mkdir -p /out/node_modules/@playwright \
 && cp -a node_modules/@playwright/mcp /out/node_modules/@playwright/mcp \
 && cp -a node_modules/playwright /out/node_modules/playwright \
 && cp -a node_modules/playwright-core /out/node_modules/playwright-core

FROM js-modules AS js-build
COPY packages/runner packages/runner
COPY packages/external-mcp packages/external-mcp
RUN npx esbuild packages/runner/src/main.ts --bundle --platform=node --format=esm --packages=external --outfile=/out/runner.mjs \
 && npx esbuild packages/runner/src/bot-mcp.ts --bundle --platform=node --format=esm --packages=external --outfile=/out/bot-mcp.mjs \
 && npx esbuild packages/runner/src/browser-bridge.ts --bundle --platform=node --format=esm --packages=external --outfile=/out/browser-bridge.mjs \
 && npx esbuild packages/runner/src/provider-auth-main.ts --bundle --platform=node --format=esm --packages=external --outfile=/out/provider-auth.mjs \
 && npx esbuild packages/runner/src/agy-gateway-main.ts --bundle --platform=node --format=esm --packages=external --outfile=/out/agy-gateway.mjs \
 && npx esbuild packages/runner/src/remote-env-server.ts --bundle --platform=node --format=esm --outfile=/out/workspace-env.mjs \
 && npx esbuild packages/external-mcp/src/main.ts --bundle --platform=node --format=esm --external:@earendil-works/pi-codemode --outfile=/out/external-mcp.mjs

# adm's dependencies, compiled for an empty adm, so that a change in src/ doesn't compile them
# again (ADM-345). It must end with nothing of the empty adm: Cargo decides by file times what to
# compile, and COPY can bring older ones. With nothing there, it has to compile the real adm.
FROM rust:${RUST_VERSION}-bookworm AS adm-dependencies
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --bin adm \
 && cargo clean --release --package adm && rm -r src \
 && ! find target -name 'adm*' | grep .

FROM adm-dependencies AS adm-build
COPY src ./src
COPY install.sh ./install.sh
RUN cargo build --release --bin adm

FROM debian:bookworm-slim AS kubectl-build
ARG TARGETARCH
# Within one minor version of the cluster (k3s v1.36 in tests/cluster/up.sh).
ARG KUBECTL_VERSION=v1.36.8
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; arch="${TARGETARCH:-amd64}"; \
    curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl"; \
    curl -fsSLo /tmp/kubectl.sha256 "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl.sha256"; \
    echo "$(cat /tmp/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum --check; chmod 0755 /usr/local/bin/kubectl

# A real Kubernetes API for the Rust tests, only in adm-dev (ADM-168). Kubernetes is the cluster
# tests' version (K3S_VERSION in tests/cluster/up.sh), and etcd the one that release is built with.
FROM debian:bookworm-slim AS kube-apiserver-build
ARG TARGETARCH
ARG KUBERNETES_VERSION=1.36.5
ARG KUBERNETES_SHA256_AMD64=5132c822dd6f8b5713130a006117eb7b800738ac7d4e6d3f0cdd6d306bde14fb
ARG KUBERNETES_SHA256_ARM64=36ce8c50ea7b8438d345c0c75b97a8ea302a35207c7b04ca34bd0a0fc25b0059
ARG ETCD_VERSION=3.6.8
ARG ETCD_SHA256_AMD64=cf9cfe91a4856cb90eed9c99e6aee4b708db2c7888b88a6f116281f04b0ea693
ARG ETCD_SHA256_ARM64=438f56a700d17ce761510a3e63e6fa5c1d587b2dd4d7a22c179c09a649366760
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; arch="${TARGETARCH:-amd64}"; case "$arch" in \
      amd64) apiserver="$KUBERNETES_SHA256_AMD64"; etcd="$ETCD_SHA256_AMD64" ;; \
      arm64) apiserver="$KUBERNETES_SHA256_ARM64"; etcd="$ETCD_SHA256_ARM64" ;; \
      *) echo "no kube-apiserver pinned for ${arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /usr/local/bin/kube-apiserver "https://dl.k8s.io/release/v${KUBERNETES_VERSION}/bin/linux/${arch}/kube-apiserver"; \
    curl -fsSLo /tmp/etcd.tar.gz "https://github.com/etcd-io/etcd/releases/download/v${ETCD_VERSION}/etcd-v${ETCD_VERSION}-linux-${arch}.tar.gz"; \
    printf '%s\n' "$apiserver  /usr/local/bin/kube-apiserver" "$etcd  /tmp/etcd.tar.gz" | sha256sum --check; \
    tar -xzf /tmp/etcd.tar.gz -C /usr/local/bin --strip-components=1 --no-same-owner "etcd-v${ETCD_VERSION}-linux-${arch}/etcd"; \
    chmod 0755 /usr/local/bin/kube-apiserver /usr/local/bin/etcd; kube-apiserver --version; etcd --version

# provider-auth's gh. Pinned, since the login needs --no-expiring (2.108.0 and later, ADM-238);
# gh's apt repository only has the newest release.
FROM debian:bookworm-slim AS gh-build
ARG TARGETARCH
ARG GH_VERSION=2.108.0
ARG GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
ARG GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; arch="${TARGETARCH:-amd64}"; case "$arch" in \
      amd64) sha="$GH_SHA256_AMD64" ;; \
      arm64) sha="$GH_SHA256_ARM64" ;; \
      *) echo "no gh build for ${arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz"; \
    echo "$sha  /tmp/gh.tar.gz" | sha256sum --check; \
    tar -xzf /tmp/gh.tar.gz -C /usr/local/bin --strip-components=2 --no-same-owner "gh_${GH_VERSION}_linux_${arch}/bin/gh"; gh --version

FROM node:${NODE_VERSION}-bookworm AS node-dist

# fnm installs the Node versions a project asks for (.node-version, .nvmrc) onto the work volume.
FROM debian:bookworm-slim AS fnm-build
ARG TARGETARCH
ARG FNM_VERSION=1.39.0
ARG FNM_SHA256_AMD64=7807664f39d39fc518da1c35ba0181e4b3267603c4b1dedeb4b5fc6ae440a224
ARG FNM_SHA256_ARM64=4eaff58b2c5bf30d0934027572dd0b5bbb60d2a1af309230b53662d4b1d45599
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN set -eux; case "${TARGETARCH:-amd64}" in \
      amd64) asset=fnm-linux; sha="$FNM_SHA256_AMD64" ;; \
      arm64) asset=fnm-arm64; sha="$FNM_SHA256_ARM64" ;; \
      *) echo "no fnm build for ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/fnm.zip "https://github.com/Schniz/fnm/releases/download/v${FNM_VERSION}/${asset}.zip"; \
    echo "$sha  /tmp/fnm.zip" | sha256sum --check; \
    unzip /tmp/fnm.zip -d /usr/local/bin; chmod 0755 /usr/local/bin/fnm; /usr/local/bin/fnm --version

# The Infisical CLI, for `infisical run` with each shell's INFISICAL_TOKEN (TASK-138, ADM-271).
FROM debian:bookworm-slim AS infisical-build
ARG TARGETARCH
ARG INFISICAL_VERSION=0.46.4
ARG INFISICAL_SHA256_AMD64=552379d791af8b1ee1857caeaaddca2ec562ca0b1e20590608b7fdbbf9cca269
ARG INFISICAL_SHA256_ARM64=f3462b46d1d3025bbdcdf55a25a7f00b6b3b06962d08c456739919d490b9514a
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; arch="${TARGETARCH:-amd64}"; case "$arch" in \
      amd64) sha="$INFISICAL_SHA256_AMD64" ;; \
      arm64) sha="$INFISICAL_SHA256_ARM64" ;; \
      *) echo "no infisical build for ${arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/infisical.tar.gz "https://github.com/Infisical/cli/releases/download/v${INFISICAL_VERSION}/cli_${INFISICAL_VERSION}_linux_${arch}.tar.gz"; \
    echo "$sha  /tmp/infisical.tar.gz" | sha256sum --check; \
    tar -xzf /tmp/infisical.tar.gz -C /usr/local/bin --no-same-owner infisical; infisical --version

# Google's Antigravity CLI, in adm-code, adm-dev and adm-control (ADM-392, ADM-393).
FROM debian:bookworm-slim AS agy-build
ARG TARGETARCH
ARG AGY_VERSION=1.6.6
ARG AGY_BUILD=5246849309868032
ARG AGY_SHA512_AMD64=c094bc26f28e5fe1808ad9dc68362cb1e3d3baa02ddbc7431da85aee76a240887556cb34f412810cc953851b32e5cb9667013795d574b1bcfbb637c89f49c96a
ARG AGY_SHA512_ARM64=cadbc20a94043e7fd7d0c5441bdb98f8545171e8f9aa4f6cd68656278e12d6a9b1853928e26e334133bd6f0ecf25aaa74622f2f76960ee92f308c342e648e900
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; arch="${TARGETARCH:-amd64}"; case "$arch" in \
      amd64) asset=linux-x64/cli_linux_x64.tar.gz; sha="$AGY_SHA512_AMD64" ;; \
      arm64) asset=linux-arm/cli_linux_arm64.tar.gz; sha="$AGY_SHA512_ARM64" ;; \
      *) echo "no agy build for ${arch}" >&2; exit 1 ;; \
    esac; \
    curl -fsSLo /tmp/agy.tar.gz "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_VERSION}-${AGY_BUILD}/${asset}"; \
    echo "$sha  /tmp/agy.tar.gz" | sha512sum --check; \
    tar -xzf /tmp/agy.tar.gz -C /tmp --no-same-owner antigravity; \
    mv /tmp/antigravity /usr/local/bin/agy; chmod 0755 /usr/local/bin/agy; rm /tmp/agy.tar.gz; \
    test "$(/usr/local/bin/agy --version)" = "$AGY_VERSION"

# Déjà vu's command, only in adm-dev, so that the tests an agent passed are left out in CI (ADM-318).
# The release that scripts/dejavu names (tests/dejavu.test.mjs). It has no ARM build: there the
# folder is empty, and scripts/dejavu runs every test.
FROM debian:bookworm-slim AS dejavu-build
ARG TARGETARCH
ARG DEJAVU_VERSION=0.3.0
ARG DEJAVU_SHA256_AMD64=746072a0d88a9e45ab024add324b6fe20d67c47d5542d3f82c4ccac29faf4e23
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eux; mkdir -p /opt/dejavu/bin; \
    if [ "${TARGETARCH:-amd64}" != amd64 ]; then echo "no dejavu build for ${TARGETARCH}"; exit 0; fi; \
    curl -fsSLo /opt/dejavu/bin/dejavu "https://github.com/NWylynko/deja-vu/releases/download/v${DEJAVU_VERSION}/dejavu-linux-x64"; \
    echo "$DEJAVU_SHA256_AMD64  /opt/dejavu/bin/dejavu" | sha256sum --check; \
    chmod 0755 /opt/dejavu/bin/dejavu; test "$(/opt/dejavu/bin/dejavu version)" = "$DEJAVU_VERSION"

FROM debian:bookworm-slim AS workspace-tools
ARG NODE_VERSION
ARG OH_MY_ZSH_REVISION=4d4cfc287e9d887b81242c0e431b5f49f9cec5c1
RUN apt-get update && apt-get install -y --no-install-recommends bash ca-certificates dtach git tini nano sudo wget zsh \
 && printf '#1000 ALL=(ALL) NOPASSWD: ALL\n' > /etc/sudoers.d/adm && chmod 0440 /etc/sudoers.d/adm \
 && groupadd --gid 1000 node && useradd --uid 1000 --gid 1000 --create-home --shell /usr/bin/zsh node \
 && rm -rf /var/lib/apt/lists/*
# The official Node build, laid out as in the node image so `npm install -g` lands on PATH.
COPY --from=node-dist /usr/local/bin/node /usr/local/bin/node
COPY --from=node-dist /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=node-dist /usr/local/include/node /usr/local/include/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
 && node --version && npm --version
COPY --from=fnm-build /usr/local/bin/fnm /usr/local/bin/fnm
RUN git init /opt/adm/oh-my-zsh \
 && git -C /opt/adm/oh-my-zsh remote add origin https://github.com/ohmyzsh/ohmyzsh.git \
 && git -C /opt/adm/oh-my-zsh fetch --depth=1 origin "$OH_MY_ZSH_REVISION" \
 && git -C /opt/adm/oh-my-zsh checkout --detach FETCH_HEAD \
 && apt-get purge -y git && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
# These name files that the role copies in last.
RUN ln -sfn /workspace/.adm/catalog /repos \
 && ln -sfn /workspace/.adm/zsh/.zshrc /home/node/.zshrc \
 && printf '\n# ADM interactive workspace shells.\n. /usr/local/share/adm/zsh-identity.zsh\n' >> /etc/zsh/zshrc
# TASK-87: caches go on the Pod's scratch disk (/var/lib/adm-scratch, one Longhorn copy on the
# Pod's node, deleted with the Pod); installed tools (fnm's Node versions, ~/.local) stay on the
# replicated work volume. The directory is in the image too, so tools work without the mount.
# TASK-176: the content-addressed language caches (Go build and modules, npm, pnpm; Cargo's registry
# through adm-node-cache-links) go in /var/lib/adm-node-cache instead: one host folder per node,
# shared by the coding workspaces there and kept under a cap by the adm-node-cache DaemonSet.
# A bot's is its own scratch disk. Set here, not on the Pod, so a project image's own ENV wins.
# ADM-106: pnpm copies out of its shared store and never links, so that an edit in node_modules stays
# in its workspace. pnpm 11 and later read pnpm_config_* (below); pnpm 8-10 only this rc, seeded into a
# new workspace's ~. Not npm_config_store_dir or an npmrc: npm warns about store-dir on every command.
# Without a global virtual store, or pnpm 11 and later install `pnpm add -g` and `pnpm dlx` tools in the
# shared store itself.
RUN install -d -o 1000 -g 1000 -m 0755 /var/lib/adm-scratch /var/lib/adm-scratch/cache /var/lib/adm-node-cache /home/node/.config /home/node/.config/pnpm \
 && printf 'store-dir=/var/lib/adm-node-cache/pnpm\npackage-import-method=copy\n' > /home/node/.config/pnpm/rc \
 && chown 1000:1000 /home/node/.config/pnpm/rc
# TASK-205/206: agent shells (Pi's bash tool, Claude's Bash, `adm exec`, `adm shell -- CMD`) are
# non-interactive and get only this environment. Installers read an exported SHELL; tools installed
# into ~/.local/bin (work volume) run by name, after /usr/local/bin so ADM's node, gh and adm-*
# helpers there are never shadowed.
ENV SHELL=/usr/bin/zsh \
    USER=node \
    LOGNAME=node \
    PATH=/usr/local/sbin:/usr/local/bin:/home/node/.local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_PATH=/opt/adm/node_modules \
    ADM_NODE_VERSION=${NODE_VERSION} \
    FNM_DIR=/workspace/.adm/fnm \
    XDG_CACHE_HOME=/var/lib/adm-scratch/cache \
    npm_config_cache=/var/lib/adm-node-cache/npm \
    GOCACHE=/var/lib/adm-node-cache/go-build \
    GOMODCACHE=/var/lib/adm-node-cache/go-mod \
    pnpm_config_store_dir=/var/lib/adm-node-cache/pnpm \
    pnpm_config_package_import_method=copy \
    pnpm_config_enable_global_virtual_store=false \
    COREPACK_HOME=/var/lib/adm-scratch/cache/corepack \
    LANG=C.UTF-8
WORKDIR /
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/adm-dev-entrypoint"]

FROM scratch AS workspace-files
COPY LICENSE /usr/share/licenses/adm/LICENSE
COPY image/zshrc image/zsh-identity.zsh /usr/local/share/adm/
COPY --from=js-build /out/runner.mjs /out/bot-mcp.mjs /out/browser-bridge.mjs /out/workspace-env.mjs /opt/adm/
COPY --chmod=755 image/adm-dev-entrypoint image/adm-after-lease image/adm-init-workspace image/adm-shell-session image/adm-agy-screen image/adm-node-cache-links /usr/local/bin/

FROM workspace-tools AS adm-workspace
COPY --link --from=runtime-modules /src/node_modules /opt/adm/node_modules
COPY --link --from=workspace-files / /

# What coding workspaces and bots share on top of adm-workspace: Claude Code
# for `adm claude` (TASK-90) in its tmux session, and curl for a bot's shell.
FROM workspace-tools AS agent-tools
# Pinned, since the Pod cannot auto-update a root-owned install.
ARG CLAUDE_CODE_VERSION=2.1.354
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && npm cache clean --force && claude --version
# CI's ISO week, such as 2026-W52: a new one makes every RUN below new, here and in the stages on
# top, so their Debian packages and Chromium are never older than that (ADM-276). upgrade renews the
# packages of the layers below, and confold keeps the /etc/zsh/zshrc that ADM added a line to.
# A COPY in those stages uses --link, so that nodes don't download those tools again every week.
ARG ADM_PACKAGES_WEEK
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends -o Dpkg::Options::=--force-confold \
 && apt-get install -y --no-install-recommends tmux curl \
 && rm -rf /var/lib/apt/lists/*

FROM workspace-files AS agent-files
COPY --chmod=755 image/adm-claude image/adm-claude-mcp image/adm-claude-credentials image/adm-claude-agents-file image/adm-claude-notes image/adm-claude-status-line /usr/local/bin/

FROM agent-tools AS adm-bot
COPY --link --from=runtime-modules /src/node_modules /opt/adm/node_modules
COPY --link --from=agent-files / /

FROM agent-tools AS code-tools
# Everyday build tools a coding agent expects; npm needs python3, make and g++ for native modules.
RUN apt-get update && apt-get install -y --no-install-recommends git chromium nano wget ca-certificates tmux \
    build-essential curl python3 pkg-config openssh-client unzip xz-utils bzip2 file patch gnupg \
 && install -d -m 0755 /etc/apt/keyrings \
 && wget -qO /etc/apt/keyrings/githubcli-archive-keyring.gpg https://cli.github.com/packages/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && printf 'deb [arch=%s signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main\n' "$(dpkg --print-architecture)" > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update && apt-get install -y --no-install-recommends gh \
 && rm /etc/chromium.d/apikeys \
 && rm -rf /var/lib/apt/lists/*
# The pinned ArtifactFS, behind ADM's script /usr/local/bin/artifact-fs (code-files).
COPY --link --chmod=755 --from=artifactfs-build /go/bin/artifact-fs /usr/local/lib/adm/artifact-fs
# Docker CLI, compose and buildx (static binaries), for the workspace's Docker engine Pod
# through DOCKER_HOST; same release as the engine image pinned in src/workspaces.rs.
COPY --link --from=docker.io/library/docker:29.9.3-cli@sha256:2357639ad1ea7d0194134bf3292622fd4e562483966ed674e5d7c945b5f3b28d /usr/local/bin/docker /usr/local/bin/docker
COPY --link --from=docker.io/library/docker:29.9.3-cli@sha256:2357639ad1ea7d0194134bf3292622fd4e562483966ed674e5d7c945b5f3b28d /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
# In /usr/bin: in /usr/local/bin it would make `npm install -g @infisical/cli` fail (EEXIST).
COPY --link --from=infisical-build /usr/local/bin/infisical /usr/bin/infisical
COPY --link --from=agy-build /usr/local/bin/agy /usr/local/bin/agy
# These name files that the role copies in last. Every new zsh and bash exports a fresh
# INFISICAL_TOKEN from `adm infisical login` (TASK-138).
RUN printf '\n# ADM: INFISICAL_TOKEN from the cluster login (TASK-138).\n. /usr/local/share/adm/infisical-env.sh\n' | tee -a /etc/zsh/zshenv >> /etc/bash.bashrc \
 && git config --system --add credential.https://github.com.helper '!/usr/local/bin/adm-git-credential' \
 && git config --system include.path /workspace/.adm/gitconfig
ENV BASH_ENV=/usr/local/share/adm/infisical-env.sh \
    AGY_CLI_DISABLE_AUTO_UPDATE=true

FROM agent-files AS code-files
COPY --chmod=755 image/adm-git-credential image/adm-github-token image/adm-git-identity image/adm-infisical-token /usr/local/bin/
# Ahead of /usr/bin/gh on PATH: gives gh the cluster's GitHub login (TASK-111).
COPY --chmod=755 image/adm-gh /usr/local/bin/gh
COPY image/browser.mjs /opt/adm/browser.mjs
# The built-in browser for Pi and Claude Code alike.
COPY --chmod=755 image/adm-browser-mcp /usr/local/bin/adm-browser-mcp
# ArtifactFS sets core.fsmonitor in each repository to a hook that execs
# /usr/local/bin/artifact-fs fsmonitor-hook. The hook only reads ArtifactFS state
# under /workspace/.adm/repositories, so the pinned binary answers it here too,
# behind ADM's script, which keeps it to the main checkout (ADM-255).
COPY --chmod=755 image/adm-artifact-fs /usr/local/bin/artifact-fs
COPY --chmod=644 image/adm-infisical-env.sh /usr/local/share/adm/infisical-env.sh

FROM code-tools AS adm-code
COPY --link --from=runtime-modules /src/node_modules /opt/adm/node_modules
COPY --link --from=browser-modules /out/node_modules /opt/adm/node_modules
COPY --link --from=code-files / /

# Go without its own tests: they carry private-key fixtures the image credential scan rejects,
# and building programs never needs them.
FROM golang:${GO_VERSION}-bookworm AS go-toolchain
RUN find /usr/local/go/src \( -name testdata -type d -o -name '*_test.go' \) -prune -exec rm -r {} + \
 && rm /usr/local/go/src/crypto/x509/platform_root_key.pem

FROM rust:${RUST_VERSION}-bookworm AS rust-toolchain
RUN rustup component add clippy rustfmt

# A coding workspace for working on ADM itself: `adm create --role coding --image .../adm-dev:<tag>`.
# It has everything `npm run ci` needs. Go's caches are in the shared node cache from adm-workspace's ENV;
# CARGO_HOME is on the per-Pod scratch disk with its registry and git linked there (TASK-176).
FROM code-tools AS dev-tools
# The installer's tests run it on both awks; mawk stays the default, as on Debian and Ubuntu. jq: the tests of build.yml run its scripts.
RUN apt-get update && apt-get install -y --no-install-recommends gawk jq && update-alternatives --set awk /usr/bin/mawk \
 && rm -rf /var/lib/apt/lists/*
COPY --link --from=rust-toolchain /usr/local/rustup /usr/local/rustup
COPY --link --from=rust-toolchain /usr/local/cargo/bin /usr/local/cargo/bin
COPY --link --from=go-toolchain /usr/local/go /usr/local/go
COPY --link --from=kubectl-build /usr/local/bin/kubectl /usr/local/bin/kubectl
COPY --link --from=kube-apiserver-build /usr/local/bin/kube-apiserver /usr/local/bin/etcd /usr/local/bin/
# In a folder of its own: build.yml's verify gives the folder of `dejavu` to node, and the tests
# take that folder off PATH to run without it.
COPY --link --from=dejavu-build /opt/dejavu /opt/dejavu
# `cargo install`/`go install` binaries on the work volume.
ENV RUSTUP_HOME=/usr/local/rustup \
    CARGO_HOME=/var/lib/adm-scratch/cache/cargo \
    CARGO_INSTALL_ROOT=/workspace/.adm/cargo \
    GOPATH=/workspace/.adm/go \
    PATH=/workspace/.adm/cargo/bin:/workspace/.adm/go/bin:/usr/local/cargo/bin:/usr/local/go/bin:/opt/dejavu/bin:$PATH
RUN cargo --version && cargo fmt --version && cargo clippy --version && go version && kubectl version --client

FROM dev-tools AS adm-dev
COPY --link --from=runtime-modules /src/node_modules /opt/adm/node_modules
COPY --link --from=browser-modules /out/node_modules /opt/adm/node_modules
COPY --link --from=code-files / /

FROM debian:bookworm-slim AS adm-repositories
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates fuse3 git util-linux && rm -rf /var/lib/apt/lists/*
COPY --from=go-build /out/adm-repositories /usr/local/bin/adm-repositories
COPY --from=artifactfs-build /go/bin/artifact-fs /usr/local/bin/artifact-fs
COPY packages/repositories/git /usr/local/lib/adm-repositories/git
RUN chown root:root /usr/local/bin/adm-repositories /usr/local/bin/artifact-fs /usr/local/lib/adm-repositories/git \
 && chmod 0755 /usr/local/bin/adm-repositories /usr/local/bin/artifact-fs /usr/local/lib/adm-repositories/git
# The sidecar mounts FUSE as UID/GID 1000 through setuid fusermount3, which needs /etc/mtab
# (containerd does not create it) and a passwd entry for the mounting user.
RUN ln -s /proc/self/mounts /etc/mtab \
 && groupadd --gid 1000 node && useradd --uid 1000 --gid 1000 --no-create-home --shell /usr/sbin/nologin node

# Not a role, and never published: the /repos file system tests, on what the sidecar ships
# (CI's job `repositories`, ADM-288). Run it privileged, as UID 1000, with the number of runs.
FROM adm-repositories AS repositories-test
COPY --from=go-toolchain /usr/local/go /usr/local/go
COPY --from=go-build --chown=1000:1000 /go/pkg/mod /go/pkg/mod
ENV PATH=/usr/local/go/bin:$PATH GOPATH=/go GOCACHE=/tmp/go-build HOME=/tmp
COPY packages/repositories/ /src/packages/repositories/
COPY image/adm-artifact-fs /src/image/adm-artifact-fs
USER 1000:1000
ENTRYPOINT ["/src/packages/repositories/test.sh", "--every-test"]

FROM node:${NODE_VERSION}-bookworm AS adm-control
COPY --from=adm-build /src/target/release/adm /usr/local/bin/adm
COPY --from=kubectl-build /usr/local/bin/kubectl /usr/local/bin/kubectl
# gh runs `gh auth login --web` for `adm repos login github` (TASK-111).
COPY --from=gh-build /usr/local/bin/gh /usr/bin/gh
# agy runs `agy login --no-browser` and `agy usage` for `adm login agy` (ADM-393).
COPY --from=agy-build /usr/local/bin/agy /usr/local/bin/agy
COPY --from=js-build /out/provider-auth.mjs /opt/adm/provider-auth.mjs
COPY --from=js-build /out/agy-gateway.mjs /opt/adm/agy-gateway.mjs
# The external MCP for Claude (TASK-238): runs this image's adm for approved connectors.
COPY --from=js-build /out/external-mcp.mjs /opt/adm/external-mcp.mjs
COPY --from=runtime-modules /src/node_modules /opt/adm/node_modules
ENV NODE_PATH=/opt/adm/node_modules
WORKDIR /
