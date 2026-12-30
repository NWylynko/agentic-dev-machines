You are the coding agent for the first piece of ticket ADM-392 in this repository (ADM). You work alone and unattended: nobody answers questions, so decide, and say what you decided.

Another agent gets this same brief. Don't look at other branches or pull requests. Your diff will be compared with its diff, and with how this repository already does the same thing for its other tools.

# Goal
ADM's coding images have Google's Antigravity CLI, `agy`, installed and pinned, as they have Claude Code. Only installing it: nothing starts it yet.

# Facts
agy 1.6.6 for Linux, from Google's own release manifests:
- amd64: https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.6-5246849309868032/linux-x64/cli_linux_x64.tar.gz
  sha512 c094bc26f28e5fe1808ad9dc68362cb1e3d3baa02ddbc7431da85aee76a240887556cb34f412810cc953851b32e5cb9667013795d574b1bcfbb637c89f49c96a
- arm64: https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.6-5246849309868032/linux-arm/cli_linux_arm64.tar.gz
  sha512 cadbc20a94043e7fd7d0c5441bdb98f8545171e8f9aa4f6cd68656278e12d6a9b1853928e26e334133bd6f0ecf25aaa74622f2f76960ee92f308c342e648e900
Look inside an archive before you write how to unpack it. `agy --version` prints the version.

# Code to follow
- `image/Dockerfile`: stages `fnm-build` and `infisical-build` are how a pinned, checksummed download for both architectures is done. `agent-tools` has Claude Code. `code-tools` shows how a downloaded tool is copied into the coding images.
- `image/role-smoke.mjs`: `smokeClaudeCodeRunsAsTheWorkspaceUser`, and the part at the end that picks checks per role.
- `tests/image-layers.test.mjs`: reads the Dockerfile and tests it without Docker.
- `docs/notes/README.md`: the format of a note.

# What must be true
1. `agy` is on PATH in adm-code and adm-dev. It is NOT in adm-bot, adm-workspace, adm-control or adm-repositories.
2. The Dockerfile pins the version and both checksums. The build fails on a wrong checksum or an unknown architecture, and runs `agy --version` where it can.
3. The smoke test checks that agy runs as UID 1000 and prints exactly the pinned version in the coding images, and that adm-bot has no agy. The version is written in one place only: the smoke test reads it from the Dockerfile.
4. A test in `tests/image-layers.test.mjs` fails, without Docker, when agy is in the wrong images or a checksum is missing. Write it first and see it fail.
5. `AGENTS.md` says in one or two sentences where agy is and how to bump it, in the bullet about `image/Dockerfile`. `docs/notes/ADM-392.md` has a short note with the size agy adds.

# Rules of this repository
- `AGENTS.md` is about 208 KB. Never read or print it whole: use grep, and cut long lines (`grep -n "image/Dockerfile" AGENTS.md | cut -c1-600`).
- Image layers: a tool is downloaded in its own `NAME-build` stage and copied into a `-tools` stage, never into a role (`adm-code`, `adm-dev`, ...). A `COPY` in or above `code-tools` needs `--link`, so that nodes don't download the tool again with each ADM release or each week's new packages.
- Keep the change small. Change nothing that the goal doesn't need. Comments only where the file already has that kind, one short line.

# Before you finish
- Run `node --test tests/image-layers.test.mjs`, and `node --check image/role-smoke.mjs`.
- Run `npx prettier --check` on a file you changed only if that file passed before your change. Don't reformat a file.
- If Docker works here, build only the new stage (`docker build --target STAGE -f image/Dockerfile .`). If it doesn't, say so.
- Commit on the current branch with a message that starts with "ADM-392: ". Don't push, don't open a pull request, and never touch main.
- Your last message: what you changed, each check you ran with its result, what you did not check, and what you are unsure of.
