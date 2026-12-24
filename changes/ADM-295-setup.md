feature
ADM can be installed on a cluster without Longhorn: `adm setup` asks which storage to use instead, or takes `--without-longhorn`.
It then has no disk reports, no check for room and no shared repository copies, and nothing may limit a scratch disk. The list is in deploy/storage.md.
