# `adm update-workspace` follows the repository's image, never backwards (2026-12-24, ADM-303)

`answer_update` in `src/dev_images.rs`; the client asks it for each selected workspace that has a repository (`pick_role_images` in `src/update.rs`).

**Which workspaces:** those that run a build from the allowed image repository. One on the stock image or on another custom image keeps following that, with a warning. The named image moves about once a week, so it is often older than the release: a stock workspace would then be left alone at every update.

**Never backwards:** an older image has an older agent runtime, which may not read what a newer one wrote. The date of the ADM release an image is built on decides, then the image's own build date. If either is missing, or the running build is gone from its registry, the workspace is left alone, ADM's own containers included. `--image` is the deliberate way back.

**The digest is recorded.** A workspace recorded by tag is replaced once even if it already runs the named build, because its `DEV_IMAGE` can't say which build it is.
