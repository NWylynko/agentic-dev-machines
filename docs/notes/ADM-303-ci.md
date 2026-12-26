# CI reads its image from .dev-image (2026-12-24, ADM-303)

`verify`'s image was a line in `build.yml`. It is now the one line of `.dev-image`, with the same digest as before. New workspaces will start from the same file in a later pull request.

- **Why a file:** the image is then part of the Git tree. Déjà vu keeps results by tree, so the same code will also mean the same image. With Déjà vu on, the workflow comes from the trial merge but the code from the branch, so an image named in `build.yml` could be another one than the branch's.
- **`plan` reads it from the commit that `verify` checks out:** the trial merge, or with `useDejavu` the branch's own commit (`HEAD^2`). A branch from before this file then has to merge main, and `plan` says so.
- **Anything but one line with our repository and a whole digest fails `plan`.** The error doesn't quote the file, since a pull request can write anything into it.
- **`DEV_IMAGE`** reaches only the steps with `dejavu` of `npm run ci`; `scripts/dejavu` compares it with the file (`ADM-303-dejavu.md`).
