fix
When a new controller doesn't start, adm update and adm setup put the previous release back and say why, so agents keep running. If the new controller may have opened ADM's database it stays, because an older release could lose data in it.
