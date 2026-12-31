# Ticket ADM-393, piece 5c: the runner's local end of agy's sign-in

An agy workspace never gets a Google token. `agy` there holds a made-up login. Its Google calls go to a proxy in the workspace's own runner, on localhost. The runner passes them to a gateway in `adm-system` with the Pod's own identity, and the gateway adds the real access token and calls Google. The gateway program is written (branch origin/agent/adm-393-5b-gateway: read packages/runner/src/agy-gateway.ts for its interface and refusals). Its Deployment and address come in a later piece. This piece is the local end, in the runner.

You are on a branch made from piece 4 (agy-agent.ts with the MCP proxy). Read docs/areas/agy.md first, then packages/runner/src/agy-agent.ts (`spawnProcess`, `startBackground`, `shutdown`) and agy-mcp-proxy.ts for how a loopback server belongs to an AgySession. How the runner reads its Pod token today: look for how packages/runner/src fetches `/v1/runtime/...` from the lifecycle.

## What to build: packages/runner/src/agy-google-proxy.ts
1. **An HTTP proxy on 127.0.0.1, any free port,** owned by AgySession, started before agy and stopped with it. It speaks CONNECT only; everything else is refused.
2. **Two hosts are intercepted:** `daily-cloudcode-pa.googleapis.com:443` and `www.googleapis.com:443`. For these it answers CONNECT, ends the TLS itself with a certificate for that name, and passes each request to the gateway as `METHOD {gateway-url}/google/HOST/RAW-PATH-AND-QUERY` with `Authorization: Bearer <the Pod's gateway token>`, read from its file for each call because it rotates. It leaves out the caller's Authorization, cookie, host and hop-by-hop headers. It doesn't judge paths: the gateway does, because an agent can get around anything in its own Pod.
3. **Every other host and port is tunnelled untouched,** byte for byte, because the commands agy starts (git, cargo, npm) inherit the proxy. No certificate of ours is ever shown for those. A refused or failed connection gives 502 at once.
   Except these, which are refused without connecting: `play.googleapis.com` (agy's telemetry).
4. **Certificates:** a CA and one leaf for the two names, made when the proxy starts, with the image's `openssl` command (it is in the image; add no dependency). The CA's key and the leaf's key stay out of agy's reach as far as possible: directory 0700 in the runner's own state, deleted once loaded into memory, never logged. The CA is limited to the two names with name constraints, valid for 30 days; a runner that runs longer renews it before that and restarts agy when idle. The file for agy holds the system's certificates followed by our CA.
5. **agy's environment** gets `HTTPS_PROXY` and `https_proxy` (the proxy), `NO_PROXY` and `no_proxy` with localhost, 127.0.0.1, ::1 and the cluster's own names (`.svc`, `.cluster.local`), `SSL_CERT_FILE` (the combined file), `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=true`. Only agy's process gets these, not the runner's own.
6. **The made-up login file**, written before each start: `$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified`, mode 0600, `{"token":{"access_token":"adm-placeholder","token_type":"Bearer","refresh_token":"adm-placeholder","expiry":"<ten years from now>"},"auth_method":"<as below>","unified":true,"id_token_email":"agy@adm.invalid"}`, and an empty `antigravity-oauth-token-unified-session` beside it. `auth_method`: find the accepted value with `agy --help` or by trying values in an empty HOME against the fake Google below; don't look at this machine's own login file. If a file is there that isn't ours, replace it: a workspace's HOME never holds a real login.
7. **On and off:** all of this is on only when `ADM_AGY_GATEWAY_URL` and `ADM_AGY_GATEWAY_TOKEN_FILE` are set. The later piece sets them in the Pod. Without them agy starts as it does now.
8. **Errors in plain words.** When the gateway answers `AGY_NOT_ADMITTED` or can't be reached, the turn's error in `adm status` and `adm history` should say so ("ADM is not signed in to Google: run adm login agy", "ADM's Google gateway can't be reached") and not only agy's own text. Keep it small: the proxy remembers its last refusal and AgySession adds it when a turn fails.
9. **Streaming:** bytes pass as they arrive, both ways, with back-pressure. If agy drops a call, the call to the gateway ends too, and the other way round. Nothing is repeated here.

## Tested facts about agy 1.6.6
- It follows HTTPS_PROXY and trusts an added CA through SSL_CERT_FILE. It accepts a made-up access token with a far expiry and sends it as the Bearer.
- It calls `play.googleapis.com`, `aicode.googleapis.com` and `lh3.googleusercontent.com` too, and works when they are refused.

## Tests (packages/runner/test/agy-google-proxy.test.mjs)
With a fake gateway and the existing fake-agy where agy is needed:
- A call to an intercepted host arrives at the gateway with the raw path and query, the Pod's token, and without `adm-placeholder`. The token file changing between two calls is followed.
- Streaming, and a drop on either side.
- A tunnelled host sees its own TLS: a local TLS server with its own certificate gets the client's bytes, and the client sees that server's certificate, not ours.
- **A real `git ls-remote https://github.com/NWylynko/agentic-dev-machines` with agy's environment works.** It needs the network, so run it by hand and put the result in the summary, not in the suite.
- The leaf doesn't validate for another name, and our CA can't sign for one (name constraints).
- After start, no private key is on disk. The Pod's gateway token is in no log, no error, not in agy's environment, and in no file we write.
- The real `agy -p` against your fake gateway in an empty HOME, by hand: how far it gets with the made-up login. Use only the fake gateway, never real Google, and never this machine's login.

Update docs/areas/agy.md. No user can use this yet, so an internal change note, changes/ADM-393-5c.md, as in the earlier pieces.

