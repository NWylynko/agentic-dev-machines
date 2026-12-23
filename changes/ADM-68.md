feature
`adm stop NAME` shuts a workspace down and frees its CPU, memory and agent slot, keeping its files, repositories, commits and agent history; `adm start NAME` brings it back. A busy agent finishes its turn and active goals first, and `--force` stops it at once. A stop loses running processes, caches, git-ignored files in `/repos` and everything in the workspace's Docker.
Anything that needs a stopped workspace starts it: `adm NAME`, `prompt`, `shell`, `exec`, `port`, `history` and the rest. Bots get `stopAgent` and `startAgent`, and a bot's prompt to a stopped agent is kept and delivered once it is up.
Workspaces created before this release need `adm update-workspace` once before they can be stopped without `--force`.
