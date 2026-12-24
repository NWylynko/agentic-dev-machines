# A real Kubernetes API in adm-dev, for the Rust tests (2026-12-24, ADM-168)

The lifecycle and failover will talk to Kubernetes through kube-rs instead of kubectl. A fake kubectl can't test that, so each moved path gets tests against a real API server. `verify` runs in a published `adm-dev`, so the programs come first, in their own pull request. The first test comes with the new image digest.

- `kube-apiserver` 1.36.5 and `etcd` 3.6.8 are pinned by checksum for amd64 and arm64, about 115 MB together, only in `adm-dev`. `tests/ci.test.mjs` fails when the API server's version isn't the one of the cluster tests' k3s. etcd is the version that Kubernetes 1.36.5 names in its `build/dependencies.yaml`.
- The image smoke starts both as user 1000 with no network and creates a Namespace.
- There is no kubelet, scheduler or controller manager. A test writes a Pod's status itself, and a deleted Namespace stays `Terminating`.
- In a container without a network, `kube-apiserver` finds no address to advertise and exits, so the smoke gives it one with `--advertise-address`.
