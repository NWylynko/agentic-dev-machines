fix
adm port no longer stops when one connection fails: a request to a port nothing listens on (a dev server restarting) fails on its own, and the next request is served by the same adm port.
adm port reconnects by itself when the connection to the workspace drops, keeping the same local port and LAN URLs, and stops only when the workspace is deleted.
