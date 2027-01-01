# The runner's server is on hono, its workspace routes not yet (2026-12-24, ADM-169)

`main.ts` had one request handler of 1,330 lines. What every request passes through is now a hono app: stopping, browser origins, `/health` and `/ready`, serving, the two open routes, the work count, authorization, and the list of workspaces. All other routes are still in the old handler (`workspaceRoute`), which the app calls last. They move next.

**The order is the access rule.** A route above the `app.use` that authorizes is open to whoever reaches the Pod. Those are `/health`, `/ready`, `runtime-status` and `claude-login`, as before.

**Nothing a caller sees changed**, except that a request for `//`, which is no URL, is an unknown endpoint and no longer a 500. `packages/runner/test/runner-routes.txt` has 138 requests and their answers, recorded before the move. Of an answer that is no error it keeps only the names in it: the values are other tests' job. Another test sends each request with no token and with wrong ones.

**A route that streams** writes to Node's response itself and returns `RESPONSE_ALREADY_SENT`. An error after that ends the stream, as before.
