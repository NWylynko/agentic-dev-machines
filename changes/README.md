# Change notes

Every pull request that changes shipped code adds one file here, `changes/<id>.md`, named after its ticket (`TASK-267.md`) or a short slug. Two pull requests never edit the same file, so notes never conflict.

The first line is the kind:

| Kind       | Release notes heading           |
| ---------- | ------------------------------- |
| `feature`  | New                             |
| `fix`      | Fixed                           |
| `change`   | Changed                         |
| `removed`  | Removed                         |
| `internal` | left out (refactors, tests, CI) |

Then one to three plain lines on what a user sees, not how it was built:

```
fix
adm list no longer hangs when a node is down.
```

Each release's notes are the notes added since the previous release tag, grouped by kind (`node scripts/release-notes.mjs --tag NAME`). The full changelog of every release, newest first, is `--all`. Never delete or rename a note: the changelog is rendered from them.

A pull request check (`--check BASE --shipped PATHS`) fails when shipped code changes and no note is added. This README is not a note.
