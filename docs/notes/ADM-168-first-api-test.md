# The first Rust test against a real Kubernetes API (2026-12-24, ADM-168)

A lifecycle takes its Lease, renews it and hands it over on SIGTERM, and the next one starts at once with the next fencing token. It passes with today's kubectl code, so it holds the Lease's behaviour still while kube-rs replaces kubectl.

- `ApiServer` (`tests/support/api_server.rs`) starts `etcd` on Unix sockets and `kube-apiserver` on a port of its own. The port is reserved by a socket that is bound with `SO_REUSEPORT` and never listens, and the server shares it (`--permit-port-sharing`). So no other process can get the port, also while a test restarts the server.
- `etcd` insists on a host and port in `--advertise-client-urls`. Nobody uses it here.
- The service account key must be `EC PRIVATE KEY` or RSA. The API server reads the public half from the same file, but not from a PKCS#8 file.
- Every test has its own API server, `etcd`, port and folder, because nextest runs each test in its own process, side by side. That costs about 3 s and 300 MB per test while it runs. The programs end with the test, also when it fails, and the kernel kills them when the test itself is killed (`ends_with_test`).
- Eight of these tests at once took about 13 s each on 4 cores, and one alone 8 s, of which 5 s is waiting for a renewal.
