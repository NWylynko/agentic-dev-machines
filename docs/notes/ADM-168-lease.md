# The lifecycle's Lease on kube-rs (2026-12-24, ADM-168)

The first path off kubectl. ADM keeps its own Lease logic, because no library's leader election has what ADM needs: a fencing token that is checked on every store write, and that never goes down.

**Two bugs in the kubectl version,** each with a test on a real API server that fails on it:

- One failed renewal was final. The API server's restart takes 2 to 4 s, and a renewal that fell into it left a lifecycle that answered 503 to everything.
- After a deleted Lease each new lifecycle started again at token 1. The database had seen a higher one, so it refused every write.

**What was chosen**

- A conflict says nothing by itself: it may be the lifecycle's own write, which was applied after its request was given up. So each try reads the Lease again and goes on while the holder and the token are still its own.
- The 12 s run from the start of the renewal that was answered, not from its answer. A write that hung for 3 s is 3 s old.
- A missing Lease with a token in the database: the old owner notices within 5 s and must stop within 12 s, so 15 s is enough. The liveness probe allows about 30 s. A new installation, with no token, doesn't wait.
- Freeing the Lease on a clean stop is still done by `adm __release-lease`, after the exec has ended every thread and the kubectls are killed. The only write through kube-rs so far is the Lease's own, and it carries a resourceVersion. A lifecycle write that moves to kube-rs later has no such guard, and must be over, or never sent, before the Lease is free.
- kube-rs speaks HTTP/1 here, so a request that times out takes its connection with it and the next try gets a new one. Over HTTP/2 every retry could share one dead connection when the API server's node is lost: don't turn it on without a test for that.
- kube-rs reads `HTTPS_PROXY`, which kubectl did too. It is switched off, since the API server is in the cluster, and so are kube-rs's own retries.

**The tests** run against `kube-apiserver` where they are about the Lease. An API server costs about 3 s of CPU, and more than 100 other tests start a lifecycle, so those get a small server that knows one Lease.
