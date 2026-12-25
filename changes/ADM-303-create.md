feature
A repository can name the image its agents start from, in a one-line `.dev-image` file, so they match its CI. Allow it once with `adm repos dev-image OWNER/REPO IMAGE`; then `adm create --repo` and bots use it without `--image`.
If that image can't be read or found, nothing is created and ADM says why. Repositories without the file work as before.
