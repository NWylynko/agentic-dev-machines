feature
adm create --effort LEVEL sets a Claude Code agent's effort level (low, medium, high, xhigh, max), shown by adm status and adm inspect; bots' createAgent takes effort too.
adm settings set default-claude-effort LEVEL sets the level for Claude agents created without one (medium unless set). Change it within a session with Claude's /effort.
