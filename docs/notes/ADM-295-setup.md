# `adm setup` can install without Longhorn (2026-12-24, ADM-295)

Fourth of six parts, and the first that anyone can use.

- **The choice is recorded in the two StorageClasses.** `adm-replicated` and `adm-scratch` become copies of the classes picked in setup. Everything else keeps using those names, and no new setting can disagree with the cluster.
- **Longhorn is absent only when the cluster says so twice:** no `longhorn-default-setting` and no CSI driver. With one of the two, or a read that fails, setup stops. An installation on Longhorn can't be moved off it, even when Longhorn is gone.
- **Setup never guesses.** Without a terminal and without the options it stops, names them and changes nothing. In a terminal it says what is lost before it asks.
- **The copies differ from their originals in two ways:** a volume goes with its claim, because a kept one would leave a scratch disk behind at every Pod start, and it is made where the Pod starts.
- **node-local storage** is accepted once, for ADM's own state and all workspaces. The copy carries that, so `adm create` needs no option for it.
- **On a cluster with Longhorn** setup changes exactly what it did. `tests/setup-longhorn-writes.txt` was recorded with the binary from before ADM-295.
- **Not chosen:** a third StorageClass for shared bases without Longhorn (each workspace clones instead), and using the picked classes under their own names (every place that names ADM's classes would need to ask).
