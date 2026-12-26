# Déjà vu only in the image the code names (2026-12-24, ADM-303)

Déjà vu keeps results by Git tree and doesn't compare images, so a pass in one build of `adm-dev` counted in another. `scripts/dejavu` (copied from deja-vu at bd4f5c5) now uses it only where `DEV_IMAGE` has the digest that `.dev-image` names. Elsewhere, also with no `DEV_IMAGE`, the plain command runs: nothing is left out and nothing recorded.

- **`workspaces`, `queue`, `storage`, `images` and `repositories`** run on GitHub's machine, never in that image. `scripts/run-suites.mjs` gives exactly these `--outside-dev-image`. Without it they would leave no verdict, so no release run would count them as run in full. A suite must have it always or never, or results from inside and outside would mix under one name.
- **Nothing is made again on another build** (with ADM-332): `scripts/run-suites.mjs` makes `target/debug/adm` and `node_modules/` again only for results that will be recorded, so it compares the two digests too, by the same rule as `scripts/dejavu`. The rule is there twice because `scripts/dejavu` is a copy; `tests/dejavu.test.mjs` checks both together.
- **The workflows' `NWylynko/deja-vu` commit moved along,** because one commit is used everywhere. The `dejavu` they install is still 0.3.0.
