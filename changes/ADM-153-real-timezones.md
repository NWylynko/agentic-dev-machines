fix
A timezone that doesn't exist, such as `Toronto` or `Mars/Base`, is now refused by `adm settings set default-timezone` and `adm create --timezone`, also from bots and Claude. Before, the workspace silently ran in UTC.
If your installation has such a default stored, `adm create` and `adm update-workspace` say so until you set a real one.
