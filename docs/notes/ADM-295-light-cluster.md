# The light test cluster runs ADM without Longhorn (2026-12-24, ADM-295)

- **Before,** the parts `workspaces` and `queue` ran on a hostpath CSI driver under Longhorn's name, with Longhorn's objects written by hand (ADM-243). Now they run on k3s's own `local-path`, set up with `--without-longhorn`. That tests a mode people can really use, in place of one that nobody has.
- **What `up.sh` checks on the way:** `adm setup` without the options stops, names them and changes nothing.
- **Two new tests** in `cluster.test.mjs`: what doctor and `adm storage` say, and that work survives a stop, a start and a second setup while the scratch disk doesn't.
- **What only the part `storage` covers now,** on real Longhorn: shared repository bases and the check for room before a create.
- **Releases from before `--without-longhorn`** can't start on light storage. `up.sh` says so, and `longhorn` still works for them.
