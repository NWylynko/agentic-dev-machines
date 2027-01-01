# What the lifecycle reads for a request, on kube-rs (2026-12-25, ADM-168)

The third path off kubectl: the Pods of `adm list`, their CPU and RAM, the TokenReview of a runtime's token, whose Pod it is, whether a lease holder's Pod still exists, and the Pod addresses for messages and the Claude login.

- **A 400 that should have been a 503.** Only the TokenReview marked its failure as "Kubernetes unavailable". When the Pod list after it failed, the caller got 400 `INVALID_REQUEST`, and a runner takes any 4xx for a rejection, so a short API outage while a workspace moved could stop its new Pod. Now the mark is made in one place, `cluster::ask`, for every call.
- **One connection for all of the lifecycle's threads**, driven by a thread of its own, since routes block. Starting a process per request was most of what a check cost. The Lease keeps its own connection, so nothing here can hold a renewal back.
- **A time limit per call**: 5 s for a read of a list, as before, and 10 s for the rest, which had none.
- **The Lease is checked before and after each call**, as with every kubectl the lifecycle runs. The TokenReview is a POST, but it changes nothing in the cluster, so the rule for writes on a clean stop doesn't start here.
- The CPU and RAM come from metrics-server, which has no Rust types here, so they stay untyped JSON.
- `workspaces::kubectl_bounded` and `kubectl_for_list` stay for what hasn't moved.

`tests/kubernetes.rs` runs a lifecycle against a real API server with real tokens bound to real Pods. The older tests keep their fake kubectl: the small API beside it turns these requests into its commands.
