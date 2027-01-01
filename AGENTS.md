keep this file up to date

ADM (Agentic Dev Machines) runs coding agents and bots in workspaces on the owner's Kubernetes cluster. The CLI `adm` reaches them through a lifecycle service in the cluster.

**What goes where.** This file has only what every change needs: where things are, the rules that must not be broken, how to test, and the table of area docs. The details of one area go in that area's doc under `docs/areas/`. A new rule that protects something (security, tokens, releases, data) goes in its area doc in full, and here as one line that links to it. A new area doc gets a row in the table.

Current facts only, here and in the area docs. When a ticket lands, update the relevant area doc and add the dated detail (what changed, gotchas, what is still to verify live) as a new file, `docs/notes/ADM-<n>.md` (format in [`docs/notes/README.md`](docs/notes/README.md)), so that pull requests don't conflict. Never add to `docs/implementation-notes.md`, the archive of older notes. For the history behind any area, search both: `grep -rn "ADM-<n>" docs/notes docs/implementation-notes.md` (older tickets are `TASK-<n>`).

Tickets live in Linear (team `TASK`, project `P-TASK-2`). Read [LINEAR.md](LINEAR.md) before touching Linear through the MCP, and the `triage-backlog` skill ([`.agents/skills/triage-backlog/SKILL.md`](.agents/skills/triage-backlog/SKILL.md)) before triaging or grooming the backlog.

