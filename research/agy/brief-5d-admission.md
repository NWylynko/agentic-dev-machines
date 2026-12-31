# Ticket ADM-393, piece 5d: the lifecycle decides who may use the Google gateway

An agy workspace never gets a Google token. Its runner sends agy's calls to the gateway in `adm-system` (packages/runner/src/agy-gateway.ts), and the gateway asks the lifecycle whether that Pod may, and for the access token. The gateway's side is written. This piece is the lifecycle's side. The gateway's Deployment, the Pod's token and the network rules are the next piece (5e): don't add them here.

The review is line by line: this is what decides who gets to use the owner's Google login.

## Read first
- docs/areas/access.md, the paragraphs on providers and the agy gateway; docs/areas/agy.md; docs/areas/lifecycle.md
- packages/runner/src/agy-gateway.ts: exactly what it sends to `/v1/agy-gateway/admit`, what it accepts back, and `/v1/recheck` on its control port
- src/lifecycle.rs: `review_runtime_token`, `authorize_runtime_caller`, RUNTIME_IDENTITY_CACHE. src/lifecycle_http.rs: `Access` and how a route declares who may call it. src/provider_auth_routes.rs: `proxy_provider_auth`, `claude_login`. src/claude_login.rs: `tell`, how the lifecycle calls every runner at once.

## What to build
1. **`POST /v1/agy-gateway/admit`**, with a new kind of caller in `Access`: only the gateway's own identity. That is a TokenReview of the bearer with audience `adm-lifecycle` and the exact username `system:serviceaccount:<lifecycle namespace>:adm-agy-gateway`, bound to a Pod. The operator's token, a workspace's token, bot keys and maker keys are refused. And that gateway identity opens no other route: test it on every `pod` route.
2. **The body** is `{"token": "<the workspace Pod's token>", "refusedSha256"?: "<hex>"}`. That token is reviewed with the audience `adm-agy-gateway` and no other, so a Pod's normal ADM token isn't accepted here, and this one isn't accepted anywhere else in the lifecycle. The caches of the two must never answer for each other.
3. **A yes needs all of:** the ServiceAccount `adm-runtime` in the workspace's own namespace; the Pod is that workspace's current one, found with ADM's labels, by UID, and not being deleted; the workspace has harness `agy`, role `coding`, and is running (not stopping, stopped, deleting or failed); this lifecycle holds its lease (`check_lifecycle_fence`). Reuse what `authorize_runtime_caller` does instead of writing it again. Anything else is 403 with a plain message that says nothing about other workspaces.
4. **Then the token:** `POST /v1/agy/access-token` at provider-auth, passing `refusedSha256` on. The answer to the gateway is `{"workspace": id, "accessToken": …, "expires": ms}`. Not signed in is 403 with "ADM is not signed in to Google: run adm login agy". provider-auth away or in its renewal pause is 503. The access token is in no log, no error, no event and no database.
5. **Recheck.** After `adm logout agy`, after a new `adm login agy`, and when an agy workspace is stopped, destroyed or loses its Pod to an update, the lifecycle calls `POST /v1/recheck` on the control port of **every** gateway Pod, by Pod IP, also the ones that are being deleted, because those still finish open calls. Find them by the label `app.kubernetes.io/name=adm-agy-gateway` in the lifecycle's namespace. It runs beside the operation and never delays or fails it. On 503 or no answer it tries again after 1, 2, 5, 10 and 30 seconds, then logs that it gave up. The workspace must already count as not running when the recheck goes out, or the answer would be yes.
6. **In the gateway:** calls that stay open are asked about again every 2 minutes, also without a recheck, so that a lost recheck ends an open call within about 4 minutes. A no ends the call.
7. **`adm create --harness agy`** already asks whether agy is signed in. Leave that.

## Tests
- Rust, tests/lifecycle: each condition in 3 on its own (another harness, a bot, stopped, deleting, another workspace's namespace, a Pod that isn't the current one, a wrong audience, a fence that is lost). Each token kind on the wrong route, both ways round.
- Recheck: sent on logout, stop and destroy, to two gateway Pods of which one is being deleted; a gateway that doesn't answer doesn't delay a destroy.
- The access token: search the lifecycle's log, database and answers to every other route for it.
- Gateway: an open stream ends at the 2-minute question if the lifecycle says no.
- Update tests/lifecycle/contract.txt the way it is meant to be updated.

Update docs/areas/access.md and docs/areas/agy.md. Internal change note changes/ADM-393-5d.md.

