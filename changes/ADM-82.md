change
`adm create`, `destroy`, `prompt`, `abort`, `start`, `stop` and `reconnect` now print one short line. A script that reads their JSON has to pass `--json`, which prints what they printed before. `adm list --json` leaves out each agent's first task, and command help no longer repeats the connection options.
`adm prompt --model PROVIDER/MODEL_ID` picks a Pi agent's model, `adm exec` runs in the workspace's own directory, `adm doctor` names workspaces that aren't running, and `adm --version` names the release.
