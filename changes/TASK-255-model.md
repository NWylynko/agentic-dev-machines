fix
A Claude Code agent no longer gets the Pi default model: each harness has its own default, set with adm settings set default-model-pi or default-model-claude, and adm setup no longer asks for one (an installed default moves to default-model-pi on adm update).
Creating an agent, or setting a default, with a model its harness can't run now fails with a clear error from the CLI, the external MCP and bots' createAgent. Claude models are shown one way, claude/ID, whether given as sonnet, claude-opus-5-5 or anthropic/claude-opus-5-5.
adm status and adm doctor warn about a Claude agent that already carries a model Claude can't run, and say how to fix it.
