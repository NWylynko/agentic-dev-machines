# A coding workspace knows its image from `DEV_IMAGE` (2026-12-24, ADM-303)

`manifest` in `src/workspaces.rs` sets `DEV_IMAGE` on the `dev` container to the image the lifecycle recorded, beside the container's own `image`, so the two change together. Bots have none.

**A running workspace isn't restarted for it.** Neither a new lifecycle nor `adm update` applies a workspace's manifest again. After the release that adds the variable, `adm update-workspace` finds each running coding workspace not current once, and replaces it.

**Only an image recorded by digest can match a repo's `.dev-image`.** A workspace recorded by tag has the tag in `DEV_IMAGE`. `adm update-workspace` also leaves such a workspace alone while its Pod runs the build that `latest` names, so it can keep the tag.
