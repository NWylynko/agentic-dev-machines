fix
A Claude bot that restarts on a busy machine no longer stays idle with the message it was working on. A prompt sent with `--clear` is no longer refused as "working on a turn" while Claude is still clearing. Run `adm update-workspace` on running agents and bots once to get this.
