fix
When an older adm update installs a client the cluster then refuses to update to, adm puts back the client that matches the cluster, so adm destroy works again instead of every command answering "run adm update".
adm update lists the old controller image once instead of once per container.
