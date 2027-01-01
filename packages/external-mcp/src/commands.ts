// Which top-level `adm` commands the external MCP runs for Claude (TASK-238).
// Every command `adm --help` lists must be here, as `exposed` or
// `blocked: <reason>`; test/classification.test.mjs fails on a new, renamed
// or removed command until it is classified. Anything not listed (hidden
// commands such as failover-serve or __update-services) is refused.
export const ADM_COMMANDS: Record<string, "exposed" | `blocked: ${string}`> = {
  create: "exposed",
  list: "exposed",
  status: "exposed",
  inspect: "exposed",
  stop: "exposed",
  start: "exposed",
  destroy: "exposed",
  reconnect:
    "blocked: local machine: it rebinds a workspace to the caller's kubeconfig",
  attach: "blocked: interactive: it opens a terminal client",
  shell: "exposed",
  shells: "exposed",
  exec: "exposed",
  port: "blocked: interactive: it forwards a port to the caller's machine while it runs",
  prompt: "exposed",
  "bot-key":
    "blocked: credentials: its key lets a service speak to a bot as the owner",
  "bot-maker-key":
    "blocked: credentials: its key lets a service make bots and delete them",
  abort: "exposed",
  clear: "exposed",
  history: "exposed",
  loops: "exposed",
  browser: "exposed",
  manifest:
    "blocked: local machine: it prints manifests from the client's defaults",
  serve: "blocked: local machine: it only explains the host runtime",
  "lifecycle-serve": "blocked: local machine: it runs the lifecycle service",
  "lifecycle-forward":
    "blocked: local machine: it keeps a port-forward open on the caller's machine",
  doctor: "exposed",
  storage: "exposed",
  nodes: "exposed",
  timeline: "exposed",
  usage: "exposed",
  images: "exposed",
  "system-log": "exposed",
  setup:
    "blocked: local machine: it configures a client and installs the control plane",
  connect: "blocked: local machine: it configures a client's connection",
  update:
    "blocked: self-update: it replaces the server answering this call; run adm update from a terminal",
  // Rolls only workspaces to this release's images; the server keeps running.
  "update-workspace": "exposed",
  resize: "exposed",
  rename: "exposed",
  completions: "blocked: local machine: it prints shell completions",
  login: "exposed",
  logout: "exposed",
  mcp: "exposed",
  repos: "exposed",
  infisical: "exposed",
  "agents-file": "exposed",
  // Installation settings such as default-harness (TASK-255); without a
  // terminal a bare `adm settings` only lists them.
  settings: "exposed",
  template: "exposed",
  herdr: "blocked: local machine: it drives Herdr on the caller's machine",
  "external-mcp":
    "blocked: an MCP client must not approve, list or revoke MCP clients; use adm external-mcp from a terminal",
  help: "exposed",
};

/** Global options the server sets itself; a script may not point adm elsewhere. */
const SERVER_OWNED_OPTIONS = [
  "--state-dir",
  "--kubectl",
  "--kubeconfig",
  "--runner-url",
  "--lifecycle-url",
  "--lifecycle-namespace",
  "--lifecycle-token-file",
  "--runtime-status-port",
  "--project-dir",
];

/** Why `adm args` must not run, or undefined when it may. */
export function admRefusal(args: string[]): string | undefined {
  const [command] = args;
  if (command === undefined || command.startsWith("-"))
    return 'name an adm command first, for example adm(["list", "--json"])';
  const rule = Object.hasOwn(ADM_COMMANDS, command)
    ? ADM_COMMANDS[command]
    : undefined;
  if (rule === undefined)
    return `${command} is not an exposed adm command; run adm(["help"]) for the list`;
  if (rule !== "exposed") return `adm ${command} is ${rule}`;
  // Options after `--` belong to the command run in the workspace.
  const end = args.indexOf("--");
  const own = end === -1 ? args : args.slice(0, end);
  for (const argument of own) {
    const option = SERVER_OWNED_OPTIONS.find(
      (name) => argument === name || argument.startsWith(`${name}=`),
    );
    if (option)
      return `${option} is set by the server: the external MCP's adm always uses the cluster it runs in`;
  }
  if (command === "shell" && end === -1)
    return 'adm shell needs a command after -- (there is no TTY for an interactive shell), for example adm(["shell", "NAME", "--", "ls"])';
  if (
    command === "browser" &&
    own.some((a) => a === "--screenshot" || a.startsWith("--screenshot="))
  )
    return "adm browser --screenshot writes the PNG on the external MCP server, where you cannot read it; call screenshot(name, url) instead, which returns the picture";
  return undefined;
}
