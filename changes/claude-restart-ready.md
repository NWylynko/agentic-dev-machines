fix
A prompt that starts a stopped Claude Code agent no longer fails now and then with "Claude changed its session record". ADM waits until the new Claude is really up. Workspaces need `adm update-workspace` once for this.
