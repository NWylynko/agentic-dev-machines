# Longhorn's disks on kube-rs (2026-12-25, ADM-168)

The fifth path off kubectl, and the last reads that the lifecycle shares with the CLI: whether ADM runs with Longhorn, how full its machines are, what each workspace's volumes hold, and why a volume has no place (`src/longhorn_storage.rs`).

- **Any doubt still counts as Longhorn.** A StorageClass without a provisioner decodes to an empty one, which isn't Longhorn's name either. It is taken for a doubt, or the check of the disks would turn itself off.
- **Longhorn's version is written down** (`v1beta2`), where kubectl asked the cluster. A Longhorn that no longer serves it makes these reads fail; a create then says so and stops, and never skips the check.
- The CLI keeps kubectl: `adm doctor`, `adm storage`, `adm setup` and `adm update` run on a person's machine.
- Every read has a time limit now, 5 s in a list and 10 s elsewhere. In a create, the disks and volumes had none.
