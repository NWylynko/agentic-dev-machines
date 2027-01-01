# provider-auth's routes are on hono (2026-12-24, ADM-169)

provider-auth tried four hand-written `handle()` functions in turn and then its own `if`s. It is one hono app now (`provider-auth-authority.ts`), and the agents file, connectors, GitHub and Infisical each give it their `routes`. The owner check runs before all of them. The server that picks the authority for the current lifecycle owner (ADM-195) and the liveness server have nothing to route and stay plain.

**Nothing a caller sees changed.** `packages/runner/test/provider-auth-routes.txt` has 139 requests and their answers, recorded before the move and the same after it: every route, wrong methods, unknown paths, and what a router might tidy up. When an answer is meant to change, record it again (the command is at the top of the test) and read the diff.

**hono's own ways, undone in `http-app.ts`** (`test/http-app.test.mjs`): it answers HEAD with the GET route, matches encoded letters, and refuses a request with no Host header or with `%2e%2e` in its path. Its adapter would also replace the global `Request` and `Response`, which Pi's requests use.

**Who may ask** is still decided in the lifecycle, before it passes a request on (`src/provider_auth_routes.rs`, and every caller in `tests/lifecycle/contract.txt`). provider-auth takes no login itself; a test sends every request with none and with a wrong one.

**Errors:** every error goes through the server's own answer, also one thrown as something else than an `Error`, which hono hands back. hono and its adapter print nothing.

**Fixed on the way:** a request for `//`, which is no URL, ended the provider-auth process. Only something inside the lifecycle's Pod could send one. It is a 404 now, and so is every path that doesn't start with exactly one `/` once its dots are resolved (`/a/..//` is `//`).

**Long polls** (`login/ID/events`): a client that leaves loses no event for the next one. A poll whose sign-in is cancelled gets no answer and stays open until its client leaves, as before.

**Memory:** about 2 MB more (private memory after 1,200 requests, median of 6 starts: 137 MB before, 139 MB after; single starts differ by up to 11 MB).

**New packages:** `hono` 4.13.28 and `@hono/node-server` 2.1.13, both in the lockfile before as development dependencies.
