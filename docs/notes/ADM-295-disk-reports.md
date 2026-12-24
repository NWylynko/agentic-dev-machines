# The disk reports say when they need Longhorn (2026-12-24, ADM-295)

Second of six parts of ADM without Longhorn. `adm setup` still requires it, so no installation shows any of this yet.

- `adm storage` refuses and names what to use instead. `adm doctor`'s Disk section, `adm status NAME` and `adm images list` say that the size needs Longhorn, and show the rest as usual. `--json` has `diskUnavailable: "needs Longhorn"` there.
- `adm images prune` still empties the cache, but can't say how much it freed: `freedBytes` is null.
- **Time:** doctor asks beside its first Longhorn read, so it is no slower. `adm storage`, `adm status NAME` and `adm images` each make one more read, before the others.
