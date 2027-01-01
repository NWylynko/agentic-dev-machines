# A timezone that doesn't exist is refused (2026-12-26, ADM-153)

Only the spelling of a zone was checked, so `adm settings set default-timezone Mars/Base` was accepted and the next workspace ran in UTC under the name "Mars".

- **The list is `src/timezones.txt`,** 597 names, 9 KB, compiled into `adm`. No new dependency. It is Debian bookworm's tzdata 2026f, which the workspace images have, aliases included. `tzdata.zi` in the same package gives the same names. Left out: `Factory` (it means "not set"), `posixrules`, `localtime`, and the copies under `posix/` and `right/`.
- **Not the machine's own zones:** a Mac, a Linux laptop and the lifecycle container can have different ones, or none.
- **The images must have every name on it:** the smoke test of `adm-code`, `adm-bot` and `adm-dev` reads each zone file. It doesn't fail when tzdata gets a new zone; until somebody adds it to the list, that zone is refused. A custom image on another base isn't checked.
- **Capital letters count,** because the zone is a file name in the image.
- **A made-up default from before:** the lifecycle starts, `adm settings` lists it, `adm update` works. A create without `--timezone`, and `adm update-workspace`, which also applies the default, are refused with the command that fixes it. Leaving the zone out instead would give UTC without anyone noticing, the bug itself.
- **An installation still on the old `ADM_DEFAULT_TIMEZONE`** with a made-up value: `adm update` reports that it wasn't moved, and goes on.
- **`adm manifest`** without `--timezone` skips a made-up `TZ` of the machine and takes the zone of `/etc/localtime`, as it did for a misspelled one.
