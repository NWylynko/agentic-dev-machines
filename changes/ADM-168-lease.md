fix
ADM keeps working when the cluster's Kubernetes API is away for a few seconds, for example while it restarts. Before, one missed answer could leave ADM's lifecycle service refusing all work until it was restarted.
ADM also recovers by itself when the record that says which lifecycle service is in charge (the Lease `adm-lifecycle-owner`) is deleted. Before, every restart was refused until someone repaired it by hand.
