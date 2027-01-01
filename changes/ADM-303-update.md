feature
`adm update-workspace` moves an agent to the image its repository names in `.dev-image`, if it runs an earlier build of that image. It never goes back to an older one by itself; `--image` does that.
