You are working in a clone of agentic-dev-machines (ADM), in the current directory. Nobody can answer questions, so decide yourself and finish.

# Ticket ADM-344: a Claude agent starts on a first task that begins with a dash

`adm create NAME --harness claude --prompt="- fix the bug"` makes an agent whose Claude Code exits at once with `error: unknown option '- fix the bug…'`. A bullet list as the first message is enough to cause it.

Cause: the shell script `image/adm-claude` passes the task as the last argument of `claude` (search for `$state/task`), so Claude Code reads a task that starts with `-` as an option. The same text sent later with `adm prompt` works.

A `--` before the task got past the error in a quick try. Check that it works in the way this script really starts Claude.

Done when:
1. A test starts an agent with a task that begins with `-`, and one with a task that begins with `--`, and Claude gets each text unchanged.
2. A task without a dash still arrives unchanged.

# How to work
- Read `AGENTS.md` first. It is short.
- The tests for this script are in `image/claude-agent.test.mjs`. They run the real script, Claude Code and tmux against a fake model API, so no login is needed. This takes about 15 seconds:
  `node scripts/pinned-claude.mjs node --test image/claude-agent.test.mjs`
- Write the test first and see it fail for the right reason. Then make the fix, and see all tests in that file pass.
- Keep the change small. Don't weaken or remove an existing test.
- Add the change note that the repository asks for (`changes/README.md` says how).
- Put `timeout 300` in front of every command that could take long. Don't search outside this directory.
- You have 30 minutes in total.

# At the end
Commit everything on the current branch, in one commit whose message starts with `ADM-344: `. Don't push, don't open a pull request, and don't change any ticket. Then write in a few lines what you changed, which tests you ran with their results, and anything you couldn't check.
