# Implementation notes, one file each

Every pull request that has something to record adds one file here, named after its ticket: `docs/notes/ADM-279.md`. If the ticket has a note already, add a suffix: `ADM-279-search.md`. Two pull requests never add the same file, so notes never conflict.

A note says what changed and why, the gotchas found, and what is still to verify live. Start it with a title, the date and the ticket:

```
# Creates say where the wait for the Pod went (2026-12-24, ADM-100)

Waiting for the Pod is 18 of 19.5 s of a create, and nothing showed why.
```

What is true now goes in the doc of its area, [`docs/areas/`](../areas), or in [`AGENTS.md`](../../AGENTS.md) if every change needs it (its "What goes where" says which); a note is the history behind it, and a later note supersedes an earlier one. To correct a note, edit its own file.

[`docs/implementation-notes.md`](../implementation-notes.md) has the notes from before 2026-12-24. Nothing new goes there. Search both:

```
grep -rn "ADM-100" docs/notes docs/implementation-notes.md
```

The newest notes here: `grep -rhoE --exclude=README.md "^# .*\(20[0-9-]{8}, .*" docs/notes | sort -t'(' -k2 -r | head`.
