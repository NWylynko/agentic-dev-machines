fix
Without Longhorn, a workspace whose node is down keeps saying which node it waits for, also after 5 minutes, when it used to say "multiple Pods match". adm prompt and adm history say it too.
adm destroy finishes while that node is away.
