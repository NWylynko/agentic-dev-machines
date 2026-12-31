# Ticket ADM-383, first part only: an update keeps a workspace's own time zone

`adm update-workspace` replaces a workspace's time zone with the installation's `default-timezone`. A bot made with `--timezone America/Toronto` then runs its daily loop at the wrong hour.

**Decided:** an update never changes a zone the workspace already has. If it has one, it keeps it, whether somebody chose it or a default filled it in. A workspace with no zone at all still gets the default at its next update, as today. A changed `default-timezone` applies to new workspaces only.

**Not in this change:** a command that sets the zone of an existing workspace, and repairing the bots that lost theirs. Add no new option.

## Where (read at an older commit, so check)
- src/update.rs, `upgrade_selected`: always sends `timezone: None`.
- src/installation_defaults.rs, `apply_to_request`: treats an update like a create and fills in the default.
- src/workspaces.rs, near `if let Some(timezone) = timezone { self.timezone = Some(...) }` (about line 3385): overwrites the zone.
- src/update_check.rs, `check`: must say the same as the update does. A check must not announce a change of zone that no longer happens, and a workspace whose only difference is the zone must not count as behind.

An update request that names a zone itself (tests/lifecycle.rs, near "An update carries the client's timezone to a workspace made before it") keeps working as it does.

## Tests
- In tests/lifecycle.rs: a bot created with America/Toronto keeps it after an image update while the default is Etc/UTC and after the default changed to another zone; a workspace without a zone gets the default at its update; the resumed update (same operation ID after a restart of the lifecycle) gives the same result.
- The new test must fail before the change: show how.

## Docs
- The description of `default-timezone` in src/settings.rs ("Existing workspaces keep theirs until adm update-workspace"), docs/operations.md (about lines 39 and 559) and the comments in src/installation_defaults.rs say what an update does: correct them.
- Change note changes/ADM-383.md, kind fix, one or two sentences for the person who uses ADM.