Most global skills, the claude.ai connectors, and the `executor`/`playwright` MCP servers are switched off for this project in `.claude/settings.local.json` (gitignored, Nick's machine only). Nothing was deleted: remove an entry there to turn it back on.

Docs: `README.md` (quick start; its images are in `docs/images/` — diagrams are HTML in `docs/diagrams/` rendered by `node scripts/render-doc-diagrams.mjs`, terminal shots by `scripts/render-terminal-screenshot.mjs` from a transcript or, with `--ansi COLSxROWS`, raw PTY output), `docs/installation.md`, `docs/operations.md` (commands, Herdr, verification), `docs/product-requirements.md` (requirements and open decisions), `docs/node-failover.md` (node failover design and the live power-off test), `docs/custom-images.md` (building a project image on `adm-code`; `adm update-workspace NAME --image IMAGE` moves a workspace to a new build), `docs/implementation-contract.md` (implemented API), `deploy/storage.md` (storage and repository bases), `deploy/helm/README.md` (the Helm chart's own docs; not published yet).

# Area docs

**Read the doc of each area you change before you change it.** To find a name, a file or a ticket: `grep -rn WORD docs/areas`. "Above", "below", "next point" or a section name in one of them (Layout, Invariants, Features, Tests, Releases) is from when all of it was one file, and can mean another area doc.

| Doc | What is in it |
| --- | --- |
| [Layout](docs/areas/layout.md) | `src/`; `package.json` overrides; packages/runner; packages/terminal; packages/external-mcp; packages/repositories |
| [Images](docs/areas/images.md) | Image layers; compiling `adm`; the role images |
| [Cluster setup](docs/areas/cluster-setup.md) | `deploy/lifecycle` and StorageClasses; Helm chart; What ADM needs from a cluster; With or without Longhorn; One owner per installation, `adm` or Helm |
| [Access: credentials, logins and egress](docs/areas/access.md) | Workspace egress; Credentials; Infisical; Providers |
| [The lifecycle service and failover](docs/areas/lifecycle.md) | Fencing; The lifecycle's HTTP server; a Pod's identity and the after-lease command; provider-auth away; no exec without Pods; a Pod nobody read; control plane Pods end at once; The lifecycle's Lease; The failover sweep; Lifecycle health; Operation replay; Runtime status; Last restart; Node failure |
| [Creating workspaces, and settings](docs/areas/create-and-settings.md) | Installation defaults; Claude effort; Default model per harness; Shared agents file; Templates; Settings; No agent: `--harness none`; Names; Interactive `adm create` |
| [Bots](docs/areas/bots.md) | Bots (control, reports, messages, adopt); A bot without control; A bot's key; A bot maker's key; Fresh conversation on a cold cache; Emptying a bot's chat; Self-paced wakeups; A schedule is a loop; A bot clears its own chat; Bots know the time |
| [Claude Code](docs/areas/claude-code.md) | A draft in Claude's input box; Claude Code; Claude carries on after its Pod dies; Never read a Claude transcript whole; Claude login refresh mid-turn |
| [Antigravity CLI (`agy`)](docs/areas/agy.md) | `AgySession` over ACP; process lifecycle, `close` and `shutdown`; session persistence and lazy start; runner routes, refusals, drain and idle; steering, cancel, waiting, cut-off turns; process exit |
| [Connectors, the browser and the external MCP](docs/areas/connectors.md) | MCP connectors; Built-in browser; External MCP for Claude |
| [Repositories](docs/areas/repositories.md) | Repositories |
| [Size, stop and start, and the agent queue](docs/areas/power-and-queue.md) | Workspace size and resize; Stop and start; A refused prompt; Idle stop; Scheduling; Waiting for a Pod; Agent queue; Slots per live node |
| [Storage, caches and Docker](docs/areas/storage-and-docker.md) | Docker; Scratch disk; Shared node cache; pnpm's shared store; Disk report; Home directory; Agent shell environment |
| [Timeline, limits and tokens](docs/areas/usage.md) | Where agents' time went; Claude limits; Tokens per agent, ticket and model |
| [The CLI, shells and attach](docs/areas/cli.md) | `adm list`'s tables; What an agent waits for; Managers shown; Harness shown; `adm NAME`; Node headroom; CLI output; Shells; Ports and browser; Herdr; `adm prompt --wait`; Chats in attach; Attach stream |
| [CI and Déjà vu](docs/areas/ci.md) | PRs, merges and release windows; CI's rules; `npm run ci`; Déjà vu; CI's image; tool versions; job `repositories`; audits; What Déjà vu doesn't cover |
| [Tests](docs/areas/tests.md) | Cluster tests; cluster tests on your branch; `run-on-throwaway-machine.sh`; a throwaway cluster; test commands; `adm_command()` and `host-environment.ts`; the fake kubectl; a real Kubernetes API; the recorded API answers; polling loops; `adm`'s stderr; fake servers; runner tests; Flakes; attach and terminal tests; Claude tests: tmux, pinned version, session records; image smoke |
| [Releases, updates and the live cluster](docs/areas/releases.md) | Debugging the live cluster; deploying an unreleased build; change notes; what a release publishes; the CI jobs; glibc; pinned actions, Dependabot; `install.sh`; same release for client and lifecycle; One harness per workspace; pulling the new controller; putting the previous controller back; the maintenance window; A repository's own image; `adm update-workspace` |

# Where things are

`src/`: Rust, the `adm` CLI and the services in the cluster. `packages/runner`: the runner in each workspace Pod, and provider-auth. `packages/terminal`: `adm attach`. `packages/external-mcp`: the MCP for Claude. `packages/repositories`: Go, `/repos` over FUSE. `image/`: the role images and the helpers in them. `deploy/`: the manifests and the Helm chart. `tests/`, `tests/cluster/`: Rust and script tests, cluster tests. `changes/`: change notes. More in [layout](docs/areas/layout.md).

# Rules that must not be broken

The linked doc has the full rule.

- All coding and bot execution runs in workspace Pods. The client is an access plane: each command opens its own `kubectl port-forward` and closes it; no host daemon. `adm serve` starts no host runner; `adm start/stop` start and stop a workspace (ADM-68).
- Workspace identity is an immutable ID, independent of name, Pod and node. Destroy tombstones first; recovery never recreates a deleted workspace. Same-spec `adm create` retries keep the ID, volume and edits.
- Fail loudly: no provider, billing or environment fallback. Provider errors stay visible until an explicit retry. `/resume` after tool effects requires a deliberate follow-up.
- Early alpha: no legacy migration or backwards-compatibility layers, except that `adm update` must keep working from the currently released client (see Releases).
- Don't claim recovery or durability that hasn't been demonstrated end to end. Keep requirements and proposals distinct. Still unvalidated live: native macOS/arm64, cross-node recovery and the node-failure loss window, live Herdr delivery, shared-provider sessions.

**Tokens and access**

- The operator token, provider refresh tokens, the GitHub token and MCP grants never reach a Pod, a log, ADM config, an env file or a service unit. Compare a bearer token only through `TokenDigest` ([access](docs/areas/access.md)).
- Only the operator opens workspace egress or the Kubernetes API, never a bot route or a create field. Never hard-code a cluster range ([access](docs/areas/access.md)).
- All writers of Claude's login go through `write_credentials` ([Claude Code](docs/areas/claude-code.md)). The GitHub login goes only to `https://ghcr.io/token` in an image lookup ([releases](docs/areas/releases.md)).
- A route is declared with who may call it. A Pod's caller is learned only through `authorize_runtime_caller` or `authorize_runtime`, and its identity counts only while its runner holds the lease. An error never quotes a request's body ([lifecycle](docs/areas/lifecycle.md), [layout](docs/areas/layout.md)).
- A Pod route is closed to a bot without control unless it is declared `pod_without_control`. Never declare another route with `Access::BotKey` or `Access::MakerKey`, and never put a token in a workspace's record or a stored request. A bot's key never makes a loop or changes a prompt ([bots](docs/areas/bots.md)).
- Only the lifecycle writes the markers `[owner …]` and `[bot …]`; what others write to a bot is quoted ([bots](docs/areas/bots.md)).
- Never store `None` as a new workspace's connector list: it means all of them. Never quote a connector server's answer. Hidden tools are no security boundary ([connectors](docs/areas/connectors.md), [create and settings](docs/areas/create-and-settings.md)).
- External MCP: nothing of the SDK runs before the bearer check, the lifecycle gets only hashes, an SDK error's message is never logged, and each new top-level command is classified in `ADM_COMMANDS` ([connectors](docs/areas/connectors.md)).
- `runtime-status` is open to whoever reaches the Pod, and a container's `message` is never shown ([lifecycle](docs/areas/lifecycle.md)). `adm port --lan` has no login ([CLI](docs/areas/cli.md)).
- Only times, states, IDs, model names, kinds and counts leave a workspace for the timeline and token use. Never ask an API with the Claude login's token for limits, and let nothing act on these numbers ([usage](docs/areas/usage.md)).
- The Docker engine has no ServiceAccount token and never the label `adm.dev/workspace-id`. Bots never get the shared node cache ([storage and Docker](docs/areas/storage-and-docker.md)).

**Data and running agents**

- An infrastructure error is 503, never 4xx: a runner takes any 4xx for a fence and stops its agent. A route that a Pod calls never starts refusing unknown fields ([lifecycle](docs/areas/lifecycle.md), [layout](docs/areas/layout.md)).
- Nothing writes to the database before the Lease is taken and its token raised. Every store transaction is `Immediate` ([releases](docs/areas/releases.md), [lifecycle](docs/areas/lifecycle.md)).
- A Pod list that failed never means that an agent is gone or idle. The failover sweep deletes only the UID it saw ([lifecycle](docs/areas/lifecycle.md)).
- Never drain an agent whose node is lost; make its new Workload before deleting the old one. What needs the Pod wakes the workspace first ([power and queue](docs/areas/power-and-queue.md)).
- Any doubt whether Longhorn is there counts as Longhorn. Never put `-J size=16` on `adm-replicated` ([cluster setup](docs/areas/cluster-setup.md)).
- No ADM Pod has an `emptyDir`. pnpm's store is copied, never linked ([storage and Docker](docs/areas/storage-and-docker.md)).
- Every git the `/repos` sidecar runs goes through the image's wrapper; never fix fsmonitor in a repository's config ([repositories](docs/areas/repositories.md)).
- Rows of `agent_states` and `token_use` are never removed ([usage](docs/areas/usage.md)).
- Two agy processes never have one conversation open: only `AgySession` starts agy, over ACP or on its own screen ([agy](docs/areas/agy.md)).
- Type text into Claude only through `input()`, never press ctrl+s blindly, and never read a transcript whole ([Claude Code](docs/areas/claude-code.md)).

**Releases and CI**

- Every PR is untrusted until merged: never `pull_request_target`, no more permissions than a job needs, every `uses:` a full commit SHA. Never set the label `workflows-reviewed` on your own PR ([CI](docs/areas/ci.md), [releases](docs/areas/releases.md)).
- The repository is public. A real key that the secret scan finds is revoked first; its value is never written anywhere. Never print or `export` the Déjà vu token ([CI](docs/areas/ci.md)).
- `sha-` means built, not tested; only a GitHub release is tested. Tests can't be skipped for one, a workspace's pass never releases anything, and only the bot that merges starts an urgent one ([CI](docs/areas/ci.md)).
- Main is red when a window is red: nothing merges but the fix or the revert ([CI](docs/areas/ci.md)).
- Every PR that changes shipped code adds `changes/<ticket>.md`. Never delete or rename one ([releases](docs/areas/releases.md)).
- `adm update` must work from the released client, so never rename a release file, and keep the hidden flags that older clients send. Client and lifecycle are on the same release ([releases](docs/areas/releases.md)).
- The new controller image is pulled before anything stops, and a controller that doesn't start is put back only if it never took the Lease ([releases](docs/areas/releases.md)).
- `adm update` changes no workspace's images; only `adm update-workspace` does ([releases](docs/areas/releases.md)).
- A command that changes the control plane from a person's computer first asks whether Helm owns the installation. What setup changes in the manifests, `scripts/build-chart.mjs` changes too ([cluster setup](docs/areas/cluster-setup.md)).
- A new tool never goes in a role image or on top of ADM's files ([images](docs/areas/images.md)).

# Comments

Comments are rare. Write one only for what the code can't show: a value or protocol repeated in another file, language or repository, a limit or quirk of something outside, or a trap that the next change would fall into. Don't say what the code does, and don't tell its history or name its ticket: that goes in the commit message or a doc.

Keep comments that a tool reads: `///` on a clap command or argument is the text of `adm help`, and linters, Dockerfiles and pinned actions (`# v4`) have theirs.

In code you're already changing, delete comments that break this rule and correct those that are out of date. Don't clean up the rest of the repository.

# How to test

- `npm run ci` is all that CI's `verify` runs. Commit first, then run it (or only the suites you touched), then push. Then run the cluster tests on the branch: `gh workflow run cluster-tests.yml --ref BRANCH` ([CI](docs/areas/ci.md), [tests](docs/areas/tests.md)).
- `npm run test:rust` (or `cargo test`), `npm test`, `npm run test:repositories` (needs `/dev/fuse` and `artifact-fs` on `PATH`; skips without FUSE, fails if FUSE exists but the binary is missing). Lint: `cargo clippy --all-targets -- -D warnings`, `npm run check`. CLI shell fixtures need zsh.
- Never run `tests/cluster/up.sh` in a workspace: it installs k3s on that machine. Never run `tmux kill-server` or kill session `claude` in an ADM Pod ([tests](docs/areas/tests.md)).
- A test never reaches the live cluster: Rust tests start `adm` only through `adm_command()`, runner and terminal tests first import `host-environment.ts` ([tests](docs/areas/tests.md)).
- A test never binds port 0, lets go of it and uses the number. It has no sleeps to hide a race ([tests](docs/areas/tests.md)).
