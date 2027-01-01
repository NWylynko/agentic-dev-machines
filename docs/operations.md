# Running ADM

ADM has a Rust CLI and an in-cluster lifecycle service. Every supported client uses its Kubernetes access to reach the cluster; coding and bot agents, their model requests, tools, MCP servers, goals, and schedules run in their own workspace Pods. Terminal and shell attachments are clients; closing one does not stop an agent.

## Client connection

Install ADM on any supported macOS or Linux client with configured Kubernetes access, then run `adm setup` if first installation did not open it. Setup offers to install or update the cluster controller. Client lifecycle commands create a temporary authenticated port-forward that ends with the command. Git and `gh` are needed for repository discovery. Rust, Go, npm, and the checkout are only needed for source development. See [installation and updates](installation.md) for supported platforms and prerequisites.

```sh
adm setup
adm list
adm doctor
```

Setup creates the internal lifecycle credential in Kubernetes only when its Secret is missing and reuses it on later runs. Each client reads it through its selected kubeconfig into memory; no local token file is created by default. Nonsecret connection settings are saved after rollout and an authenticated API check succeed. Explicit `--lifecycle-token-file` or `ADM_LIFECYCLE_TOKEN_FILE` selects a protected client file instead. Automatic setup uses `adm-system`; see [advanced manual installation](installation.md#advanced-manual-installation) for separately managed connections.

`adm doctor` shows whether lifecycle access used the selected explicit URL or a command-scoped port-forward, and reports the actual loopback endpoint for the current invocation. The lifecycle controller continues admitted operations and workspace agents after the client exits.

`adm storage` (`--json`) shows each node's room up to Longhorn's 85% line and what uses it (workspaces, repository bases, image cache, ADM system, container images, other), then the workspaces and repositories that can be removed, biggest first, with the command for each. It only reads. `adm nodes` (`--json`) does the same for memory and CPU: for each node its capacity, what Pods can use of it (allocatable), what is used now, what ADM's workspaces reserve (requests) and may use at most (limits), and how many workspaces it runs. Docker engines and `/repos` sidecars count. It warns when a node's limits add up to more than its allocatable, by the same rule as `adm create` and `adm resize`. Current use comes from metrics-server; without it that column says `metrics unavailable`. `adm images list` shows the cluster image cache (Docker Hub images are downloaded once and shared over the LAN) and each image unpacked in a workspace's Docker with its size and nodes; `adm images prune` empties the cache and `adm images prune --workspaces` removes images no container uses from every workspace's Docker. `adm status NAME` splits one workspace's disk into repos, agent history, Docker, caches and other. A workspace's size counts each of its volumes once: its work volume has a copy on every node, its scratch disks one copy on the node named.

Make sure `$HOME/.local/bin` is on your shell's PATH. `adm doctor` starts with [what ADM needs from the cluster](installation.md#what-the-cluster-needs), each as met, missing or not checked. It then reports local tools, cluster readiness, the default StorageClass, and the selected CLI state directory. Use `adm doctor --storage-class NAME` to inspect another class; node-local storage is labeled explicitly. Diagnostics do not allocate a workspace or install missing prerequisites. Its Workspaces section names each workspace that should run and doesn't, with the reason, and it shows whether GitHub still accepts the cluster's login. Its Failover section says whether the service that moves workspaces off a dead node is running, and on which release (see [node failover](node-failover.md)).

Coding workspaces on the same node share one cache folder for Go's build and module caches, Cargo's registry and git checkouts, npm's cache and pnpm's package store: `/var/lib/adm/node-cache` on the node, `/var/lib/adm-node-cache` in the workspace. A second workspace on the same repository starts with a warm build, and the cached files are on the node once instead of once per workspace. The `adm-node-cache` DaemonSet keeps each node's folder under 20Gi, deleting the least recently used entries first and never one used within the last day; change the cap with `ADM_NODE_CACHE_CAP` in `deploy/lifecycle/control-plane.yaml`, and read what it deleted with `adm system-log --service node-cache`. Bots never get the folder. Coding workspaces on the same node trust each other's build caches: Go's build cache, extracted Go modules, unpacked crates and pnpm's packages are not fully checked again when read, so a compromised workspace could tamper with cached packages and build outputs that the others on its node then use. This is accepted because every coding workspace belongs to the same operator. A project image that sets its own cache location keeps it; when that location is on the replicated work volume, `adm status NAME` and `adm doctor` warn (see [custom images](custom-images.md#use-adms-shared-cache)).

**pnpm: saves disk and downloads, not time.** pnpm copies packages from the shared store into `node_modules` and never links them, so an edit in one workspace's `node_modules` reaches neither the store nor another workspace. Each further workspace on a node that installs the same packages needs no store of its own (0.9 GB for a large project) and downloads none of them (250 to 300 MB). An install takes as long as before, about 40 s for that project, because most of the time goes into writing the files.

- `pnpm store prune` can empty the store for every workspace on the node. They download the packages again.
- `pnpm install --offline` can still fail in a workspace that never installed the project: pnpm's package metadata is not shared.
- A workspace gets the shared store when it is created or updated with `adm update-workspace`. If its `node_modules` is older than that, run `pnpm install` once; until then `pnpm add` stops and says so. One that was created before and uses pnpm 8 to 10 keeps a store of its own.

`adm system-log` prints the last hour of logs from the cluster-owned ADM services (`lifecycle`, `provider-auth`, `failover`, `node-cache` and `external-mcp`), merged in time order with each line prefixed by its service. It reads them with `kubectl logs` through your kubeconfig and needs no lifecycle connection. `--service NAME` limits it to one service, `--since 6h` reads further back, and `--follow` keeps streaming (lines then appear in arrival order). provider-auth logs one JSON line per login, logout, refresh and error, never a token, so `adm system-log --service provider-auth` is the first place to look when agents can't authenticate.

Use `adm login [PROVIDER]` to authenticate once for every existing and new workspace, or `adm logout PROVIDER` to revoke that account. Omitting the provider opens Pi's provider and authentication-method selectors. The host CLI relays Pi's prompts and sign-in instructions while the lifecycle deployment owns the durable auth store on its persistent volume. Agents send their exact projected Pod identity to the lifecycle controller for each auth resolution; the controller validates the current Pod and lease before the authority returns request auth. OAuth refresh is serialized and persisted centrally, and refresh credentials never reach workspace Pods. Requests already admitted when logout begins may finish; requests resolved after logout fail with an explicit authentication error. ADM does not select a fallback provider or credential source. Workspace-scoped `--credential-env` Secret references configure explicit environment variables independently and are not used as a fallback by shared provider authentication.

Each harness has its own default model, an installation setting (see [Settings](#settings)): `adm settings set default-model-pi PROVIDER/MODEL_ID` and `adm settings set default-model-claude sonnet`. A create that names no `--model`, from any client, the external MCP or a bot's `createAgent`, gets the default of its harness; with that default unset it gets no model (Pi and Claude pick their own). The client never picks one itself. `--model` must be one the harness can run, or the create fails and nothing is made: Pi takes `PROVIDER/MODEL_ID` from a logged-in provider, Claude Code takes `opus`, `sonnet`, `haiku` or a `claude-*` id, given bare, as `claude/ID` or as `anthropic/claude-*`, always stored and shown as `claude/ID`. A workspace with no agent (`--harness none`) takes no model.

A Claude Code agent also has an effort level: `adm create NAME --harness claude --effort LEVEL`, else the `default-claude-effort` setting (`medium` unless set). The levels are the pinned Claude Code's: `low`, `medium`, `high`, `xhigh` and `max`. An unknown level, or `--effort` with harness `pi` or `none`, fails and creates nothing; a bot's `createAgent` takes `effort` the same way. ADM passes it as `claude --effort` every time Claude starts, so restarts and `adm update-workspace` keep it, and `adm status` and `adm inspect` show it. To change it for a running session, use Claude Code's own `/effort` command in it (`adm NAME`); that lasts for the session, and the next start goes back to the workspace's level. `faux/faux-1` is a deterministic local test provider and is available only when explicitly selected. It does not call an external model.

Workspace clocks use the installation's timezone, the `default-timezone` setting: `adm settings set default-timezone America/Toronto` (see [Settings](#settings)). It applies at once to every create from any client, the external MCP or a bot; `adm create --timezone ZONE` overrides it for one workspace. Both take only names from the IANA list, aliases such as `US/Eastern` included, spelled as there; `Toronto` or a made-up zone is refused. Unset, workspaces run in UTC. The lifecycle sets it as `TZ` in the agent container. A workspace keeps the zone it was made with, also across `adm update-workspace NAME`; changing `default-timezone` applies to new workspaces only (a workspace with no zone at all still gets the default at its next update). `adm manifest`, rendered on your machine without the installation's settings, uses that machine's zone unless you pass `--timezone`.

```sh
adm status my-project
adm my-project          # open its agent (Pi, Claude Code or agy); same as adm attach my-project
```

Workspace Pods start and supervise their own agents independently of the management host, CLI, SSH, and terminal connections. `adm serve` starts no host-side agent runtime.

### Stop and start a workspace

```sh
adm stop my-project           # waits for its current work, then shuts it down
adm stop my-project --force   # aborts the work and shuts it down now
adm start my-project          # brings it back and waits until it is ready
```

A stopped workspace uses no CPU or memory and holds no agent slot. **Kept:** its volume (`~`, `/repos` checkouts with uncommitted changes, Git state, installed tools), its settings and the agent's conversations, goals and loops. **Lost:** running processes, shells and dev servers; caches; files Git ignores in `/repos` (`node_modules`, build output, `.env`); and all Docker state (images, containers, volumes, databases in them). There is no pause that saves memory.

`adm stop` first waits until the agent's work is over: its turn, a shell command run in the chat, its active goals, and for Claude Code its own open question. A loop's running iteration counts; a loop or wakeup waiting for its time does not, and none starts while the stop waits (a loop still runs for an active goal the stop waits for). A Claude Code background shell does not count. Meanwhile the workspace shows `stopping`, takes no new prompts, goals or loops, and both `adm stop` and `adm status` say what it waits for. Ctrl-C leaves the stop pending; running `adm stop` again follows the same one, `--force` ends the wait, and `adm start` cancels the stop until it begins to shut the workspace down (after that, it starts again once it has stopped). A pending stop survives a lifecycle restart.

Whatever needs the workspace starts it and prints `starting NAME…`: `adm NAME`, `attach`, `shell`, `shells`, `exec`, `port`, `prompt`, `abort`, `clear`, `history`, `browser` and `reconnect`. `adm list`, `adm status` and `adm inspect` don't. A coding agent that takes a queue slot queues again when it starts: `adm start` shows its place in line, and the agent starts by itself when a slot is free, also after Ctrl-C.

`adm prompt` on a stopped workspace waits until it is ready (showing `queued` and its place while it waits for a slot) and then sends the prompt once. Ctrl-C before that leaves the workspace starting but doesn't send the prompt. `adm destroy` works at any point.

A bot has `stopAgent` (with `force`) and `startAgent`. Its `promptAgent` starts a stopped agent and returns at once: the lifecycle keeps the prompt and delivers it once when the agent is ready, in the order the prompts came, also after waiting for a slot or a lifecycle restart (`adm status` counts the prompts that wait; destroying the agent drops them). For a stopped Claude Code agent it must choose `conversation` (`continue` or `clear`), since the prompt cache is usually cold by then and nobody would be there to answer that refusal later. Its other actions start it and wait, but fail with "waits in the queue" instead of hanging when no slot is free. `monitorAgent` on a stopped agent only says since when it is stopped, unless called with `wake: true`. An agent's report to its stopped manager bot starts the bot the same way.

#### Idle agents stop by themselves

A coding agent that has been idle for the whole `coding-agent-idle-stop` period (default `2h`; `adm settings set coding-agent-idle-stop 30m`, `off` never) is stopped like `adm stop` does, so its slot, CPU and memory go to the next agent. The same things are kept and lost, and any prompt starts it again and is delivered. `adm list` shows `idle 1h` and then `stopped (idle)`; `adm status` also says when it will be stopped. Bots and workspaces with no agent (harness `none`) are never stopped for this. The time in `adm list` counts from when the agent, or a bot, last worked, so it can be longer than the period while something below keeps the agent running.

An agent is **not** idle, and the time starts again, while:

- a turn, a shell command from the chat or a Claude Code background task runs, or Claude Code waits for an answer;
- it has an active goal or loop, or a pending wakeup;
- someone is attached to it (`adm NAME`) or has an `adm shell` open;
- a process runs in the background: one an agent or shell left behind (a dev server, `nohup`), an `adm exec`, or something running in a detached shell;
- a container runs in its Docker engine.

`adm status` names what keeps an agent from being idle (`doesn't count as idle because of …`), so a forgotten dev server or container that holds a slot shows there. If ADM can't tell, or the workspace's runner doesn't answer, the agent is not stopped. An agent that waits for its CI or for its manager's answer looks idle and is stopped; the manager's prompt starts it again.

ADM can't see: someone who has Claude's Remote Control open without prompting, an `adm port` with nothing else going on, whether a running process still does anything useful, or a terminal whose connection dropped without closing (it counts as attached until it goes). It looks every 10 seconds, so something shorter in between isn't noticed. A workspace from before this release is not stopped until `adm update-workspace`.

`adm update` skips stopped workspaces. `adm update-workspace NAME` on one records the new images and leaves it stopped; its next start uses them. A workspace last updated before stopping existed can't say when its work ends: run `adm update-workspace` on it first, or stop it with `--force`.

Kubernetes credentials stay on each client. `adm create` records the selected `KUBECONFIG` path list for each coding workspace so coding tools keep using the selected cluster after Pod replacement. Use `--kubeconfig PATHS` or `KUBECONFIG` to select a file or the normal colon-separated merge list; relative entries are made absolute. If neither is set, ADM uses `$HOME/.kube/config`. Kubeconfig contents never enter a workspace Pod. `adm reconnect NAME --kubeconfig PATHS` verifies namespace ownership and updates the coding-tool connection while preserving the workspace ID, files, and history.

The default CLI state directory is `$XDG_DATA_HOME/adm`, or `$HOME/.local/share/adm` when XDG_DATA_HOME is unset. Lifecycle state and deletion work are owned by the in-cluster service on its persistent volume. See [controller installation](installation.md#in-cluster-lifecycle-owner) and [the lifecycle API](lifecycle-api.md) for the management connection and authentication boundary.

#### Where agents' time goes

`adm timeline` lists the coding agents that changed in the last 7 days, destroyed ones too, with how long each was queued, starting, working, idle and stopped. Below them is the average (and median) per project, the part of the ticket's name before the number:

```
AGENT   TICKET   QUEUED  STARTING  WORKING  IDLE  STOPPED  OTHER  NOW
worker  ADM-248  12m     24s       1h 10m   35m   —        —      destroyed

Time per agent, over destroyed agents: average (median)
PROJECT  AGENTS  QUEUED     STARTING   WORKING          IDLE       STOPPED  OTHER  TOTAL
ADM      1       12m (12m)  24s (24s)  1h 10m (1h 10m)  35m (35m)  — (—)    — (—)  1h 57m (1h 57m)
```

`adm timeline NAME` lists each change of one agent and when it happened. `--since 24h` or `30d` picks another period, and `--json` prints every state with its time in milliseconds, for a script.

- Averages count only agents that are destroyed, because a running one's times still grow. The line below them says how many were left out and why.
- **Idle** is any time without a turn, waiting for an answer included. ADM can't tell what an agent waits for (its CI, a review). A command Claude Code left running in the background counts as idle too.
- Work is reported by the workspace's own runner, so an agent on an image from before this release shows its time up as **other** until `adm update-workspace`.
- An agent whose node or Pod dies in the middle of a turn counts as working until its new Pod reports.

#### How much of the Claude limits is used

`adm usage` shows the 5-hour and the 7-day limit of the installation's Claude login (`adm login claude`), and `adm usage --json` the same for a script or a bot. It costs no tokens:

```
5-hour limit: 40 % used, resets in 2h 5m (2030-01-01 12:00Z)
7-day limit:  15 % used, resets in 3d 4h (2030-01-04 14:00Z)
Read 2m ago, by Claude in worker.
```

- Claude Code gets the numbers with each answer. `adm usage` shows the newest ones of all Claude Code agents and bots that run now, with their age. Anything used since then, also outside ADM, isn't in them.
- A limit that has reset since the numbers were read is `unknown`, and so is one that Claude Code didn't give. In `--json` its `usedPercentage` is `null` and `unknown` says why.
- `No numbers yet` means that no running agent has any: none runs, none has had an answer yet, or they are on an image from before this command (`adm update-workspace NAME`).
- After `adm login claude` with another account, the old account's numbers stay until an agent gets its next answer.
- They are for your information: ADM stops and starts nothing by them.
- Your own status line (`/statusline`) keeps working in a workspace.
- Only times, states, names and ticket numbers are kept: nothing an agent was told or wrote. ADM records from the update to this release on, and removes nothing.

#### Which agent, ticket or model used the tokens

`adm usage --by ticket`, `--by agent` and `--by model` show the tokens that agents and bots used in the last 7 days, destroyed ones included:

```
TICKET            REQUESTS   INPUT  CACHE WRITE   CACHE READ   OUTPUT
ADM-1                  412   3,120    1,904,112   48,220,951  310,442
no ticket (bots)       268   1,877    2,410,018   21,004,377   96,120
TOTAL                  680   4,997    4,314,130   69,225,328  406,562
```

- `--since 24h` or `30d` picks another period. `--json` prints the same for a script, with the time of the oldest request on record in `recordedFromMs`.
- Every model request counts once, and the four kinds of tokens stay apart because they weigh differently.
- An agent or bot is counted once it runs on this release (`adm update-workspace NAME`, or a new build of its own image). It then also hands in what the conversations on its volume show from before. That older part is a little too low: Claude Code's transcripts leave out its compactions, prompt suggestions and titles.
- What an agent used in its last second or two before `adm destroy` may be missing.
- Only times, request IDs, model names, kinds and counts are kept, and nothing is removed. Work outside ADM isn't in them.

## Published builds

`.github/workflows/build.yml` tests pull requests in full, on a throwaway cluster too, and publishes nothing from them. A merge to `main` pushes `linux/amd64` images to `ghcr.io/nwylynko/agentic-dev-machines` and nothing else. ADM is released from `main` in windows, four times a day.

| Tag                           | Moves or appears when                          | Tested                                 |
| ----------------------------- | ---------------------------------------------- | -------------------------------------- |
| `sha-<commit>`                | a merge that changes more than Markdown        | **only built and smoke tested**        |
| `sha-<commit>` with a release | a release run was green                        | in full                                |
| `latest`                      | together with that GitHub release              | in full                                |
| `0.1.0`, `v0.1.0`             | the Git tag `v0.1.0` was pushed                | in full, on images of its own          |

**So take a `sha-` tag only from [Releases](https://github.com/NWylynko/agentic-dev-machines/releases).** No `adm` command picks another by itself: `adm update` and `install.sh` take the latest release, `adm update-workspace` the images of the installed one, and a custom image its own `latest`. Only `--image` can name one, and `adm list` then shows `beta`.

A release includes native archives for Linux amd64/arm64 and macOS x86_64/arm64, plus checksums. Each archive contains the CLI, compiled runner/terminal, native production Node dependencies, and lifecycle deployment manifests; Linux archives also include the repository helper. Both controller images in the bundled manifests match the release image. Installation needs no checkout. The bundle records its matching `sha-<commit>` workspace image reference; setup can select a different image.

`v*` tags publish pinned releases; they change neither the installer's latest release nor the images' `latest`. Running a build again keeps published assets, and moves neither `latest` back. A draft left by a failed publish is not reused; delete that draft before running the build again.

### Release runs

**Windows** start at 05:15, 11:15, 17:15 and 23:15 UTC. Each takes the newest commit on `main` that has images, runs every test on it with those images, and only then releases it. It takes about 20 minutes, or 40 with a second try.

- **Nothing to release:** it stops after a minute if only Markdown, `docs/`, `changes/`, tests or CI changed since the last release.
- **A commit whose images aren't there** is left for the next window, with a warning that names it.
- **Who starts it:** the bot adm-dev, on time, with the command below. GitHub's own schedule comes hours late or not at all, so it is only the fallback.
- **One release per window:** a second start stops, green, if the latest release was published after the window began, an urgent one included. What was merged since waits for the next window. If the first start failed or found nothing, a second one can still release.
- **Missing:** the next window takes everything since the last release, and so do its notes.
- **One at a time:** a release run waits for the one before it, and picks its commit when it really starts.

**Start a window by hand,** only as the bot that merges, and without `release-reason`. Outside `main` it is refused:

```sh
gh workflow run build.yml --ref main -f planned-window=true
```

**Did it work?** Look about 45 minutes after the start. Windows are named `Release window`, whoever started them:

```sh
gh run list --workflow build.yml --branch main --limit 40 --json databaseId,displayTitle,event,createdAt,conclusion --jq '.[] | select(.displayTitle == "Release window")'
gh run view ID
```

`gh run view` ends with one of these:

| It says                         | Meaning                                                                    |
| ------------------------------- | -------------------------------------------------------------------------- |
| `Released sha-…`                | done                                                                       |
| `Nothing to release`            | an empty window, or one that has its release already. The line above says which |
| `Nothing was released. JOB: TEST` | red. The job and the test that failed, and a link to the log             |
| no run at all                   | nobody started the window, and GitHub left it out                          |

**When it is red,** nothing is released and `latest` stays where it is. The failed jobs start again once by themselves, on the same commit; if they fail again, that window is over. Then merge nothing but the fix or the revert until the cause is known. The next window starts from the newest commit.

**A run that hangs gets no second try.** GitHub cancels a job that runs into its time limit, and only a failed run is started again. Start it again by hand with `gh run rerun ID --failed`, or leave it to the next window.

**An urgent release** doesn't wait for a window:

```sh
gh workflow run build.yml --ref main -f release-reason="agents can't start since this morning"
```

- **The reason is public** and opens the release notes: one plain line, at most 200 characters, without `@ < > [ ]` or a backtick.
- **It runs the same tests,** and none can be left out. It takes `main`'s newest commit, so wait until that commit's images are there, about 10 minutes after the merge.
- **Look whether it really started,** with `gh run list --workflow build.yml --event workflow_dispatch`. It waits for a release run that is already going, and GitHub keeps only one waiting: a window that comes meanwhile takes its place, and the urgent run shows as cancelled. Start it again then: if the run that was going made a release, the window stops too, and doesn't bring the fix (ADM-359).
- **If it stops because of the reason,** it is started once more by itself and refuses it again. That does no harm: the reason is checked before any other job. Start a new one with a better reason.

Each release's notes start with **What's new**: the change notes (`changes/<id>.md`, format in `changes/README.md`) added since the previous release tag, grouped into New, Fixed, Changed and Removed. Internal notes are left out, and a release with none says "No user-facing changes." Because a release covers everything since the previous tag, docs-only merges, empty windows and red ones in between are included. The full changelog of every release, newest first, is attached to each release as `CHANGELOG.md` (CI never commits it). Releases from before change notes existed are not in it. Render either locally with `node scripts/release-notes.mjs --tag NAME [--all]`. A pull request that touches `src/`, `packages/`, `image/`, `deploy/` or `install.sh` fails the `change-note` check until it adds a note.

The client and the cluster must run the same release, because the client picks a new workspace's images. Once the cluster is updated, every other client gets ``this is adm sha-X, but the cluster runs sha-Y; run `adm update` ``. `adm update` always gets through. Clients from before this check send no release and get the same message. When [Helm installed ADM](installation.md#when-helm-installed-adm), `adm update` installs the client of the cluster's release and leaves the cluster alone.

Before `adm update`, or `adm setup` on an installed cluster, stops the running controller, every node that could take the new one downloads its image. The command says what it waits for. If a node can't get the image, or not within 10 minutes, the command names the node and the reason and ends, and the running controller stays. Nodes that are down, cordoned or tainted don't count. The download is done by a temporary DaemonSet, `adm-system/adm-control-image`. A second one, `adm-control-image-previous`, keeps the running controller's image on the nodes until the end, in case it is needed again; if that image can't be downloaded any more, the command warns and goes on. The command removes both. If one is still there, a command was cut off: the next `adm setup` or `adm update` removes it, or you can with `kubectl -n adm-system delete daemonset adm-control-image adm-control-image-previous`.

**When the new controller doesn't start,** the command puts the whole previous release back and then fails with the reason. It gives up after 90 seconds, or earlier when the controller keeps crashing, because agents stop after 300 seconds without a controller. `adm update` also releases its maintenance window, and puts back the client that matches the cluster or says how.

- **The new controller stays if it may have opened ADM's database,** and the error says so. An older release could lose data there that it doesn't know. Nothing is put back then: find the reason with `adm system-log`, and install a release that works with `install.sh --version RELEASE --no-setup` and `adm setup`.
- **Volume claims, StorageClasses and Longhorn's settings stay as the new release set them.** So does anything that only the new release has.
- **If the command is cut off while it puts the old release back,** no controller may be running. Run `adm update` again, which starts it first, or `kubectl -n adm-system scale deployment adm-lifecycle --replicas=1`. Both start the *new* controller. The command prints this before it stops anything, and also how to install the previous release.
- A first `adm setup` has nothing to put back.

Updating has two commands. `adm update` updates ADM itself: the CLI and the cluster's controller and shared services. Workspaces keep running on their images. `adm update-workspace NAME|ID [NAME|ID...]` then moves the named workspaces and bots, one at a time in the order given, to the images of the release that is already installed. It installs no CLI and doesn't touch the controller, but it is an ordinary command, so a client on another release than the cluster is told to run `adm update` first. Every name is resolved before the first update, so a typo updates nothing. A workspace that is already current is left running, and the command says so: it runs the same build of its image and nothing else the update applies (the init and repositories images, its size, timezone and other settings from this release) would change. It counts as not current when its last update failed or its Pod isn't ready. Any other update replaces the workspace's Pod, which interrupts its agent and ends its shell sessions and Docker state; its ID, volume and agent history are kept. A failed update prints `adm update-workspace ID --operation-id OP`, which resumes the same operation. A workspace on a custom role image (anything outside the release's `adm-code`/`adm-bot` repository) moves to the `latest` build of its own image's repository, pinned to its digest, and the release's init and repositories images. If that build can't be looked up, the workspace is left alone, the others still update and the command exits non-zero. `--image IMAGE` (one workspace only) names the build instead ([custom images](custom-images.md)). Pass `--browser` to give one or more existing bots a headless browser in its own isolated Pod (bots only; refused for coding workspaces before anything changes). Every `adm update-workspace` of a bot that already has a browser also moves its browser to the release's `adm-code` image, including when the bot runs a custom role image. An older client's `adm update --workspace`, which still reaches the new release's controller update, skips such a workspace with a line saying so. `adm update --workspace` is refused with this advice. The `RELEASE` column of `adm list` (`release` in `--json`) is the tag of each workspace's `workspace_image`, so it shows which workspaces are behind, even under a custom role image.

The installer preserves settings and leaves services running on updates. Rerun `adm setup` and select the desired image to update the controller and its management connection. Setup retains its existing credential and PVC; its StorageClass cannot be changed in place. Existing workspace Pods keep their own image and storage settings.

Only the workflow's `promote` and `release` jobs have package write access; the first push creates the GHCR package. If that package is private, coding workspaces pull it with the cluster GitHub login (`adm repos login github`); see [custom images](custom-images.md). A node that cannot pull from GHCR still needs the image imported locally.

## Workspace image and storage

```sh
docker build -f image/Dockerfile -t adm-dev:0.1.0 .
```

For local image development, distribute that exact image to the cluster's nodes and pass `--image adm-dev:0.1.0`. Installed releases default to their matching published GHCR reference unless setup configured another image. Building it on the management host does not make it available to Kubernetes. ADM does not install node helpers or change container-runtime configuration.

ADM uses Longhorn, or [does less without it](../deploy/storage.md#without-longhorn). `adm setup` creates the default StorageClass `adm-replicated` on it, but doesn't install Longhorn itself. The filesystem must support the required mount behavior. Include the lifecycle service's SQLite PVC and workspace volumes in the backup plan; SQLite WAL compatibility is required for the lifecycle state volume.

When a node stays not Ready for 3 minutes, the lifecycle moves each workspace Pod on it by force deleting that Pod. Its Deployment then starts a replacement on a healthy node, where the replicated volume reattaches. Any agent turn in progress on the dead node is lost and must be resumed. A node that keeps going down and coming back moves its workspaces each time. Kubernetes holds an RWO volume on an unreachable node for up to 6 more minutes (its force-detach timeout) before the replacement can mount it, so expect roughly 10 minutes from failure to a working workspace. The runtime lease ensures a returning old Pod never owns the workspace again. Nothing moves if the lifecycle Pod itself is on the dead node. Node-local volumes cannot move.

**Draining a node.** `kubectl drain NODE --ignore-daemonsets` moves ADM's Pods off a node with no `--delete-emptydir-data`. Each workspace on it restarts on another node with `/repos`, `/workspace` and `~` as they were. As with any Pod replacement, an agent's turn in progress stops, and Docker's data, caches and files git ignores in `/repos` start empty. Other software on the node can still need its own flags. A workspace that was already running before this (ADM-126) needs `adm update-workspace NAME` once first; a stopped one gets it at its next `adm start`.

**CPU and memory.** A workspace's limits are `--cpu` and `--memory`: 2 CPU and 4Gi by default for a coding workspace, 500m and 1Gi for a bot. A bot normally uses about half of its 1Gi, and Kubernetes kills one that goes over its limit; give a busier one more with `adm resize`. A coding workspace reserves 500m CPU and 1Gi of memory, or its limits when they are smaller. Bots reserve 100m / 128Mi, and each Docker engine 50m / 128Mi. Kubernetes places Pods by what they reserve, so a cluster is full for a new workspace when no node has 500m / 1Gi unreserved, even if its real use is low. That create then stays Pending: `adm status NAME` shows the Pod's scheduling reason (e.g. `Insufficient cpu`), and it starts by itself when room appears. New workspace Pods also prefer nodes with fewer workspaces, so equal nodes fill evenly. A coding workspace's preference for its Docker engine's node (where its volume is attached) wins over that. Existing workspaces get these settings only when they are replaced (`adm update-workspace`).

**What a workspace commits.** `--memory` and `--cpu` are the limits of the agent's container, and a coding workspace's Docker engine runs in its own Pod on the same node with the same limits (Docker's containers, such as a Postgres, count against the engine's, not the agent's). The `/repos` sidecar adds 512Mi and 2 CPU of its own. So a 4Gi workspace commits about 8.5Gi of memory limits on its node: 4Gi for the agent, 4Gi for Docker and 512Mi for `/repos`.

**Resize.** `adm resize NAME [--memory Q] [--cpu Q]` changes a running workspace's limits in place: the same Pod keeps running, with its scratch disk, Docker data and agent untouched, and the new size is kept by every later Pod (restarts, failover, `adm update-workspace`). `adm status NAME` shows the size on its `Size:` line, `adm inspect NAME` as CPU and Memory. CPU changes and memory increases always apply. A memory decrease applies only when the container already uses less than the new limit; otherwise the kubelet holds it and `adm resize` puts everything back and fails with `resize refused:` and the kubelet's reason, so nothing is killed: free the memory (or restart what holds it) and run it again. Sometimes the kubelet can't read the container's memory use yet; `adm resize` waits up to 60 s for it, then puts everything back and says so. A workspace created before in-place resize has its size fixed in its Pod template, and `adm resize` says to run `adm update-workspace NAME` first. That replaces the Pod, which resets the scratch disk and Docker data; after it, every resize is in place. A coding agent waiting in the Kueue queue (ADM-184) can't be resized until it starts; once it runs, `adm resize` changes its Pods but not its Kueue Workload, which keeps asking for the size it was created with (Kueue refuses changes to an admitted Workload), so the queue's CPU and memory quota counts it at its create-time size.

How it works: a LimitRange `workspace-size` in the workspace's namespace gives the agent's container and the Docker engine's their limits (and the agent's TASK-251 requests), so Pods are admitted at the current size without the size being in the Deployment template, and `adm resize` changes that LimitRange (no rollout) and the running Pods through their `resize` subresource. Every other container (`/repos`, init containers) names its own requests and limits.

**Size checks.** Every create (CLI, external MCP, a bot's `createAgent`) and every resize is refused when its `--memory` or `--cpu` is more than any ready node can hold, naming the largest node and its allocatable. A size that fits but overcommits limits goes ahead with a warning on stderr: for a resize, when the node the workspace runs on would have more limits committed than allocatable (the warning gives the node, its allocatable and the committed limits before and after); for a create, when every node would. Committed limits are the sum of all ADM Pods' container limits on the node, Docker engines and sidecars included. Limits don't decide where a Pod is placed (requests do), so an overcommitted node still starts the workspace; it's the risk of running out of memory under load that the warning is about.

For a deliberately node-local experiment, use `--storage-class local-path --allow-node-local-storage`. This acknowledges that replacement on a different node cannot recover that volume. It is useful for testing Pod replacement on the same node, not evidence of node-failure recovery.

## Coding workspaces

```sh
# Select your authenticated provider/model and configured storage class.
adm create my-project --model PROVIDER/MODEL_ID
adm create my-project --repo OWNER/REPO --model PROVIDER/MODEL_ID
adm my-project                # open the agent in its own harness, like adm attach my-project
adm attach my-project --new   # start a new chat; the earlier one stays in /resume
adm shell my-project
adm shell my-project --manage
adm prompt my-project 'Inspect the repository and describe its current state.'
adm prompt my-project 'Summarise the README.' --wait --timeout 5m   # print the final reply
adm prompt my-project 'Brief: pick up the ticket from its PR.' --clear --wait   # on a new conversation
adm list
adm status my-project
adm inspect my-project
```

`adm create` writes lifecycle stage starts and elapsed stage/total durations to stderr. Without a terminal it prints one line on stdout (`Created NAME (ID): ready`, or that it is queued), and with `--json` the workspace record. It reports the StorageClass lookup, resource apply, deployment readiness, optional repository preparation, and runner startup/registration separately. For `--repo`, creation waits until the owned Pod container is running, prepares the private checkout, then waits for Deployment readiness so a missing repository path cannot block startup. `adm destroy` returns its durable lifecycle operation receipt after deletion is admitted; use `adm destroy NAME --wait` to wait for completion and receive the deleted workspace record. A repeated destroy resumes the same operation, including after service restart. The lifecycle service records a tombstone before namespace cleanup, and stores cleanup stages, timings, and failures in the operation receipt and workspace status. These timings cover ADM's synchronous calls; for example, deployment readiness includes whatever Kubernetes waits on before the Deployment becomes Available, such as storage binding, scheduling, and initialization. Use the slowest stage to guide further measurements; the CLI does not infer a cause or split Kubernetes internals into separate durations.

`create`, `destroy`, `prompt`, `abort`, `start`, `stop` and `reconnect` print one line each, such as `Destroyed NAME (ID)` or `Sent to NAME`; `--json` prints the whole answer, so a script should pass it. `adm list --json` leaves out each agent's first task, which `adm status NAME --json` has. `adm --help` lists the connection options (`--kubeconfig`, `--lifecycle-url` and so on) that every command takes, and `adm --version` names the installed release.

`adm prompt NAME TEXT --model PROVIDER/MODEL_ID` switches a Pi agent to that model before it sends the prompt, and the agent stays on it. It works for an agent that has no model yet, and is refused while the agent is working. A Claude Code agent changes its own model with `/model`.

`adm prompt NAME TEXT --wait` waits for the turn the prompt starts to end and prints the agent's final reply (Pi or a Claude Code agent alike). A failed turn (provider error, aborted or interrupted) exits 1 with the error. `--timeout DURATION` (`90s`, `5m`, up to `1h`; default `10m`) bounds the wait: past it the command exits 1 with `still running`, and the turn carries on. A command that Claude Code left running in the background is no part of the turn: the reply comes when the turn ends, not when the command does. A prompt sent while the agent is already busy joins that turn, so the reply is that turn's last one. A Claude Code agent stuck on its own question exits 1 with the question. Through the external MCP, `--wait` without `--timeout` gets one that fits the `execute` call's `timeoutSeconds` (15 s short of it).

`adm prompt --conversation clear|continue` chooses which conversation takes the prompt; `--clear` is short for `--conversation clear`. `clear` starts the agent on a new, empty conversation with the prompt as its first (only while it is idle; code, commits and files stay, so brief it), and with `--wait` prints the reply from that new conversation. `continue` keeps the current one. Without either, a Claude Code agent whose prompt cache went cold (idle past its cache lifetime, with 30k tokens or more of context) refuses the prompt with what reloading would cost and both ways to choose, as it does when it cannot tell whether its cache is warm; a bot's `promptAgent` takes the same choice as `conversation: "clear"|"continue"`. Any other value fails in argument parsing (exit 2).

`adm clear BOT` empties a bot's chat, so its next turn starts without the old one. Its files, loops, goals and pending wakeup stay, and the old chat stays in `/resume`. It refuses, and says why, while the bot works or waits for an answer, and when a Claude bot has unsent text in its input box (or another screen open there), so that text is never sent or lost. A wakeup that needs a new chat waits for the same reason: `adm status BOT` says so, and it is delivered once the text is sent or deleted. A coding agent has no such command: `adm prompt NAME TEXT --clear` starts its next task in a new chat. `adm status BOT` shows the last times the chat was emptied, and why.

ADM also empties the chat of a bot that has been idle for `bot-idle-clear` (default `1h`, which is how long Claude keeps a chat cached on a plan; `adm settings set bot-idle-clear 10m`, `off` never). It leaves the chat alone while the bot works, waits for an answer or has an active goal, while a background process runs, someone has its terminal or an `adm shell` open, or there is unsent text, and also whenever it can't tell; then it looks again later. The first message in the new chat shows the bot its pending wakeup and its own last message, in case you are answering that. ADM can't see someone who only reads along in Claude's Remote Control. Bots from before this release need `adm update-workspace BOT` first.

**A bot on a schedule** has a loop: a prompt it gets again and again.

```sh
adm loops set toronto-events --daily 07:00 --new-chat 'Find new events and post them.'
adm loops set release-bot --every 6h 'Check for a new release.'
adm loops list                      # every bot, with its last and next run
adm loops run toronto-events ID     # now as well; the plan stays
adm loops stop toronto-events ID    # pause it; adm loops resume starts it again
adm loops delete toronto-events --id ID   # remove it for good
adm loops set toronto-events --id ID --daily 08:15   # change only what you name
```

- **When:** `--daily` is a time on the bot's own clock (its timezone). On a day the clock changes it still runs once: a time that is skipped runs right after the gap, and one that comes twice runs the first time.
- **`--new-chat`** empties the chat before each run, so a run costs no more than the job itself. The prompt must then stand on its own; files, other loops and the wakeup stay.
- **A run is put off, not dropped,** while the bot works, waits for an answer or has unsent text in its input box (a run without `--new-chat` queues behind a turn). `adm status BOT` and `adm loops list` say what it waits for.
- **Missed runs** count as one. A bot that is stopped runs nothing until it is started; runs missed while a loop was stopped are not made up for, and neither is one that was waiting when you stopped it.
- **The bot itself** has the same with its tool `saveLoop`, for its own loops only. `scheduleWakeup` is for the one next check that it times itself. With `clearChat` it empties its own chat between unrelated jobs; `adm status BOT` shows when and why.

The loops belong to the bot, so they follow it into every chat. Pi coding agents have loops too, without `--new-chat`. Bots from before this release need `adm update-workspace BOT` first.

`adm loops list NAME` shows what an agent has scheduled for itself: its active goals, its loops and its pending wakeup, with each one's ID, when it next fires (in your timezone) and its prompt. `--all` adds completed and cancelled ones, and `--json` has the whole prompts. `adm loops stop NAME ID` stops one (`wakeup` is the wakeup's ID), and `adm loops stop NAME --all` stops them all. Use it after a `/clear` in a bot's Claude Code: the wakeup survives that and would still type its prompt into the new conversation. It works for bots and coding agents, and through the external MCP. A Claude Code coding agent has none of these; loops made inside Claude Code itself are not shown. The schedule is on the workspace's volume, so the workspace must be running.

A workspace has one active chat (conversation) at a time, shared by every attached terminal. In `adm attach`, `/new` starts a new chat and `/resume` lists every chat (with its first message) to switch back; the footer shows both. `adm attach NAME --new` opens straight into a new chat, so the earlier one keeps its history and stays reachable through `/resume`. Switching chats, `--new` included, is refused while the agent is working: `adm attach --new` then exits with `Wait for active workspace work to finish before changing the conversation` instead of attaching to the old chat. For two chats working at once, create another workspace.

In a terminal (stdin and stdout both terminals, no `--no-attach`), `adm create` asks for whatever its flags left out, each with its default, which Enter takes: the name (so a bare `adm create` works), the repository to check out (coding agents, from `adm repos list`, or none, or another `OWNER/REPO`; not asked with `--repo`, `--new-repo` or `--no-repositories`), the harness (the `default-harness` setting first; `none` for coding workspaces), the model (Pi and Claude, each offered its own `default-model-pi`/`default-model-claude`, which Enter keeps; not asked for `none`) and the image. The image question lists the release image, then up to 5 images that workspaces of the same role used most recently, live or deleted, newest first, each marked `in use` or `last created … ago`, then `another` to type one. Flags answer their questions, so a fully specified create asks nothing. A pipe or `--no-attach` never asks, and then the name is required.

The name is optional: `adm create` makes one up, such as `auto-happy-cookie`, and prints it before it starts. In a terminal it asks, and Enter takes the one it offers. `adm rename auto-happy-cookie my-project` (or the workspace's ID) names it later. Only the name changes: the ID, files, history, running work and an open `adm attach` stay, and the old name is free again. It works on a ready or stopped workspace, not while an operation such as a create, stop or update is unfinished, and not to a name another workspace has. A bound Herdr space keeps its old title.

When both stdin and stdout are terminals, a successful `adm create NAME` attaches once to that workspace's durable agent. Without a default model, the normal `/model` selector remains available in the terminal. Pipes and redirected output stay creation-only and print one line; use `--no-attach` to request that behavior explicitly from an interactive shell, or `--json` for the ready workspace's record. If attachment fails after creation, the error includes the immutable workspace ID and the recovery command `adm attach IMMUTABLE_ID`. Closing or detaching the terminal leaves the workspace and agent running.

If coding tools cannot use Kubernetes, verify that the selected host kubeconfig reaches the intended cluster and run `adm reconnect NAME --kubeconfig PATHS`. The command checks the namespace's immutable workspace ownership, then updates the Pod runtime's host-side tool connection while retaining the namespace, workspace ID, files, history, goals, and loops. If active work blocks the rebind, stop it deliberately with `adm abort NAME`, then retry. A workspace Pod replacement retains the registered connection. The `--kubeconfig` argument accepts the ordinary colon-separated merge list; CLI-relative entries are resolved from the current directory.

Every workspace starts with a durable agent. Without a configured default, select a model after attaching with `/model`; input remains paused until a model is selected. By default `/repos` lists every repository registered with `adm repos clone` (below) and opens each one lazily; pass `--no-repositories` for an ordinary writable directory, so normal cloning works. `--repo OWNER/REPO` performs a normal full clone of a public GitHub repository into `/repos/OWNER/REPO`; Git checks out the remote's advertised default branch. The shell and coding agent start there. The clone uses the private workspace volume and does not enable the lazy catalog. Private repository authentication is not configured by this option, and the clone does not use shallow or filtered fetches. Providing `--catalog` opts in to the lazy catalog; it cannot be combined with `--no-repositories` or the bot role. `--repo` cannot be combined with `--catalog`, `--no-repositories`, or bot workspaces.

Add `--branch BRANCH` to open the repository on that branch. An existing `origin/BRANCH` is checked out with remote tracking. Otherwise ADM creates a local branch from the remote's advertised default branch, which may have any name. `--base REF` selects a different starting commit for a new branch; use a Git ref such as `origin/release`, a tag, or a commit ID. An existing remote branch takes precedence over `--base`. New branches remain local until you push them. Both flags require `--repo`, and `--base` also requires `--branch`.

```sh
adm create feature-work --repo OWNER/REPO --branch feature/work
adm create release-fix --repo OWNER/REPO --branch fix/release --base origin/release
```

To start a brand-new app, `--new-repo OWNER/REPO` creates an empty private GitHub repository with the cluster GitHub login (one empty commit on `main`), registers it, and opens the workspace in `/repos/OWNER/REPO`, where scaffolding such as `npx create-next-app .` works. `--repo` never creates a repository; a name that does not exist is an error.

```sh
adm create my-new-app --new-repo OWNER/my-new-app
```

Branch validation and checkout happen inside the owning Pod, in staging before the repository is published at `/repos/OWNER/REPO`. A missing base fails creation without publishing a checkout. The persisted creation choices include branch and base; retries with changed choices are rejected. To retry a failed create, repeat the same command and options; the workspace ID, namespace, private volume, published files, edits and branch changes are retained. Passing the original `--operation-id` from `adm status NAME --json` (`workspace.creation_operation_id`) also replays that operation. If another create attempt is still running, the error identifies its operation instead of starting another provisioner. Deleting the workspace ends this retry path; creating the name again allocates a new identity.

`adm shell NAME` opens an interactive zsh login shell with pinned Oh My Zsh at the workspace's selected working directory (`/repos` by default, or the selected repository root). `SHELL` is `/usr/bin/zsh`, which is also the workspace user's login shell. The editable startup file is `~/.zshrc`. That path is `/workspace/.adm/zsh/.zshrc` on the private volume: the image symlinks `~/.zshrc` there, the file is seeded once, and edits survive Pod replacement. History lives in the same directory. Interactive shells include `$HOME/.local/bin` on `PATH`. A managed shell keeps its `adm` client ahead of that directory. Shell startup never downloads updates. For a catalog workspace, `pwd -P` may show its backing storage path under `/workspace/.adm`; that is the same directory through the `/repos` view. Commands supplied to `adm shell NAME -- COMMAND...` or `adm exec` run as given. They do not source `~/.zshrc`, and they do not gain the interactive `PATH`. `adm exec NAME -- CMD` runs its command in the same directory (`~` for a bot); if that directory is not available it says so and runs in the container's own.

Interactive shells outlive their connection. Each `adm shell NAME` in a terminal opens a new shell session inside the Pod (one `dtach` per session, run by `image/adm-shell-session`) and prints its name. When the connection drops (network, laptop sleep, the kubelet's idle stream timeout), `adm shell` says so on one line and reconnects to the same session by itself, retrying through an outage until the Pod answers. The shell and everything it started keep running meanwhile. Ctrl-\ detaches on purpose and leaves the session running. `adm shells NAME` lists the live sessions with when each started, whether a terminal is attached, and what it is running now. `adm shell NAME SESSION` reattaches to one; an unknown name fails and lists the live ones. Attaching from a second terminal moves the session there and the first terminal's `adm shell` exits. `exit` in the shell ends the session. A session is reported as detached about 90 s after its terminal stops sending heartbeats.

Sessions live in the container's `/tmp`, so they end with the Pod: Pod replacement, node failover and `adm update-workspace NAME` all end every session and what is running in it. A client that reconnects after that says the session ended while disconnected. A workspace on an image from before sessions fails with the `adm update-workspace NAME` command to run. `adm shell NAME -- COMMAND...`, `adm shell NAME --manage`, `adm exec`, and `adm shell` without a terminal keep the one-shot behaviour: they end with their connection. Reconnects are logged with kubectl's error to `shell-sessions.log` in the client state directory.

Use `adm shell NAME --manage` when you also need the current agent controls from inside that shell. The private `adm` client supports `adm status [--json]`, `adm history [--after N] [--limit N]`, `adm prompt MESSAGE`, `adm abort [--background]`, and `adm help`. History defaults to 200 entries; its response limit is 1 MiB, so use a smaller `--limit` if it reports an oversized response. It can address only the workspace selected on the management host; workspace IDs, host state, credentials, and the runner URL are not passed into the development container. Same-workspace processes can use the allowed actions while the managed session is open. Closing the shell closes the temporary management relay and leaves the agent running. The ordinary `adm shell NAME` path does not start a relay. Use the management host for `adm list`, creation/deletion, port forwarding, `exec`, and other workspace operations.

Coding workspaces use `adm-code`, which includes `nano`, GitHub CLI (`gh`), Chromium, build tools (`make`, `gcc`/`g++`, `python3`, `curl`, `ssh`), and passwordless `sudo`. Node comes from the image; fnm installs other versions onto the workspace volume (`fnm install 22`), and an interactive shell switches to a repository's `.node-version` or `.nvmrc` when you `cd` into it. The agent runtime always uses the image's Node. Bots use `adm-bot`, which carries the durable runtime and shell without coding tools. Custom agent images should extend `adm-code` or `adm-bot` for their selected role; see [custom coding images](custom-images.md) for adding a project's toolchains. The privileged `adm-repositories` sidecar has its own image with filesystem and Git dependencies. `adm-control` carries the lifecycle controller and provider-auth authority. Setup stores a default image for coding and bot workspaces; a custom `--image` requires an explicit `--role` and changes the agent container only. `gh` comes from GitHub's signed Debian repository and takes the current stable package when the image is built; an existing image stays at that package version until rebuilt. Git's credential helper and `gh` use the cluster's GitHub login (see GitHub login below), or a workspace's explicit `GH_TOKEN` when one is supplied. The helper applies to HTTPS remotes on `github.com`; At every Pod start, `adm-git-identity` sets the default Git author to that same GitHub account: its profile name (or login) and its `ID+login@users.noreply.github.com` address, written to `/workspace/.adm/gitconfig`, which `/etc/gitconfig` includes at system scope. `git config --global` or a repository's own `user.name`/`user.email` still wins. Without a GitHub login the file is left as it was and the container log says why. The helper does not save credentials in Git or `gh` config, and it does not send the token to other hosts.

Provision a fine-grained token through the selected secret manager, limited to the repository or repositories the workspace needs and with repository `Contents: read and write` permission for pushes. Have the cluster's secret controller create a key such as `token` in the workspace's own namespace, then select that key when creating the workspace:

```sh
adm create package-workspace \
  --credential-env GH_TOKEN=github-auth:token \
  --repo OWNER/REPO
```

Most workspaces need none of this: `adm repos login github` (below) connects every coding workspace at once. `--credential-env GH_TOKEN=…` remains as an override for one workspace that needs a narrower token; the Secret wins over the cluster login. The namespace Secret must exist before the Pod starts. ADM stores only its name and key reference; the Kubernetes Pod receives the value as `GH_TOKEN`. Never place the token in a remote URL, shell command, workspace file, ADM configuration, or image. The image fails Git authentication with actionable guidance when `GH_TOKEN` is missing, and reports when GitHub rejects the workspace token. After updating the Secret, replace the Pod so the process receives the new environment value; for example, get the namespace from `adm status NAME --json` and run `kubectl -n WORKSPACE_NAMESPACE rollout restart deployment/workspace`. Updating a Secret alone does not change an existing process. Limit each token to the repositories that workspace is allowed to write. GitHub documents [`GH_TOKEN`](https://cli.github.com/manual/gh_help_environment) for headless CLI authentication and [`gh auth setup-git`](https://cli.github.com/manual/gh_auth_setup-git) for configuring Git's credential helper.

New coding workspaces permit unattended administration inside their own container by default:

```sh
adm create package-workspace
adm shell package-workspace
# Inside the workspace shell:
sudo apt-get update
sudo apt-get install -y ripgrep
```

The workspace and ordinary commands still run as UID 1000. The container gets the capabilities needed for sudo and apt; it does not grant host access. Each Pod receives only its own projected lifecycle identity. Installed packages and other operating-system changes live in the replaceable container and disappear when Kubernetes replaces its Pod. Repository files, Git state, and agent history follow their separate persistence rules.

Register repositories once for the whole installation; every coding workspace then shows them in `/repos`, with no per-workspace catalog file:

```sh
adm repos clone OWNER/REPO [--ref BRANCH]   # register; checks the cluster GitHub login can reach it
adm repos list                              # registered repos, each base's size, the workspaces using each, GitHub login status
adm repos dev-image OWNER/REPO IMAGE        # let its .dev-image pick the build of IMAGE its agents start from (docs/custom-images.md)
adm repos remove OWNER/REPO                 # unregister
```

`adm repos clone` asks the lifecycle controller to check that GitHub answers for the repository (and the branch, when `--ref` is given) with the cluster login, then stores it in the lifecycle service's registry. Without `--ref` the repository's default branch is registered. A repository the login cannot reach is refused and nothing is registered; a private repository needs `adm repos login github` first. Registering a repository again is a no-op; to change its branch, remove and clone it again. `adm create --repo OWNER/REPO` registers the repository too if it is not registered yet.

A repository is "used" by a workspace created with `--repo OWNER/REPO`. `adm repos remove` refuses while one exists, naming each, for example `OWNER/REPO is used by workspaces api-fix (ID) and docs (ID); destroy them or remove the repo from them first`, and removes nothing. Workspaces that only browse `/repos` do not block removal; the repository just disappears from their listing.

The repositories sidecar reads the registry from the lifecycle controller (with the Pod identity) each time `/repos` or an owner directory is listed, so repositories registered or removed later show up in existing workspaces without a restart. If the controller cannot be reached the listing fails with an error in the sidecar log instead of showing a stale list. Bots get no catalog, and `--no-repositories` gives a plain `/repos`. The old `--catalog FILE` and `adm-repositories discover` are gone; when the lifecycle service first starts with the registry it registers the GitHub repositories from workspaces created with `--catalog`. Existing coding workspaces created without a catalog keep a plain `/repos` until they are recreated.

The lazy sidecar opens private repositories with the cluster's GitHub login (`adm repos login github`); without it a private repository fails to open with a `run adm repos login github` error in the sidecar log. The token reaches Git only through a credential helper, never in remote URLs, Git config, or files on the workspace volume. No `GH_TOKEN` Secret is involved.

The repository service requires FUSE, mount propagation, and a Linux kernel supporting unique mount identities (`STATX_MNT_ID_UNIQUE`, available since Linux 6.8 according to [statx(2)](https://man7.org/linux/man-pages/man2/statx.2.html)). It fails clearly when that support is unavailable. The repository sidecar currently has elevated mount authority; the `dev` container has the standard own-container administration profile while retaining UID 1000 for ordinary work. It receives neither a service-account token nor management-host credentials. Treat the sidecar as a separate trusted component. The immutable-upstream cache is optional and must be mounted read-only; each workspace's Git state and writable files remain private.

## Find your repositories

Use `/repos` for your work. Its contents depend on how the workspace was created:

| Creation choice     | What you find                                   | Next action                                               |
| ------------------- | ----------------------------------------------- | --------------------------------------------------------- |
| `--no-repositories` | Empty, writable directory                       | Clone a repository into `/repos`                          |
| `--repo OWNER/REPO` | A private Git checkout at `/repos/OWNER/REPO`   | The default shell and coding agent start in that checkout |
| Default (or no flag) | Owner and repository listings of the registry  | Enter a listed repository to acquire its files            |

For a plain workspace, run these inside `adm shell NAME`:

```sh
cd /repos
git clone https://github.com/NWylynko/agentic-dev-machines.git
cd agentic-dev-machines
git status
```

To prepare that checkout during creation instead, run `adm create NAME --repo NWylynko/agentic-dev-machines` on the management host. This uses an ordinary private clone and does not enable the lazy listing.

With `NWylynko/agentic-dev-machines` registered (`adm repos clone NWylynko/agentic-dev-machines`), run these inside any coding workspace's shell:

```sh
cd /repos
ls
ls /repos/NWylynko
cd /repos/NWylynko/agentic-dev-machines
git status
```

Use names shown by `adm repos list`. The root and owner listings are read-only; files and Git state inside acquired repositories are private and writable. Listing or reading within a repository triggers acquisition, which can take time or report an upstream/authentication error.

Files git ignores inside a `/repos` checkout (`node_modules`, build output, `.env`, local databases) are kept on the node's local disk instead of the workspace volume, so installs and builds run at close to local-disk speed: a 17,000-file `npm ci` took 9.7 s in `/repos` (5.7 s on plain disk, 314 s before). They are deleted whenever the workspace's Pod is replaced (`adm update-workspace`, a move to another node, eviction), and a workspace may hold 8 GiB of them; going over that evicts the Pod, which deletes them. Coding agents and Claude Code are told, so they reinstall dependencies and recreate `.env` when it's missing. Put anything that must survive in a file git doesn't ignore. Whether a path is ignored is decided when it is created, from `.gitignore` files and `.git/info/exclude` (not your global excludes file); tracked files never move. A `node_modules` written before this existed stays on the volume until you delete it.

`/workspace/.adm/catalog`, `.adm/git`, `.adm/repositories`, and `.adm/views` hold backing state. Normal work belongs under `/repos`. If you ran `ls .*` in `/workspace`, the shell expanded `.*` to the hidden `.adm` directory and `ls` showed its contents. Those names are children of `.adm`, so `cd repositories` from `/workspace` fails. Use `ls -la /workspace` to see the directory itself, then return to `/repos`.

## Bot workspaces

```sh
adm create supervisor --role bot --model PROVIDER/MODEL_ID
adm attach supervisor
```

Bots execute their model and tools in their own workspace Pod. They can discover and control all live coding-agent workspaces through the authenticated lifecycle and runtime APIs, without repository, shell, or general cross-workspace access. `adm status supervisor` reports runtime readiness; `adm inspect supervisor` provides detailed diagnostics.

New bot conversations start one durable setup turn. The bot asks for an identity and purpose and publishes the setup question through `sendMessage`; its saved profile appears in future model instructions and survives Pod replacement. Ordinary model output remains private in diagnostics.

A bot can message another bot, for example to ask the bot that runs deploys to ship a merged pull request: `listBots` shows the others (name, ID, harness and status, nothing else) and `messageBot` sends one a message by name or ID. The receiver reads it as its next turn, marked `[bot NAME ID] From another bot, not from the user:` with every line quoted, and is told to weigh it as a request, not to take it as your order. Coding agents can't use either tool. A stopped bot is started by the message; one that is waiting on its own question refuses it, and the sender is told. Two bots can send each other 20 messages in 24 hours, both ways together, so that they can't keep each other awake; the sender of the next one is told that it was not delivered (also in `adm system-log`). A bot has the tools once it runs this release: `adm update`, then `adm update-workspace BOT`.

**A bot that reads what strangers write** (web pages, mail, issues) can be misled by it. Create such a bot without control over your agents and other bots:

```sh
adm create reader --role bot --no-control --mcp CONNECTOR
```

- ADM refuses it everything about coding agents (list, read, prompt, create, adopt, stop, start, destroy) and about other bots (list, message), whatever it runs in its shell. The lifecycle decides that by its own record of the bot, not by anything in the bot's Pod. It can't connect to the agents' Pods either.
- It keeps its shell, files, schedule, loops, wakeup, chat clearing, model login and connectors. Like every bot, it gets no GitHub login of the cluster and no repositories.
- Another bot can still message it, and is told that it can't answer. It can't be an agent's `--manager`.
- **Name its connectors.** Without `--mcp` it gets the installation's default ones, and what a connector may do, a misled bot may do: with one for GitHub it could merge. `adm create` can't give a workspace no connectors at all while there are default ones, so name one that can do no harm.
- **It still has the internet and its harness's login.** A misled bot can use that login, and send out whatever it can read. For a Claude bot that is the access token of the shared Claude account.
- It is set at create and never changes. `adm inspect NAME` shows it as `Control`. For a bot with control, create another one.

**Your own website can talk to one bot.** A key lets one service pass your messages to one bot, read its answers, and see and change when its scheduled tasks run, and nothing else in ADM:

```sh
adm bot-key create BOT    # prints the key, once
adm bot-key revoke BOT    # the key stops working at once
```

- `create` prints only the key and a line end on stdout (`admbot_` and 64 hex characters), and one line of explanation on stderr. ADM keeps only a hash, so it can't show the key again: revoke it and make another. A bot has one key at a time.
- Keep the key on the service's server, never in a page: whoever has it speaks to the bot as you. The bot is told that these messages are yours, and only the lifecycle can mark a message so.
- The key belongs to the bot, not to its name: a new bot with the same name needs a new one. It works for a bot without control too, and gives the bot nothing.
- The service must run in the cluster and reach `http://adm-lifecycle.adm-system.svc.cluster.local:7433`. The calls are in [the lifecycle API](lifecycle-api.md#a-bots-key).
- The bot needs this release: `adm update`, then `adm update-workspace BOT`, then make the key.
- **Its schedule:** the service can list the bot's loops and pending wakeup with their prompts, pause, resume, run or retime a loop, and delete either. It can't make a loop or change a prompt: that stays between you and the bot. It works while the bot works, but not while it is stopped, and looking never starts a bot.
- The service sees the last text of a Claude bot's turn, and what a Pi bot sent with `sendMessage`. A Claude bot that asks with its question screen waits for you at its terminal.

**Your own website can make bots.** A bot maker's key lets one service make bots, list them and delete them, and nothing else in ADM:

```sh
adm bot-maker-key create NAME --connector-url https://bots.example.com/mcp/ [--max-bots 10]    # prints the key, once
adm bot-maker-key list
adm bot-maker-key revoke NAME    # the key stops working at once
```

- Every bot it makes is one without control, with a browser of its own, the release's image, the normal size and one MCP connector: at the address you give and one part more, with a token that the service made for that bot. It gets none of the installation's connectors, and `NAME` is the connector's name in the bot. Bots made before this release keep what they have until updated with `adm update-workspace NAME --browser`.
- The service chooses the bot's name, harness, model, timezone and first message. It sees and deletes only bots that it made, and can't have more than `--max-bots` at once.
- `create` prints only the key on stdout; ADM keeps a hash. Keep it on the service's server, never in a page.
- After `revoke` its bots, their connectors and the bots' own keys keep working. It prints the `adm bot-key revoke BOT` for each bot, for when the service was broken into. A new key with the same name is for the same bots, and needs the same address.
- Whoever deletes such a bot, also with `adm destroy`, erases its connector's token and its own key.
- The service must run in the cluster. The calls are in [the lifecycle API](lifecycle-api.md#a-bot-makers-key).

A message, an agent's report or a wakeup that finds a bot's prompt cache expired starts a new conversation with it, for Claude bots too. If a wakeup is still pending then, the first prompt also shows its time and prompt, because the bot's next `scheduleWakeup` replaces it. `adm prompt BOT TEXT --clear` does the same.

A Pi bot that wakes after its provider's prompt cache has expired (anthropic and openai 5 min, xai 20 min since its last model call) starts that turn in a new conversation instead of resending its whole history uncached. Its active goals, loops and pending wakeup move with it, its profile and the files in `~` carry over, and its first message starts with `New conversation: the previous one went idle past its prompt cache.` The old conversation stays in `/resume`. Other providers keep the conversation. The runner logs each switch (`adm runner: bot NAME started a new conversation after N min idle …`).

Bots and coding agents get external tools from the installation's MCP connectors (see [MCP connectors](#mcp-connectors)).

**Agents own the work, bots guide.** An agent with a manager bot is told so in its system prompt, Pi and Claude Code alike:

- It sees its own pull request through: after each push it waits for the checks, fixes what fails, and reports the pull request ready only once they have passed, or says what blocks it.
- The ticket is its source of truth. It reads the ticket first, records progress there, and before it reports done it adds a "How I got here" comment: what it tried, ruled out, guessed or is unsure of, and which tests it added, changed, skipped or removed. The pull request gets a short version. That comment is what is left once the workspace is deleted.

The bot is told not to poll the agent's CI or relay logs, to keep a wakeup only as the fallback for a report that never comes, and to read that comment before it merges. These are instructions to the model: nothing in ADM checks that the comment was written or scans it for secrets, though the agent is told to leave them out.

Bots discover all live coding agents with `listAgents` (which names each agent's manager bot) and address them by immutable workspace ID. A Claude Code agent that stops on its own `AskUserQuestion` is `waiting`: `monitorAgent`, `listAgents` and `adm status NAME` show the question and its options (`Waiting on its own question (answer it with adm NAME):`), and a prompt is refused until someone answers it in `adm NAME` or the bot aborts it. When an agent's manager bot was deleted, another bot takes it over with `adoptAgent`, and the agent's `messageManager` reports reach that bot from then on; an agent whose manager bot still exists cannot be adopted. They can inspect status and paginated history (including tool events), prompt, steer or follow up, resume or abort foreground/background work, manage goals and loops, change models, and admit create/delete operations. Operation IDs provide durable receipts; `monitorAgentOperation` reads completion and failure after admission. Every target call is authorized against the caller's current Pod identity and lease. A deleted target's receipt remains tied to its immutable ID if a name is reused. Bots have no coding filesystem, shell, or development browser, including through Code Mode. `adm attach supervisor --diagnostics` explicitly opts in to seeing diagnostics.

`adm list` prints a table each for coding agents, bots and workspaces with no agent. Queued agents stand below the ones at work, in the order they are expected to start, and stopped ones last.

| Column | What it shows |
| --- | --- |
| `TICKET` | The agent's ticket. In a terminal that supports links, a click opens it, if the agent went through the [agent queue](#agent-queue-kueue), where ADM learns the address. |
| `ACTIVITY` | What the agent is doing, for how long it has been idle, its place in the queue, or the phase of a workspace that isn't ready. `running` means a turn is going. A Claude Code agent whose turn is over shows `waiting 34m (command)` while a command it left in the background runs, and `waiting 5m (answer)` while it asks a question. An agent on an older release shows `running` and `waiting` there until `adm update-workspace NAME`. |
| `AGE` | Since when the agent exists. |
| `CPU`, `RAM` | Cores and memory in use now, with the workspace's Docker containers and its `/repos` service. Needs metrics-server; `—` without it, or for a Pod that has only just started. |
| `DISK` | Space used on the Longhorn volumes. |
| `VERSION` | `latest`, `3 behind` (ADM releases published since the workspace's), or `beta` for a build that isn't a published release. `adm update-workspace NAME` brings it to the installed release. If GitHub can't be asked, the release itself or `installed`, with the reason under the tables. |
| `NODE` | The node it runs on. |
| `MANAGER` | The bot that manages the agent. |

The harness, phase, runtime, exact release and ID are in `adm status NAME` and `adm list --json`, whose `runtime_status` also has `cpuCores`, `memoryBytes`, `version`, `idleSeconds` and, for a waiting agent, `waitsFor` (`kind` `command` or `answer`, `seconds`, and the `commands` ADM could name). `activity.status` stays `running` while only a background command is left. `adm status NAME` lists those commands (`Waits for: …`).

`adm list` combines the stored workspace phase with live Pod readiness and agent activity. The lifecycle service lists the Pods once, for at most 5 seconds, and then reads every Pod's runtime status at once under a 3-second bound of its own, so one hung runtime delays a list by at most about 3 seconds. The list is done as soon as every runtime has answered. When Kubernetes doesn't list the Pods, the lines under the tables say `State unknown for NAME` with the reason: no agent was asked, and the agents may be working. A list takes about 8 seconds at most, or 13 while an agent is queued. One that takes over a second leaves a line in `adm system-log --service lifecycle`, `slow list`, that says how long each part took and which runtimes gave no answer. Runtime status (activity and selected model only) needs no token: the workspace NetworkPolicy admits port 7432 only from the lifecycle Pod and, for coding workspaces, bot Pods. A failed status read stays `unavailable` with its cause. `adm list --json` includes an `activity` object and `release` (the tag of the workspace's ADM image); add `--all` to include deleted workspaces. `adm status NAME` reports namespace, requested and selected model, resources, Pod readiness/node, activity, and available failure causes. `adm inspect NAME` provides the same labeled diagnostics, and JSON modes preserve the full payload. Deleted state takes precedence over any stale Pod/runtime report.

## Claude Code

```sh
adm create my-project --repo OWNER/REPO --harness claude   # a Claude Code agent; attaches to it
adm create fixer --repo OWNER/REPO --harness claude --prompt "Fix issue #12" --no-attach
adm my-project                                             # open it again later (adm attach my-project too)
```

`adm create` makes agents and `adm NAME` opens one, in its own harness: the Pi terminal for a Pi agent, Claude's tmux session for a Claude Code agent. `adm attach NAME` does the same (its `--new` and `--diagnostics` are Pi-only and refused for Claude). `adm NAME` never creates: an unknown name fails with `no agent NAME; create it with adm create NAME`, and it takes no options. Built-in commands win over names, so a workspace can't be named after an `adm` command (`adm create list` is refused). A Claude agent opens only in a terminal; without one use `adm status`, `adm prompt` or `adm history`.

`--harness claude` makes the same Claude Code agent a bot's `createAgent` with `harness: "claude"` does: refused without `adm login claude`, then Claude starts (on the task, with `--prompt`) and `adm prompt`, `adm abort`, `adm history` and `adm status` drive Claude, not Pi (Pi takes no turns there). With a terminal and without `--no-attach` it attaches to Claude afterwards.

`adm claude` and `adm create --claude`, which ran Claude Code next to Pi in one workspace, were removed (TASK-255); both now only print the replacement and fail. Old workspaces made that way show HARNESS `claude+pi` in `adm status`, and `adm update` refuses to run while any exists, or while a workspace's runtime can't be checked (not ready, or its runner not answering: listed as `unknown`, since it could be one). It names each by name and ID and changes nothing, neither the client nor the cluster. Copy what you need from such a workspace (`~` files such as `LOOP.md`, `STATE.md`, memory), `adm destroy` it, recreate it with `--harness claude` or `pi`, then run `adm update` again. If an older client's `adm update` already installed the new client before refusing, the message gives the `install.sh --version` command that puts back the client matching the cluster, so `adm destroy` works again.

A create without `--harness` uses the installation's `default-harness` setting (see [Settings](#settings)), so after `adm settings set default-harness claude` a plain `adm create NAME --prompt TASK` makes a Claude Code agent, and `--harness pi` makes a Pi one. A Claude create needs `--prompt` unless you attach to it: without a terminal, or with `--no-attach`, nobody would type to Claude, so it fails with `needs its task as prompt` and creates nothing (this covers the external MCP, whose `adm` has no terminal). In a terminal a Claude create without `--prompt` starts Claude with no task and attaches you to it.

One workspace runs one harness. `adm create NAME --role bot --harness claude [--prompt TASK]` makes a Claude bot: its Claude Code runs in the bot container in `~`, there is no Pi agent, and every coding agent it manages (created by it, adopted, or made with `adm create --manager BOT`) reports back to its Claude, typed into the session as `[agent NAME ID] text`. If Claude isn't running the report fails back to the agent (409). Its control tools are the `mcp__bot__*` tools (no `sendMessage` or `saveProfile`: it talks to you in its own session and its purpose comes from its prompt and files). Goals, loops, model change and resume answer 409 `CLAUDE_CODE_AGENT`; it paces itself with `scheduleWakeup`.

Every coding image (`adm-code`) ships Claude Code (pinned, auto-update off) and tmux. `adm NAME` on a Claude agent runs `adm-claude attach` in the workspace container: it starts one `claude --remote-control NAME` in the tmux session `claude`, in the workspace's working directory, if none is running, then attaches your terminal. Leave with `Ctrl-b d`, which Claude's status line at the bottom of the screen also says. Don't use `Ctrl-C`: it goes to Claude Code, and pressed twice it quits it (`adm NAME` starts it again). After detaching, Claude keeps running with no terminal attached, so the Claude desktop/mobile apps and claude.ai/code can keep using it through Remote Control.

`adm NAME` on an agy agent opens agy's own screen on the agent's conversation. Leave with `Ctrl-b d`: agy finishes the turn it is on, and then ADM takes the conversation back, with everything said there in `adm history`. `Ctrl-C` goes to agy. While the screen is in use, `adm prompt` says so and sends nothing; `adm abort NAME` closes the screen, whoever has it open. It can't open while agy works on a turn. A workspace from before this needs `adm update-workspace NAME` first.

Claude's config dir is `/workspace/.adm/claude/config` (`CLAUDE_CONFIG_DIR`) on the private volume, so its login, folder-trust answer, settings and conversations survive Pod restarts and moves. `/workspace/.adm/claude/enabled` marks that the workspace runs Claude; the container entrypoint then starts the session again on every Pod start (`adm-claude boot`, failures go to the container log and the next `adm NAME` shows them). After a restart a Claude agent continues its conversation (`--continue`). If you exit Claude, the session ends and the next `adm NAME` starts it again.

Claude is not fenced by the runtime lease.

Log Claude in once per installation with `adm login claude`: open the printed claude.ai URL, sign in, and paste the code it shows. This is Claude Code's own login, separate from Pi's `adm login anthropic`; logging in or out of one never touches the other. Remote Control needs this full claude.ai login, because `claude setup-token` / `CLAUDE_CODE_OAUTH_TOKEN` tokens are refused ([research/claude-code](../research/claude-code/README.md)). The provider-auth authority keeps the refresh token and refreshes it (10 min before expiry, logged as `refresh_*` with `provider: "claude"` in `adm system-log --service provider-auth`). Before Claude starts, `adm-claude` writes `config/.credentials.json` with only a current access token and the account in `config/.claude.json` (`adm-claude-credentials write`, through `POST /v1/runtime/claude/credentials`, coding Pods only). The tmux session `claude-credentials` then rewrites the file 10 min before each expiry, and Claude re-reads it. A refresh revokes the old token at once, so every refresh and login is also pushed to all Claude workspaces (`claude_login_pushed` in the provider-auth log names those that got it and those that failed). A turn that still stops with "Please run /login" shows as `Agent error for NAME …: last turn failed on the Claude login` in `adm status` and `adm list`, and resumes by itself, once, when a newer login arrives; aborting or prompting the agent first cancels that. If the message says to log in again, run `adm login claude`. Each write or failure is a JSON line in `/workspace/.adm/claude/credentials.log`. Without `adm login claude`, a Claude create fails with `run adm login claude`. After `adm logout claude`, a running Claude keeps its current token until it expires, then shows the login as expired. On first attach Claude still asks once whether to trust the folder.

Claude gets the installation MCP connectors (`adm mcp`). Each start of Claude writes `/workspace/.adm/claude/mcp.json` from the token-free catalog (`adm-claude-mcp config`) and Claude runs with `--mcp-config` on it. Each connector's `headersHelper` is `adm-claude-mcp headers`, which asks the lifecycle (`/v1/runtime/connectors/token`, Pod identity) for a current access token; Claude runs it on every connection and again after a 401/403, so no connector grant is ever written in the Pod. A connector that is signed out or removed fails on Claude's next connection to it, and one signed in later works once Claude reconnects it (`/mcp reconnect NAME`). Claude reads the config only when it starts: a connector **added** while Claude is running appears after Claude restarts (exit Claude, then `adm NAME`).

## Workspaces with no agent

```sh
adm create scratch --harness none          # a coding workspace with no agent; in a terminal opens its shell
adm create scratch --repo OWNER/REPO --harness none --no-attach
adm scratch                                # a new shell session in it (adm attach scratch and adm shell scratch too)
```

`--harness none` (TASK-268) makes a coding workspace that is just a shell: the same Pod as any coding workspace (`/repos`, its own Docker, caches, `~` on the volume, git and gh signed in as the cluster's GitHub account), with no Pi and no Claude Code. Its runner only holds the workspace's lease, which the Pod's git, gh and Infisical credentials need, and answers status: it never opens Pi, so there is no conversation, connector catalog, browser or wakeup, and every agent route answers 409 `NO_AGENT`. The harness is fixed at create: to get an agent, create another workspace.

`adm NAME`, `adm attach NAME` and `adm create` (in a terminal, without `--no-attach`) open a new shell session in it, as `adm shell NAME` does; without a terminal they point at `adm exec NAME -- CMD`. `adm list` shows it in the WORKSPACES table with ACTIVITY `ready`, `adm status` says `Harness: none`, and `adm prompt`, `adm abort` and `adm history` say it has no agent. `--prompt`, `--model`, `--mcp`, `--manager` and `--role bot` are refused with it, and no default model is applied. `adm settings set default-harness none` makes every create that names no harness a workspace with no agent; a bot is an agent, so `adm create --role bot` then needs `--harness pi` or `claude`, and a bot's `createAgent` is refused (with harness `none`, or with none named while the default is `none`). `adm update` doesn't wait on these workspaces, and `adm update-workspace` keeps them without an agent.

## Settings

Installation settings live on the lifecycle, so every client, the external MCP and bots see the same values, and a change applies to the next create at once (no `adm update`). The two network settings also change the workspaces that already run.

```sh
adm settings                                   # list them; in a terminal, pick one and a new value
adm settings get default-harness               # pi
adm settings set default-harness claude        # every create that names no --harness is now Claude Code
adm settings set default-model-claude sonnet   # Claude agents created without --model run sonnet
adm settings unset default-model-claude        # back to no model: Claude picks its own
adm settings set default-claude-effort high    # Claude agents created without --effort run at high effort
adm settings set default-timezone America/Toronto   # clocks of workspaces created from now on
```

| Setting | Values | Default | Meaning |
| --- | --- | --- | --- |
| `default-harness` | `pi`, `claude`, `none` | `pi` | The agent of every `adm create`, external MCP create and bot `createAgent` that names no harness. `none` makes workspaces with no agent; bots' `createAgent` is then refused unless it names `pi` or `claude`. |
| `default-model-pi` | `PROVIDER/MODEL_ID` from a logged-in provider | not set | The model of every Pi agent created without `--model`. Setting it checks the provider's login. |
| `default-model-claude` | `opus`, `sonnet`, `haiku` or a `claude-*` id (`claude/ID` and `anthropic/claude-*` are accepted and stored as the id) | not set | The model of every Claude Code agent created without `--model`. |
| `default-claude-effort` | `low`, `medium`, `high`, `xhigh`, `max` (the pinned Claude Code's levels) | `medium` | Claude Code's effort level for every Claude agent created without `--effort`. |
| `default-timezone` | an IANA zone name that exists | not set (UTC) | The clock of every workspace created without `--timezone`. Existing workspaces keep theirs across `adm update-workspace`; only a workspace with no zone at all gets it at its next update. If an older ADM stored a zone that doesn't exist, creates without `--timezone` and updates of workspaces with no zone fail and say so, until you set a real one or unset it. |
| `coding-agent-idle-stop` | a whole number with `s`, `m`, `h` or `d`; `off` or `0` | `2h` | How long a coding agent may be idle before it is stopped (see [Idle agents stop by themselves](#idle-agents-stop-by-themselves)). |
| `bot-idle-clear` | a whole number with `s`, `m`, `h` or `d`; `off` or `0` | `1h` | How long a bot may be idle before ADM empties its chat. |
| `egress-allowed-cidrs` | IPv4 ranges, separated by commas | not set | Private addresses every workspace may reach (see [What a workspace can reach](#what-a-workspace-can-reach)). |
| `kubernetes-api-workspaces` | workspace names or IDs, separated by commas | not set | The workspaces that may reach the cluster's Kubernetes API (see the same section). |
| `queue-cluster-queue` | a Kueue ClusterQueue name | `coding-agents` | The ClusterQueue coding agents wait in for a slot (see Agent queue). No such ClusterQueue, or no Kueue: agents start straight away. |
| `queue-slot-resource` | a Kubernetes resource name | `claude-slots` | The Kueue resource each queued agent takes one of, beside its CPU and memory. |
| `queue-slots-per-node` | a whole number from 1 to 100 | `3` | How many slots each live node has, when the ClusterQueue takes them from ADM's Cohort (see [Slots per live node](#slots-per-live-node)). It changes only the slots: the ClusterQueue's CPU and memory quota must have room for that many agents, and whoever owns the cluster's queue raises it, also when a node is added. |
| `queue-tracker-connector` | an MCP connector name | `tracker` | The connector a queued agent's `--ticket` priority is read from. `adm settings unset` puts a `queue-*` name back to its default. |

An unknown setting or value fails and changes nothing. The settings are one revisioned document (`GET /v1/settings`, `PUT /v1/settings/KEY` with `baseRevision`): a change made from an older revision than the current one gets 409 `SETTINGS_CONFLICT`; run the command again. `adm settings unset KEY` clears a default model, the timezone or a network setting. An installation whose lifecycle still has the `ADM_DEFAULT_MODEL` or `ADM_DEFAULT_TIMEZONE` of an older ADM gets them moved into `default-model-pi` and `default-timezone` by the next `adm update` (or `adm setup`), once, unless the setting is already set; the env vars are gone after that. `adm setup` no longer asks for either, and a timezone saved in an older client config is ignored.

`adm status NAME` and `adm doctor` (section Models) warn about a Claude Code agent created before models were checked that carries a model Claude can't run (a Pi model such as `xai/grok-4.7`, which Claude gets as `--model` and warns about), with the fix: destroy it and recreate it with a Claude model or none.

## Templates

A template is a named set of `adm create` options, kept by the installation beside the settings, so every client, the external MCP and bots use the same ones:

```sh
adm template set coding --harness claude --model opus --effort high --cpu 4 --memory 8Gi --mcp github,tracker --hide-tool tracker:ask_questions
adm create fixer --repo OWNER/REPO --template coding --prompt "Fix issue #12"
adm create fixer-2 --template coding --memory 16Gi --prompt "Fix issue #13"   # the template, with one option changed
adm template list                          # or show NAME; both take --json
adm template set coding --effort xhigh     # changes one option and keeps the others
adm template set coding --unset effort     # leaves it out again
adm template rm coding
```

It can set `--role`, `--harness`, `--image`, `--cpu`, `--memory`, `--model`, `--effort`, `--mcp` or `--with-mcp`, and `--hide-tool`. An option given to `adm create` wins over the template, and what neither names gets the installation's defaults. `--mcp` and `--with-mcp` are one choice: naming either on the create replaces the template's. A template's image is for its role, so a create that changes the role must name an image too.

`adm template set` checks a template as a create would be: a model or effort its harness can't run, a size no node can hold, a provider that isn't logged in or an unknown connector is refused, and nothing is saved. A create with an unknown template fails with the names there are and creates nothing. If two people change templates at once, the second gets 409 `TEMPLATES_CONFLICT`: run the command again.

A changed or removed template affects only later creates. A workspace keeps what it was created with, also through `adm update-workspace`; `adm status NAME` shows the template's name and `adm inspect NAME` its hidden tools. A bot's `createAgent` takes `template`, with the same rules.

**Hidden MCP tools.** `--hide-tool CONNECTOR:TOOL` (the tool's name on the MCP server) keeps a tool from the workspace's agent, Pi and Claude Code alike: the model is not offered it, and a call to it anyway is refused. The connector's other tools stay. Only a template can hide tools; `adm create` has no option for it. It shapes what the agent does and is not a security boundary: an agent with a shell can still get the connector's access token and call the server itself. To keep an agent away from a server altogether, leave the connector out with `--mcp`. An image built on an ADM release from before templates ignores the list.

## What a workspace can reach

A workspace, its Docker containers included, reaches the public internet over IPv4, cluster DNS, and the ADM services it needs. It does not reach private ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`), or any address of a node, Pod or Service of its cluster.

The owner opens more with two settings. Both change the workspaces that already run, within seconds and without a restart, and only the owner can set them: an agent or bot has no way to.

```sh
# A server on your own network, for every workspace:
adm settings set egress-allowed-cidrs 192.168.1.20/32
# The cluster's Kubernetes API (kubectl), for the named workspaces only:
adm settings set kubernetes-api-workspaces lab,homelab
```

- Each sets the whole list; `adm settings unset KEY` empties it.
- The cluster's own addresses stay closed inside an allowed range. So allowing `192.168.1.0/24` doesn't open the nodes in it, and allowing only a node's address is refused.
- `kubernetes-api-workspaces` opens the API's address and port, nothing else. What the workspace may do there is up to its kubeconfig. The access belongs to the workspace and not to its name: destroy it and create it again, and it has to be set again.
- A service on your network that agents use by a private address (an MCP connector, a Git server, a registry) needs `egress-allowed-cidrs` too.

**Where ADM reads the cluster's addresses.** `adm setup` and `adm update` check these before they change anything, and stop when one is missing; nothing is guessed.

| Addresses | Read from |
| --- | --- |
| Services | the cluster's `ServiceCIDR` objects, which need Kubernetes 1.33 or newer |
| Pods | `spec.podCIDRs` of every node. Kubernetes has no one place for the whole range |
| Nodes | `InternalIP` and `ExternalIP` in every node's status |
| Kubernetes API | the Service and EndpointSlice `default/kubernetes` |

A network plugin can hand out Pod addresses without `spec.podCIDRs`, so the check also compares the address of every running Pod with what is closed. Such a cluster is refused, unless its Pods are in a private range, which is closed anyway. The network plugin must also enforce NetworkPolicy, for node addresses too: k3s's does (the cluster tests check it), others are not tested.

**A new node** needs nothing. The lifecycle follows the cluster's nodes and gives every workspace the new policy when one joins. A node with a private address changes nothing, because that range is closed already. One with a public address is reachable for the moment between joining and that change. ADM only knows the addresses in the node's status, so a public address that a router or cloud provider maps to a node is not on the list.

## Agent queue (Kueue)

When the cluster runs [Kueue](https://kueue.sigs.k8s.io/) with the ClusterQueue named by `queue-cluster-queue` (default `coding-agents`), coding agents wait in line for a slot instead of all starting at once (ADM-184). ADM never refuses: it asks Kueue and starts the agent when Kueue admits it. Bots and workspaces with no agent never wait. Without Kueue, or without that ClusterQueue, agents start straight away.

```sh
adm create fix-login --repo OWNER/REPO --ticket ADM-184   # may come back "queued"
adm list                                                  # ACTIVITY: queued ~2 of 5
adm status fix-login                                      # Queued: … (estimated place 2 of 5 waiting); Queue: ticket, priority and why
```

Who waits (ADM-197): a coding agent that a bot created, or that has a `--ticket`. Every other `adm create`, and every bot and harness `none` workspace, starts straight away however full the queue is and holds no slot; `adm status` then says `Agent queue: outside it`. `adm create --ticket KEY --skip-queue` starts an agent with a ticket at once too. Bots have no such option, and the lifecycle refuses it from them: it knows a bot by its Pod's identity, not by what the request says. The choice is kept for later starts.

Each queued agent gets, in its own namespace, a LocalQueue named after its ticket's project (`agents` without a ticket) pointing at the ClusterQueue, and a Kueue Workload `agent` asking for one `claude-slots` (`queue-slot-resource`) plus its `--cpu` and `--memory`. Its Deployments stay at 0 replicas until Kueue admits the Workload, then it starts as usual. The slot is held until the agent is stopped or destroyed; a Pod restart never puts a running agent back in line, and the death of its node puts it at the front. Destroying a queued agent just removes it from the line.

The place in line is an estimate: ADM orders the ClusterQueue's waiting Workloads by priority, then age, as Kueue does, but Kueue's default `BestEffortFIFO` lets a smaller agent start ahead of one that doesn't fit yet. It doesn't use Kueue's visibility API, so a cluster can leave that out.

Priority is decided once, at create: an urgent ticket beats everything; otherwise the project's weight times the ticket's priority (none 1, low 2, medium 3, high 4). The weight is the value of the WorkloadPriorityClass `project-<key>` (for `ADM-184`, `project-adm`), 1 when there is none. The ticket's priority is read from Tracker's `get_item` through the MCP connector named by `queue-tracker-connector` (default `tracker`, see `adm mcp`); if Tracker can't be read, or there is no `--ticket`, the agent queues on the plain weight. ADM only reads Tracker.

### Slots per live node

A ClusterQueue can have a fixed number of `claude-slots`, or take them from ADM's Kueue Cohort `adm-coding-agents`, which always has `queue-slots-per-node` (default 3) for each node that is Ready and not cordoned (ADM-250):

```yaml
spec:
  cohortName: adm-coding-agents
  resourceGroups:
  - coveredResources: [cpu, memory, claude-slots]
    flavors:
    - name: default-flavor          # must be this flavor: the Cohort's slots are in it
      resources:
      - {name: cpu, nominalQuota: "18"}
      - {name: memory, nominalQuota: 36Gi}
      - {name: claude-slots, nominalQuota: 0, borrowingLimit: 9}   # borrowingLimit is optional: a cap
```

- `adm setup` and `adm update` create the Cohort when the cluster has Kueue. Install Kueue, run `adm update`, and only then point the ClusterQueue at it: without the Cohort the queue has 0 slots and starts nobody. The same goes for a rebuilt cluster. To go back, give `claude-slots` a number and remove `cohortName`.
- Nothing else may join the Cohort `adm-coding-agents`, no second ClusterQueue and no child Cohort: its preemption policy could evict running agents.
- `adm-failover` keeps the number right within about 10 s. A lower number stops nobody; it only keeps new agents waiting.
- When a node has been down for 180 s, its agents that hold a slot go back in line with priority 2,000,000, ahead of urgent tickets (1,000,000). Each takes the next free slot and carries on with its turn by itself. `adm list` shows them `queued`, `adm status NAME` says `Node lost: …`. Bots and agents outside the queue restart on another node at once, as without Kueue.
- `adm doctor` (Agent slots) shows the number, the nodes it was counted from, and a missing Cohort or a ClusterQueue that isn't in it.

The cluster owns the queue itself (ClusterQueue quotas for CPU, memory and `claude-slots`, the project weights): ADM creates no ClusterQueue or priority class, only its Cohort. Keep the ClusterQueue's preemption off (the default) and don't turn on Kueue's `waitForPodsReady`: ADM's Workloads have no Pods Kueue knows about.

## Built-in browser

Every coding workspace runs the Playwright MCP server (`@playwright/mcp`, pinned in `package.json`) over stdio inside its `dev` container, with the image's system Chromium, headless and isolated (nothing persists between runs). The server starts on the first browser call, not when the workspace opens, so a workspace that never browses spends no memory on it; Chromium launches on that call too. Its tools reach the agent as `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_take_screenshot` and so on, through the same MCP path as connectors, and the agent's prompt says it has a browser. Screenshots and other output land in `/workspace/.adm/browser`. Chromium runs with `--no-sandbox`, as `adm browser` does, because the Pod drops the capabilities its sandbox needs.

Bots get no browser by default. Give a bot a browser in any of three ways:

- **New bot:** `adm create NAME --role bot --browser` (works with and without `--no-control`; refused for coding workspaces).
- **Existing bot:** `adm update-workspace NAME [NAME...] --browser` (replaces each bot's Pod while keeping its files, conversation, schedule and own connector; refused for coding workspaces before anything is changed).
- **Bot maker's key:** every bot made through a bot maker's key gets a browser automatically; bots made before that keep what they have until updated with `--browser`.

The browser runs in a separate, unprivileged, user-namespaced Pod (`browser` Deployment and Service in the bot's namespace, no volumes, no ServiceAccount token, no ADM environment or Secrets). The bot reaches it over `http://browser:8931/mcp`. **What the browser can and can't reach:** `browser-isolation` accepts connections only from its own bot on port 8931, and allows egress only to cluster DNS (`kube-system`) and public IPv4 HTTP/HTTPS (TCP ports 80 and 443); it can never reach private IP ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `169.254.0.0/16`), cluster node/Pod/Service addresses, `egress-allowed-cidrs`, the Kubernetes API, other workspaces, or ADM's lifecycle. Every `adm update-workspace` of a bot that has a browser moves the browser to the release's `adm-code` image too (also when the bot keeps a custom role image). `adm stop` scales the browser Deployment to 0 along with the bot, `adm start` brings it back, and `adm inspect` shows `Browser: yes` or `none`.

If the server exits, the call in flight fails with `Browser tools stopped; they restart on the next browser call`, and the next browser call starts it again. A browser that cannot start never fails the workspace: the call fails with the cause, and `adm status NAME` prints `Browser tools unavailable for ...` with it. Memory measured on a development host: the idle stdio server (Node plus Playwright, no Chromium yet) is about 130 MB RSS; with one page open, server plus Chromium is about 1 GB RSS for the process tree. Viewing the browser yourself is not available yet.

## MCP connectors

An MCP connector is a remote MCP server the installation shares with its coding agents and bots. Add one and sign in with the browser:

```sh
adm mcp add linear https://mcp.linear.app/mcp
adm mcp list
adm mcp login linear    # sign in again, for example after the grant was revoked
adm mcp set linear --access opt-in   # new workspaces get it only when asked
adm mcp logout linear   # every agent loses its tools until the next sign-in; also revokes the login at the server
adm mcp remove linear
```

`adm mcp add` registers the server with the cluster authority (the lifecycle deployment's provider-auth container), prints the authorization URL and opens it in a browser when it can. The authority discovers the server's OAuth metadata, registers a client dynamically and uses PKCE. Some authorization servers, GitHub's among them, do not let clients register themselves: adm then stops with the server's sign-in address and what to do. Register an OAuth app there (for GitHub: Settings → Developer settings → OAuth Apps) with the callback URL `http://127.0.0.1/callback` (adm's loopback port varies; GitHub and RFC 8252 servers accept any port on a loopback callback), and add the connector with its client ID:

```sh
adm mcp add github https://api.githubcopilot.com/mcp/ --client-id CLIENT_ID
```

adm asks for the client secret with a hidden prompt (or reads stdin's first line when it is not a terminal; empty means a public client). The authority keeps the client with the connector, so `adm mcp login` reuses it and refreshes authenticate with it; `adm mcp list --json` shows `clientId`, never the secret. Adding again with another client replaces it and signs in afresh. The CLI also listens on a loopback port, so a browser on the same device finishes sign-in by itself and only the one-time code is passed to the authority. Over SSH the browser is on another device and cannot reach that port: when adm prints `Or paste the URL your browser ended up on:`, paste the full URL from the browser's address bar. Whichever arrives first finishes the sign-in. With stdin closed, adm waits on the loopback port only. The authority stores the grant on its persistent volume beside provider credentials, refreshes it centrally, and gives workspace Pods only access tokens after validating their projected identity. Refresh tokens never reach a Pod, and no token is written to ADM config, workspace files, logs or chat.

A sign-in asks for every scope the server lists. To give agents less, name the scopes with `--scope` (repeat it, or separate them with spaces):

```sh
adm mcp add NAME URL --scope SCOPE
```

The connector keeps them, so `adm mcp login` asks for the same ones, and `adm mcp list --json` shows them as `scope`. Adding it again with other scopes signs it out and in again; without `--scope` it keeps the ones it has. To go back to everything the server lists, run `adm mcp remove NAME` and add it again. That doesn't revoke the old login at the server: run `adm mcp logout NAME` first for that.

### Google Search Console

Google's server has two read-only tools: `sites_list`, and `query` for clicks, impressions, click-through rate and position. It lists full access among its scopes, so name the read-only one. In a Google Cloud project, enable the Search Console API, set up the Google Auth Platform (for a Gmail account: External, then Publish app, because a sign-in to an app in Testing ends after 7 days) and create an OAuth client of type Desktop app. Then:

```sh
adm mcp add search-console https://searchconsole.googleapis.com/mcp --opt-in \
  --client-id CLIENT_ID --scope https://www.googleapis.com/auth/webmasters.readonly
```

Google answers `tools/list` without a login, so the tools that `adm` prints don't prove the sign-in works. Ask an agent that has the connector to list the sites.

### GitHub Actions

The `github` connector shows whether checks passed, but not their logs. GitHub serves its Actions tools at an address of their own, so they are a second connector, with the same OAuth app as `github`, which stays as it is:

```sh
adm mcp add github-actions https://api.githubcopilot.com/mcp/x/actions --client-id CLIENT_ID
```

It adds `actions_get`, `actions_list`, `actions_run_trigger` and `get_job_logs`: read runs and job logs, and also re-run, cancel and start workflows. Like any connector, it reaches new workspaces while it is `default`, not ones that already have a fixed list (see [Which workspaces get a connector](#which-workspaces-get-a-connector)).

The coding agent that opened a pull request watches and fixes its own CI. A bot's access is the backup, for when that agent is stuck or gone.

### How agents use connectors

Every agent, Pi or Claude Code, coding agent or bot, checks the connectors it was given when a turn starts, unless it did so in the last 30 seconds. A Pi agent then has the tools of a connector that was signed in at once. A Claude Code agent is told what changed, but Claude Code itself loads connectors only when it starts, and never reconnects one by itself:

| What changed while Claude Code runs | What to do |
| --- | --- |
| A connector was added, and the workspace gets it (it shows `all`, below) | Restart Claude Code: `adm NAME`, `/exit`, `adm NAME` again. The conversation continues |
| A connector that was signed out when Claude started is signed in | Type `/mcp reconnect CONNECTOR` in Claude Code |
| A connector was signed out | Nothing: Claude is told, and `adm mcp logout` revokes the login at the connector's server. When the server can't or won't do that, `adm` says how long an agent that is already connected may keep access |
| A connector was removed | Nothing: Claude is told. `adm mcp remove` doesn't revoke the login, so its tools can keep working until the last access token expires. Run `adm mcp logout` first to end that |

If the check fails or takes longer than 5 seconds, the turn goes on with the connectors the agent already knew.

For Pi agents, connector tools are named `mcp_<connector>_<tool>`, are available to bot Code Mode scripts, and each call fetches a current access token, so a removed or signed-out connector fails visibly even before its tools are withdrawn. The agent's prompt lists each connector's state and the `adm mcp login NAME` command when one needs sign-in. `adm status NAME` prints `MCP connector NAME unavailable for ...` with the cause. Aborting a turn cancels its in-flight MCP call, and closing or deleting a workspace closes its MCP sessions. Read-only MCP tools may replay after recovery when the server marks them read-only; other calls are not replayed after interruption.

Only remote Streamable HTTP servers with OAuth sign-in are supported. The per-workspace `--mcp-config` stdio grants were removed.

### Which workspaces get a connector

Each connector is `default` or `opt-in`, shown in the ACCESS column of `adm mcp list` (`access` with `--json`). New connectors are `default`; add one with `adm mcp add NAME URL --opt-in`, or change it with `adm mcp set NAME --access opt-in` (or `default`). A new workspace, coding or bot, gets the `default` ones. Ask for others at create time:

```sh
adm create my-agent --with-mcp cloudflare   # the default ones and cloudflare
adm create my-agent --mcp github,linear     # exactly these, opt-in or not
adm create my-agent --mcp github,linear --harness claude   # the same for a Claude Code agent
```

Each name must be in `adm mcp list` (signed out is fine; it works once signed in), or the create fails, lists the installation's connectors and creates nothing. A bot's `createAgent` takes the same choices as `mcp` and `withMcp`, and can name any connector of the installation, including one the bot itself wasn't given.

The workspace's list is fixed at create, and `adm inspect NAME` shows it as `MCP connectors` (`none` when it is empty). So a connector you add later, or make `default` later, does not reach workspaces that already exist, and one you make `opt-in` stays with those that have it. Workspaces created without `--mcp` before connectors had an access have no list: they show `all` and keep getting every connector, opt-in and later ones included.

The lifecycle enforces the list from the Pod's identity: the workspace's Pi and Claude Code see only those connectors, and a token request for any other one is refused (403). A listed connector removed later with `adm mcp remove` simply drops out. The built-in `browser`, `bot` and `manager` servers are not connectors and are unaffected.

### A read-only sign-in by default, and one for changes

An agent can do whatever a connector's sign-in allows, also when something it reads misleads it. If a server lets you choose permissions when you sign in, you can add it twice: a read-only sign-in that every new workspace gets, and one that can make changes, only for workspaces that need it. Each connector has its own login, so signing in, refreshing or `adm mcp logout` on one leaves the other alone, unless the server itself ends both.

For Cloudflare, with names that you can choose yourself:

| Connector | Access | What to choose at sign-in | Who gets it |
| --- | --- | --- | --- |
| `cloudflare-read` | `default` | Edit Permissions > **Read only** | Every new workspace |
| `cloudflare` | `opt-in` | The permissions your agents need for changes | Workspaces that ask for it |

```sh
adm mcp add cloudflare-read https://mcp.cloudflare.com/mcp --opt-in
adm mcp add cloudflare https://mcp.cloudflare.com/mcp --opt-in
# Check what each sign-in may do, then:
adm mcp set cloudflare-read --access default
```

- **Choose "Read only" at every sign-in of `cloudflare-read`**, also after `adm mcp login cloudflare-read`. Cloudflare selects every permission it is asked for, and ADM neither asks for fewer nor shows what was granted. Before you authorize, check that the permissions you can't turn off only read.
- **Don't choose "Minimal".** It expects the client to ask for more permissions later, which ADM can't do, so agents would stay without them.
- "Read only" can still read nearly everything in the account.
- Cloudflare lists what it granted under Profile > Access Management > Connected Applications. Revoking access there may end both sign-ins.

If you already have a `cloudflare` connector, keep it, add only `cloudflare-read`, and make `cloudflare` opt-in with `adm mcp set cloudflare --access opt-in`. Workspaces that have it keep it.

A workspace that must change something gets the other sign-in when it is created: `adm create my-agent --with-mcp cloudflare`, or `withMcp: ["cloudflare"]` in a bot's `createAgent`.

With the names `cloudflare` and `cloudflare-read`, Claude bots leave out the skills that Cloudflare's server offers, to save tokens. Under another name they are listed. Tools and access are the same either way.

## GitHub login

```sh
adm repos login github   # or just: adm repos login
# Open https://github.com/login/device and enter WXYZ-1234
# ✓ GitHub connected as nwylynko: 84 repositories available
adm repos status         # GitHub: connected as nwylynko (also shown by adm status; --json)
adm repos logout github
```

The cluster runs `gh auth login --web` itself (the provider-auth container in `adm-control` carries `gh`), so nothing is installed on the client. Complete the device flow in any browser. The token lives in `github.json` on the lifecycle persistent volume, next to the provider logins; it is never in an image, client config, or workspace volume. A second login replaces the first, and `adm repos logout github` deletes it.

Every coding workspace gets the login without per-workspace setup: the Pod's `git` credential helper and `gh` (a wrapper ahead of `/usr/bin/gh`) fetch the token from `GET /v1/runtime/repos/token` with the Pod's projected identity, and the repositories sidecar does the same for lazy private fetches. Bots are refused (403). `gh auth login` requests the `repo`, `read:org`, `gist`, `workflow` and `read:packages` scopes, so agents can view and re-run Actions, push `.github/workflows` changes and pull private GHCR packages; a login made before these scopes were added lacks `workflow` and `read:packages` until you run `adm repos login github` again. The login asks GitHub for an OAuth token that does not expire, because ADM keeps only the token and cannot refresh it. If GitHub issues an expiring one anyway, `adm system-log --service provider-auth` has a `github_login_expires` warning. A login made with an ADM release before ADM-238 may hold a token that GitHub rejects after about 8 hours: after `adm update`, run `adm repos login github` once more. The token reaches every repository you can access, read and write, including organization repositories. GitHub lists it as "GitHub CLI" under Authorized OAuth Apps, and pushes and pull requests are made as you. `--credential-env GH_TOKEN=SECRET:KEY` overrides the login for one workspace.

`adm repos status`, `adm status` and `adm doctor` ask GitHub, with the stored token, whether it still accepts the login. `connected` means it does. `login rejected` means GitHub answered 401: agents can't fetch private repositories or push until you run `adm repos login github`. When GitHub can't be reached or fails, they say that it is unknown, which is not a rejection.

A missing login fails git, `gh` and the sidecar with `run adm repos login github`; a token GitHub rejects (revoked) is reported by the Pod's Git helper with the same instruction. Both leave `github_token_unavailable` / `github_token_rejected` lines in `adm system-log --service provider-auth`, alongside `github_login_started`, `github_login_succeeded`, `github_login_failed` and `github_logout`. The token is never logged.

## Infisical login

```bash
adm infisical login --client-id 4f1c2a9e-...   # client secret from a hidden prompt (or stdin)
# ✓ Infisical connected as machine identity 4f1c2a9e-... at https://app.infisical.com: ...
adm infisical status
# Infisical: connected as machine identity 4f1c2a9e-... at https://app.infisical.com
# last token minted 2026-11-14T22:00:00.000Z, valid until 2026-11-15T00:00:00.000Z
adm infisical logout
```

One Infisical [Universal Auth machine identity](https://infisical.com/docs/documentation/platform/identities/universal-auth) serves the whole installation: every new shell (zsh or bash, interactive or not, including Claude Code's and Pi's bash tools) in every coding workspace, including ones a bot creates, starts with a short-lived access token for it in `INFISICAL_TOKEN`. The `infisical` command is in the coding image (not in a bot's), so `infisical run --projectId … --env=dev -- …` works with nothing to install and no per-workspace login. So does a project's own npm `@infisical/cli` under `pnpm` (which a PATH wrapper could not reach). `--domain URL` points at a self-hosted Infisical; the default is `https://app.infisical.com`.

Set the identity up for development secrets only, because every coding workspace (and so every agent) can read whatever it can read:

1. In Infisical, Organization → Access Control → Identities → Create identity, with Universal Auth. Create a client secret and copy the client ID and secret.
2. In each project whose dev secrets agents should see, create a custom project role that can only read secrets in the `dev` environment, and add the identity to the project with that role. Never give it `staging`/`prod` access or an admin role.
3. Run `adm infisical login`. The authority checks the pair with one real login and refuses (storing nothing) if Infisical rejects it.

With a machine token the Infisical CLI does not read the project from `.infisical.json`: scripts must pass `--projectId` (or set `INFISICAL_PROJECT_ID`).

How it works: the pair is kept in `infisical.json` (0600) beside `github.json` on the lifecycle volume. `/etc/zsh/zshenv`, `/etc/bash.bashrc` and `BASH_ENV` in `adm-code` source `/usr/local/share/adm/infisical-env.sh`, which runs `adm-infisical-token`; that asks `GET /v1/runtime/infisical/token` with the Pod's projected identity. Bots are refused (403). The authority caches the access token and logs in to Infisical again only when a request finds less than 10 minutes left on it. An `INFISICAL_TOKEN` you set yourself (or from a `--credential-env` Secret) wins; the hook replaces only a token it exported itself (`ADM_INFISICAL_TOKEN_FROM_ADM=1`). Shells that are already open keep their token until it expires (the Universal Auth access token TTL, 2 h by default); open a new shell to get a fresh one.

Without a login, shells say nothing and get no `INFISICAL_TOKEN`. If Infisical refuses the stored pair (secret revoked or expired), each new shell prints one `adm-infisical-token: Infisical refused machine identity … run adm infisical login` line and still starts; `adm infisical status` and `adm doctor` show `login expired`. Logs in `adm system-log --service provider-auth`: `infisical_login_succeeded`, `infisical_login_refused`, `infisical_token_minted`, `infisical_token_login_expired`, `infisical_token_mint_failed`, `infisical_logout`. The client secret and access tokens are never logged or shown.

## Connecting Claude (external MCP)

Claude on any device (the iOS app, claude.ai, Desktop, Claude Code) can drive this installation through the *external MCP*: nearly the whole `adm` CLI, run inside the cluster. Nobody can use it until you approve their connector from a terminal.

```bash
# Once: the HTTPS URL your tunnel serves, exactly as you will enter it in Claude.
adm external-mcp url https://adm.example.com/mcp
# Point the tunnel (e.g. Cloudflare Tunnel) at http://adm-external-mcp.adm-system.svc.cluster.local:8080
```

When [Helm installed ADM](installation.md#when-helm-installed-adm), set the chart's value `externalMcp.url` instead.

Then in Claude: Settings → Connectors → Add custom connector, with that URL and no client ID or secret. Claude opens a sign-in page that shows a one-time code such as `K7QD-M2XP` and the host it will return to. On a machine where you run `adm`:

```bash
adm external-mcp approve K7QD-M2XP
# Approved Claude (redirects to claude.ai). Its sign-in page continues to Claude.
adm external-mcp clients          # ID, client, approved at, last used
adm external-mcp revoke ID        # its next MCP call gets 401
```

The page waits for the approval and returns to Claude by itself; the code expires after 10 minutes. Approve only codes from a sign-in you started: the page and `approve` both name the client and its callback host. Only hosted Claude's callback (`https://claude.ai/api/mcp/auth_callback`) and loopback callbacks (`http://localhost` or `http://127.0.0.1`, any port, for Claude Code) can register.

What Claude gets: one tool, `execute({code})`. Its JavaScript runs in a fresh Code Mode sandbox (QuickJS, 64 MiB) whose main capability is `adm(args, {stdin?, timeoutSeconds?})`, which runs the real `adm` binary in the server Pod with the argument array, no shell and no TTY, and returns `{exitCode, stdout, stderr}`. Calls time out after 120 s by default (at most 900 s) and are killed with everything they started. Output over 256 KiB per stream is cut and marked. Every command `adm --help` lists is either exposed or blocked with a reason (`packages/external-mcp/src/commands.ts`): interactive ones (`attach`, `port`, `claude`, `shell` without `-- CMD`, `browser --screenshot`), client-machine ones (`setup`, `connect`, `herdr`, `reconnect`, …), `update` (it would replace the server answering the call), and `external-mcp` itself (a client must not approve clients). Everything else, including `destroy`, works.

To see a page or a file, a script calls `screenshot(workspace, url)` (a PNG from the coding workspace's headless browser) or `attachFile(workspace, path)`. The result goes back to Claude as MCP content in the same `execute` result: images (PNG, JPEG, GIF, WebP) as `image` blocks, any other file as a `resource` (text when it is UTF-8, else base64 `blob`, URI `adm://WORKSPACE/PATH`). The script itself gets only `{mimeType, bytes}`. Each attachment may be up to 4 MiB, and one call's attachments together up to 8 MiB. A bigger file is refused with its size, never cut off. The bytes come through `adm exec`'s stdout into the server's memory, never onto its disk; the screenshot is taken into the Pod's `/tmp` and deleted there.

How it runs: Deployment `adm-external-mcp` in `adm-system` (two replicas, on different nodes when there is room, from the `adm-control` image, plain HTTP on Service port 8080), as ServiceAccount `adm-external-mcp` bound to `cluster-admin`, because it acts as your CLI. Its `adm` uses the in-cluster kubeconfig, the release's `VERSION` and images (ConfigMap `adm-external-mcp-release`, written by setup and update) and private state in the container's own `/tmp`; it reaches the lifecycle and workspace runners through the API server the way your CLI does, with no `adm connect`. Clients, approvals and grants live in the lifecycle store (hashes only), so any replica serves any request, and the external MCP is up exactly when the lifecycle is. Access tokens last 1 h; refresh tokens rotate on every use and reusing an old one revokes the whole grant. `/register`, `/authorize` and `/token` are rate limited per client address (`CF-Connecting-IP` when present). `adm setup` and `adm update` serve it only once the URL is set; without one it is not deployed, and setup says so.

A replica serves only while it runs the same adm release as the lifecycle, because the lifecycle turns away every request from another release. Its readiness check (`/ready`) asks the lifecycle for its release, so a replica on another one, or one that cannot reach the lifecycle, takes no traffic; it is not restarted for it. `adm setup`, `adm update` and `adm external-mcp url` wait until the Deployment has rolled out (replacing one replica at a time, so it never needs a spare node) and fail if it does not. `adm doctor` shows each replica's release, readiness and, for one left Pending, why, next to the lifecycle's release.

Logs: `adm system-log --service external-mcp`, one JSON line per event: `request` (method, path, status, client), `execute` (the script), `adm` (args, exit code, duration; never stdin), `auth_failed` (address and reason), `rate_limited`, `token_issued`, `ready`/`not_ready` (when readiness changes, with both releases). Tokens are never logged.

## Shared agents file

`adm agents-file` edits one installation-wide instruction document for every coding agent, the same kind of "how to work" text as a personal `AGENTS.md`. Repository `AGENTS.md` files stay in the project and are not overwritten. Bot agents do not receive the shared document.

```sh
adm agents-file          # open $EDITOR (nano when EDITOR is unset) and save on exit
adm agents-file --show   # print the source, revision, and document
```

The document lives on the lifecycle deployment's persistent volume, next to provider credentials. Saving publishes it through the lifecycle API. An editor that exits non-zero, or a save whose text did not change, leaves the published document as it was. A save that lost a race with another client fails with the current revision instead of overwriting it; `provider-auth` logs `agents_file_rejected`. Run `adm agents-file` again to edit the current text.

A coding agent reads the document at the start of each provider request. A save during a turn that is already in flight shows up on the next turn. New agents and restarted runtimes read the same saved revision. The request lists the shared document first, then repository `AGENTS.md` files. `adm agents-file --show` prints `source: installation` and the revision. `adm status NAME` prints `Shared agents file: installation revision N`, or `Shared agents file unavailable` with the cause when the runtime could not read it. A failed read is left out of that turn, so an older copy is not presented as the current document.

A Claude Code coding agent gets the same text, byte for byte. Each time Claude starts, the document is written as its user-level `CLAUDE.md` (in `/workspace/.adm/claude/config`, removed when the document is empty). Before each of Claude's turns, a hook checks the revision. When it has changed since Claude last saw it, the new text (or a note that the document is now empty) is added to that turn. So an edit reaches a running Claude agent on its next turn, as it does a Pi agent. The repository's own `AGENTS.md`/`CLAUDE.md` are read by Claude itself. A failed read changes nothing for Claude, which keeps the text it already has. The failure is logged in `/workspace/.adm/claude/agents-file.log`, and `adm status` does not show it for a Claude agent. Claude bots never get the document, like Pi bots.

## Errors and recovery

The terminal supports `/status`, `/resume`, `/reconnect`, `/abort`, `/abort all`, `/newgoal DESCRIPTION`, and `/loop SECONDS PROMPT`. See the [terminal controls](../packages/terminal/README.md).

Each workspace runtime holds and renews a lifecycle fence. If it cannot verify that fence, it records the cause, closes its harness and scheduled work, returns unhealthy readiness, and rejects new requests and Durable commits. The Pod's liveness probe restarts the runtime after three failed checks at ten-second intervals; the replacement must acquire a fresh fence before serving. This is fail-stop behavior, not a provider or host-runtime fallback. The directory reports runtime status as unavailable with the observed cause while it cannot reach the Pod.

An authentication or allowance error is retained in history and status. Restore the selected provider's credentials or capacity, then use `/resume`. Resume reuses its request identity and is allowed only when no tool ran during the failed turn. After a tool may have changed files or external systems, inspect that state and send an explicit follow-up instead. ADM does not switch providers, billing methods, or execution environments on failure.

Kubernetes resolves shell commands and port forwards against `deployment/workspace`, not a remembered Pod name. After a runtime replacement, reopen the shell or rerun the port command. Existing operating-system processes do not move between Pods.

```sh
adm port my-project 3000 --local-port 3000
adm port my-project 3000 --lan
adm port my-project 3000 --bind 192.168.1.5
adm port my-project 8080 --docker   # a port published by a Docker container
adm browser my-project http://127.0.0.1:3000 --screenshot ./preview.png
```

The screenshot path is on the client running `adm`. Chromium writes it inside the workspace Pod, and adm copies the PNG back. Chromium's dbus and zygote startup lines are hidden unless you pass `--verbose`. A missing screenshot or a Chromium failure exits non-zero.

`adm port` forwards a workspace port only while the command runs and closes it on Ctrl-C. It does not create a cluster Service. The default bind is loopback; open `http://127.0.0.1:3000` on the device running adm. `--lan` binds `0.0.0.0` and prints each non-loopback address on that device, with a warning that anyone on the network can open the port with no authentication. `--bind ADDR` listens on that address, including a LAN or Tailscale IP. `adm` holds the local port itself for the whole session and forwards through `kubectl port-forward` behind it. A connection the workspace refuses (nothing listening yet, a dev server restarting) fails only that request. The forward reconnects by itself, with backoff, when the stream to the Pod drops (the Pod restarted or moved, a network blip), printing one line each time. The local port and the printed URLs stay the same throughout. Connections that arrive during a reconnect wait for it, for up to 30 s. `adm port` exits only on Ctrl-C, or when the workspace it forwards to is deleted, including when it was deleted and a new workspace took its name; then it says so and names the new workspace's ID. While kubectl reconnects after a refused connection, other connections in flight through it drop too. Ports published by Docker containers live in the workspace's Docker engine Pod, not the dev container: forward them with `--docker`, and reach them from inside the workspace at `http://docker:PORT`, not `localhost`.

## Herdr ownership and deletion

Herdr integration is configured independently on each client device. Use `adm create NAME --herdr` inside a Herdr session to create a ready ADM workspace, create a new stock-Herdr space labeled with its name, bind them by immutable IDs, and queue exactly one `adm attach IMMUTABLE_ID` in the returned initial pane. The command uses the client's current local directory as Herdr's cwd and does not change the invoking space's focus. It preserves the selected ADM connection paths without passing a bearer value. `--herdr` works in noninteractive commands; it cannot be combined with `--no-attach` or `--herdr-space`. If any handoff step fails after ADM creation, the error identifies the workspace ID and any created Herdr space ID and gives `adm attach IMMUTABLE_ID` as recovery. The initial pane is marked local so the device shell router does not replace this host-side attach with a remote shell. Other panes in the bound space use the workspace's saved cwd. Binding sets Herdr's `terminal.default_shell` to the device router and runs `herdr server reload-config`, because a running Herdr server only reads `config.toml` at start or reload; `adm herdr disable` reloads after restoring the previous shell. Both fail with the reload error if the running server cannot apply it. Named Herdr sessions share `config.toml`, so another already-running session needs its own `herdr server reload-config`. If a routed pane cannot reach its workspace, the pane shows the error and stays open until Enter instead of closing silently.

```sh
# In an existing local pane of the Herdr session
adm create my-project --herdr
# Or bind a workspace to the current space separately
adm create another-project
adm herdr bind another-project "$HERDR_WORKSPACE_ID"
adm attach IMMUTABLE_ID

# Optional: start close-event cleanup inside this Herdr session under a
# supervisor of your choice. This is independent of shell routing and binding.
adm herdr watch --socket "$HERDR_SOCKET_PATH"
adm herdr status
adm herdr disable
adm herdr hook
```

The optional watcher listens only for explicit `workspace.closed` events from the exact current Herdr socket. It syncs one close receipt per immutable ADM workspace ID before requesting deletion and removes only that receipt after admission succeeds; restart replays the receipts that remain. `adm herdr status` verifies the installer's live watcher control socket, its confirmed subscription, and the matching Herdr socket. `adm herdr disable` stops ADM-owned watchers and restores Herdr's previous shell setting. Herdr has no replay cursor, so a close missed while disconnected cannot be recovered; a lost connection is never treated as deletion. The watcher and live Herdr delivery still need acceptance in an actual Herdr session.

The association is scoped by device, Herdr server session, and immutable Herdr space ID, so a repeated ID on another device or session cannot delete the wrong ADM workspace. Without the optional watcher, closing a Herdr space does not clean up its ADM workspace. Ordinary ADM commands do not require Herdr or its watcher.

Deletion writes a durable tombstone before cancellation and runtime cleanup. Repeating it finishes interrupted cleanup, and recreating the same label gets a different ID. Old goals, loops, input, and operation receipts remain bound to the deleted immutable ID and cannot attach to the replacement. Retained conversation history is passive; archive expiry is not implemented.

## Verification

```sh
cargo fmt --check
npm run test:rust
npm run check
npm test
npm run test:install
npm run test:publish
cargo build --bin adm
npm run test:release
npm run test:repositories
npm run test:image -- ghcr.io/nwylynko/agentic-dev-machines/adm-code:latest adm-code
npm run test:image -- ghcr.io/nwylynko/agentic-dev-machines/adm-repositories:latest adm-repositories
```

The CLI tests need Python 3, Node.js, and zsh on the test host: their Pod fixtures execute the real workspace shell arguments locally. The Node tests use real HTTP/SSE, SQLite, subprocess kills/restarts, a terminal PTY, and Chromium. They need permission to open loopback sockets and run a browser. The Go filesystem tests need `/dev/fuse`, FUSE mount permission, and the pinned `artifact-fs` binary on PATH. Install that pin with `go install github.com/cloudflare/artifact-fs/cmd/artifact-fs@$(cat packages/repositories/ARTIFACTFS)`. `packages/runner/test/browser.test.mjs` needs `node_modules/@playwright/mcp` and a Chromium (`ADM_BROWSER_CHROMIUM`, `chromium` on PATH, or a Playwright browser cache) and skips with a message otherwise; `npm run test:image -- IMAGE adm-code` runs the bundled server against the image's Chromium. A missing FUSE device produces an explicit skip; a missing binary with FUSE available fails.

The lighter cluster contract check needs no workspace image or storage provisioner. It creates and removes uniquely owned bot namespaces, validates the coding manifests with the real API's server-side dry run, and exercises explicit Herdr-event cleanup and label reuse:

```sh
ADM_LIVE_CLUSTER=1 npm run test:cluster-contract
```

These opt-in cluster test scripts currently require explicit `ADM_LIFECYCLE_URL` and `ADM_LIFECYCLE_TOKEN_FILE` settings for their test connection. They use the protected client-file mode described in [advanced manual installation](installation.md#advanced-manual-installation); ordinary CLI use after `adm setup` uses its saved Kubernetes credential source. The tests never fall back to a host runner.

The full opt-in cluster suite creates coding workspaces, checks normal Git and untracked work after Pod replacement, checks browser and forwarded-port behavior, then destroys its namespaces and claims. It uses local-path deliberately and never drains a node:

```sh
cargo build
ADM_LIVE_CLUSTER=1 ADM_LIFECYCLE_URL=http://127.0.0.1:7433 ADM_LIFECYCLE_TOKEN_FILE=/secure/path/lifecycle-token ADM_LIVE_IMAGE=ghcr.io/nwylynko/agentic-dev-machines/adm-code:latest npm run test:cluster
```

The suite checks that this image is present on every schedulable node before creating anything. Ordinary `npm test` does not mutate the cluster. Passing the local-path experiment does not prove cross-node storage durability, a sudden-node-failure loss window, live account refresh, or connectivity from client laptops.

CI's cluster tests (`tests/cluster`) run on a machine of their own. After `npm run ci` passes and before opening a pull request, run them on your pushed branch on GitHub machines, in about 17 minutes:

```sh
gh workflow run cluster-tests.yml --ref BRANCH
```

It publishes nothing. The same command runs anywhere else: on a fresh Ubuntu 24.04 machine with Docker, this builds the checked-out commit and runs one of the three parts (`workspaces`, `queue` or `storage`). `CLUSTER_GITHUB_TOKEN` must hold a real GitHub token that can only read public repositories, because tests clone from github.com with it:

```sh
tests/cluster/run-on-throwaway-machine.sh --throwaway-machine --part storage
```

It installs a cluster as root and doesn't clean up, so delete the machine afterwards. It refuses to run in an ADM workspace or where it finds a cluster. `--help` lists what the machine needs and the exit codes.

### Try a release on a throwaway cluster

`.github/workflows/throwaway-cluster.yml` installs a published release on a single-node cluster on a GitHub machine, runs your bash script on it and ends (ADM-262). Use it to break ADM on purpose, which the live cluster is no place for. **The script and everything it prints are public: never put anything private in it.**

Write the script to a file, then start a run and find it:

```sh
gh api -X POST repos/NWylynko/agentic-dev-machines/actions/workflows/throwaway-cluster.yml/dispatches \
  -f ref=main -f 'inputs[release]=sha-0123456789ab' -F 'inputs[script]=@script.sh'
gh api 'repos/NWylynko/agentic-dev-machines/actions/workflows/throwaway-cluster.yml/runs?per_page=5' \
  --jq '.workflow_runs[] | [.id, .status, .conclusion, .display_title, .created_at] | @tsv'
```

Read its log once the run has ended:

```sh
job=$(gh api repos/NWylynko/agentic-dev-machines/actions/runs/RUN_ID/jobs --jq '.jobs[0].id')
gh api "repos/NWylynko/agentic-dev-machines/actions/jobs/$job/logs"
```

- **The result:** the run is green when the script exits 0. Bash carries on after a failed command, so use `set -e` or an `exit` of your own. The script's output comes after the line `==> The script starts`. A red run without that line says nothing about ADM: the release name, the script's syntax or the cluster was the problem, and the log says which.
- **What the script has:** `adm` and `kubectl`, both connected to the cluster as its owner, `sudo`, and this repository's files in the current folder. `sudo systemctl stop k3s` takes the Kubernetes API away and leaves the Pods running, `sudo systemctl start k3s` brings it back. `sudo k3s crictl` shows the containers and images. `tests/cluster/diagnose.sh` prints the state of the whole cluster.
- **What is real:** ADM, all of it from the published release. The log names the release it installed on the lines `adm --version:` and `in the cluster:`. GitHub's API and Anthropic are fakes, so there are no real logins and Claude gives made-up answers. ghcr.io and github.com are real.
- **Storage** is k3s's own `local-path`, and ADM runs [without Longhorn](../deploy/storage.md#without-longhorn). For Longhorn, or a release from before ADM could do without it, add `-f 'inputs[storage]=longhorn'`.
- **Limits:** one node with 4 CPUs, and 60 minutes for everything. The cluster is ready after about 2 minutes, or 3 with Longhorn. Create workspaces with `--no-attach --cpu 1 --memory 2Gi`, or only a few fit.

On 2026-10-16, an isolated Kubernetes permission check verified the lifecycle role against a Pod using an older cached image: target Pod-bound `adm-runtime` TokenRequest succeeded, TokenReview confirmed the namespace, ServiceAccount, Pod UID, and audience, an unrelated audience was rejected, another ServiceAccount name and TokenRequest from the workspace ServiceAccount were forbidden, Pod exec ran as UID 1000, and a namespace apply retry succeeded. The temporary namespaces, ClusterRole, and binding were removed. This validates those API permissions only; it does not validate the new workspace image, full runtime startup, provider access, or persistence across a real Pod replacement.
