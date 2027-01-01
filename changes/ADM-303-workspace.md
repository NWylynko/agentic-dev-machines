feature
A coding workspace now knows which image it was started from (`DEV_IMAGE`), so a project's scripts can tell whether it matches CI's.
Workspaces that are already running keep running. `adm update-workspace NAME` gives one the variable.
