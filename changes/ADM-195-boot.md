fix
A Claude Code agent whose workspace restarted while ADM's login service was briefly away now starts by itself once that service is back, and carries on the turn that was cut off. Before, it stayed down until someone ran `adm NAME`.
When the login service itself fails a request, `adm` shows its reason instead of "provider authentication authority is unavailable".
