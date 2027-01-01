# Agentic Dev Machines

On-demand development workspaces on your own Kubernetes cluster, driven from your laptop with `adm`. Every workspace runs a durable coding agent in its own Pod, so you can close the lid and it keeps working.

![adm attach: a coding agent touring this repository, inside its workspace Pod](docs/images/adm-attach.png)

## How it works

![Your laptop is just a terminal: adm reaches workspace Pods in your cluster through a temporary port-forward](docs/images/how-it-works.png)

![Disconnect any time: create, give it work, walk away, come back to the full history](docs/images/keeps-working.png)

![Set up once: model, GitHub, MCP and AGENTS.md are configured once and reach every workspace](docs/images/set-up-once.png)

Each workspace has a stable ID that survives Pod restarts and node moves. A workspace only works while it holds a lease from the cluster controller, so a stale Pod can never act for it. Bots are workspaces with no repository, shell or coding tools; they direct coding agents through the controller.

## Install

On macOS (x86_64/arm64) or Linux (amd64/arm64) with Node.js 24+:

```sh
curl -fsSL https://raw.githubusercontent.com/NWylynko/agentic-dev-machines/main/install.sh | sh
```

This installs the release CLI, workspace runtime and terminal into `~/.local/bin`. Add that directory to your PATH. You don't need a clone, Rust, Go or npm. Run `adm update` later to update the CLI and controller; there is a new release up to four times a day, each after a full test run. Running workspaces keep going; `adm update-workspace NAME` moves one onto the installed release. See [installation](docs/installation.md) for pinned versions, prerequisites and updates.

## Quick start

You need `kubectl` access to a cluster with Kubernetes 1.33 or later, Longhorn (or [less without it](deploy/storage.md#without-longhorn)), and a network plugin that enforces network policy. [What the cluster needs](docs/installation.md#what-the-cluster-needs) has the whole list; `adm setup` checks it before it changes anything.

```sh
adm setup                 # pick images and storage class; install the controller
adm login                 # sign in to a model provider, once for the whole installation
adm repos login           # connect GitHub so every workspace can clone, push and use gh
adm infisical login       # optional: every workspace shell gets INFISICAL_TOKEN (dev secrets)
adm create my-project --repo OWNER/REPO   # or just adm create: it asks for what you leave out, recent images included
```

`adm create` waits for the workspace to become ready, checks out the repo into `/repos/OWNER/REPO`, and drops you into the agent. Everyday commands:

```sh
adm list                     # every workspace, its node and what the agent is doing
adm my-project               # talk to the agent (Pi or Claude Code); same as adm attach my-project
adm timeline                 # where agents' time went: queued, starting, working, idle
adm usage                    # how much of the Claude limits is used, and when they reset
adm usage --by ticket        # tokens per ticket, agent or model, destroyed agents included
adm shell my-project         # zsh in the workspace, starting in the repo
adm login claude             # once: Claude Code's login for every workspace
adm settings set default-harness claude  # optional: new agents run Claude Code instead of Pi
adm settings set default-model-claude sonnet  # optional: the model of Claude agents created without --model
adm create helper --harness claude  # a Claude Code agent, also reachable from the Claude apps
adm create scratch --harness none   # no agent, just a shell: adm scratch opens it
adm port my-project 3000     # forward a dev server to localhost
adm destroy my-project
```

![adm doctor and adm list against a three-node cluster](docs/images/adm-doctor-list.png)

On another laptop, `adm connect` uses an existing installation without installing anything in the cluster.

## Next steps

![adm repos list and adm mcp list](docs/images/adm-shared-setup.png)

- **Repositories:** `adm repos clone OWNER/REPO` registers a repo once and it shows up in every coding workspace under `/repos`, fetched the first time you open it. `adm create --repo OWNER/REPO --branch feature/x` starts on a branch, and `--new-repo OWNER/NAME` creates a new private GitHub repo. See [finding your repositories](docs/operations.md#find-your-repositories).
- **Browser:** coding agents have a built-in headless Chromium they drive with `browser_*` Playwright tools (navigate, snapshot, click, screenshot), including your dev servers on `localhost`. Bots get no browser by default; `adm create NAME --role bot --browser` gives a bot an isolated browser Pod that can reach only the public internet. See [Built-in browser](docs/operations.md#built-in-browser).
- **MCP servers:** `adm mcp add NAME URL` gives new workspaces a remote MCP server, signed in through your browser; `--opt-in` keeps it to the ones that ask. See [MCP connectors](docs/operations.md#mcp-connectors).
- **Templates:** `adm template set coding --harness claude --memory 8Gi --mcp github,tracker` saves a set of create options, and `adm create my-project --template coding` uses it. A template can also hide single MCP tools from the agent. See [templates](docs/operations.md#templates).
- **Shared instructions:** `adm agents-file` edits one `AGENTS.md` that is prepended for every coding agent. See [shared agents file](docs/operations.md#shared-agents-file).
- **Claude Code:** `adm create my-project --harness claude` (or `adm settings set default-harness claude`) makes a Claude Code agent instead of Pi, which keeps running with Remote Control on and has the installation MCP connectors; `adm my-project` opens it again. See [Claude Code](docs/operations.md#claude-code).
- **Just a shell:** `adm create scratch --harness none` makes a coding workspace with no agent (`/repos`, Docker, `adm exec`, `adm port`), and `adm scratch` opens a shell in it. See [Workspaces with no agent](docs/operations.md#workspaces-with-no-agent).
- **Project toolchains:** build an image on top of `adm-code` with your project's tools and pass `adm create --image`. See [custom coding images](docs/custom-images.md).
- **Bots:** `adm create supervisor --role bot` runs an agent that watches and directs your coding agents. See [bot workspaces](docs/operations.md#bot-workspaces).
- **Herdr:** `adm create my-project --herdr` opens the workspace in a new Herdr space. Optional close-event cleanup destroys the workspace when you close the space. See [Herdr](docs/operations.md#herdr-ownership-and-deletion).
- **Troubleshooting:** `adm doctor` checks the client, cluster and providers, and `adm system-log` merges the controller's logs. See [errors and recovery](docs/operations.md#errors-and-recovery).

For everything else, see [operations](docs/operations.md) for commands and verification, [the implementation contract](docs/implementation-contract.md) for APIs, and [product requirements](docs/product-requirements.md) for design and open decisions.

## Status

Early alpha. [Linux client checks](docs/client-validation-2026-10-18.md) cover shared workspace identity, agents that keep running after disconnect, and reconnecting to completed history. These are not yet validated live: native macOS/arm64, recovery after a node failure, live Herdr close delivery, and shared-provider sessions.

## License

[MIT](LICENSE). Bundled dependencies retain their own licenses.
