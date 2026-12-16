feature
adm resize NAME --memory Q --cpu Q changes a running workspace's limits in place, without replacing its Pod or touching its scratch disk; adm status shows the size.
A create or resize asking for more memory or CPU than any node can hold is refused, naming the largest node; one that overcommits a node gets a warning.
Workspaces created before this release need adm update-workspace once (which resets their scratch disk and Docker data) before adm resize works on them.
