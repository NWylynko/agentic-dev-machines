# A new lifecycle waits for the Lease in its process (2026-12-24, ADM-168)

A crashed lifecycle leaves its Lease held for 15 s. The next one used to exit when it found that, and the Pod's restarts were the wait. On #171's cluster tests the takeover took 13.0 s in one run and 36.7 s in the other: the kubelet waits 10, 20, then 40 s before it starts an exited container again, however soon the Lease is free. Now the process stays and asks every second.

- **Nothing is opened while it waits.** The fencing token in the database is read only once the Lease is free, just before the write that takes it, and that write carries the resourceVersion. Whether there is a database at all is a look at the file's name.
- **A `startupProbe`, not a listener that answers early.** With the port closed, the Pod isn't ready and no client can mistake a waiting lifecycle for the owner. The startupProbe holds the liveness probe off for up to 60 s. A second route or a `/health` with a third meaning would have had to be taught to provider-auth, external-mcp and the CLI. It asks every second, so a new lifecycle is also ready sooner: the readiness probe alone asks every 10 s.
- After 60 s the kubelet restarts the container and it waits again. That takes two living lifecycles, which the Deployment doesn't make.
- **An outage of the API server while it waits** is waited out too. One at the start still ends the process, so a wrong address or missing permission shows at once.
- Two that wait at once: one write wins, the other conflicts and waits again.
