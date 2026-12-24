# What a release window needs, before there are windows (2026-12-24, ADM-305)

ADM will be released in windows, four times a day, and no longer on every merge. This part changes nothing about when a release happens.

- **`scripts/release-pick.mjs`** picks the commit: the newest on main with all six `sha-` images, if anything that ships changed since the last release. Nothing calls it yet. It only reads, so it can be tried anywhere: `GITHUB_REPOSITORY=NWylynko/agentic-dev-machines node scripts/release-pick.mjs` in a full checkout with tags.
- **A commit without images is left for the next window** and named in a warning. Its build may still run, or have failed. An urgent release stops there instead, because it is for exactly that commit.
- **What doesn't ship:** Markdown, `docs/`, `changes/`, `tests/`, `.github/` and the test files in `packages/` and `image/`. An unknown path ships.
- **An urgent release's reason** opens the public notes (`release-notes.mjs --reason`). It is refused at the start, not after the tests, unless it is one plain line. The error doesn't repeat it.
- **Gotcha: the images' `latest` could move back.** Only the GitHub release looked at which commit is newer. An old main run started again, or a `v*` tag, moved the images' `latest` to its own commit. Now one step decides for both.
- **The notes needed no change** to cover a red or skipped window: they start from the last release's tag, and only a release makes a tag. `tests/release-pick.test.mjs` shows it.
