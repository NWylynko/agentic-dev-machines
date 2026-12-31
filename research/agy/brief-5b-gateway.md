# Ticket ADM-393, piece 5b: the gateway that adds the Google login to an agy workspace's calls

ADM will run Google's `agy` as a third harness. An agy workspace never gets a Google token: `agy` there holds a made-up one, its calls go to the workspace's runner, and the runner passes them to this gateway in `adm-system`, which checks who is calling, adds the real access token and calls Google. This piece is only the gateway program and its tests. Its Deployment, service account, network rules and the lifecycle's side come later: don't write or propose any of them, and give it no rights.

The review of this one is line by line, because everything an agent sends to Google passes through it. Small and plain beats clever. The agent in the workspace is untrusted: it can send this gateway anything.

## Read first
- packages/runner/src/provider-auth-main.ts and how scripts/build-release.mjs bundles it: do the same for `packages/runner/src/agy-gateway-main.ts`, with the logic in `packages/runner/src/agy-gateway.ts`. Copy the bundle into the `adm-control` image beside provider-auth.mjs.
- packages/runner/package.json and the existing HTTP helpers in packages/runner/src. Use node:http and node:https; add no dependency.

## What it does
The runner sends `METHOD /google/HOST/PATH?QUERY` with `Authorization: Bearer <the Pod's token>`. For example `POST /google/daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse`.

1. **Allowlist, exact match of method, host and path, checked before anything else:**
   - POST `daily-cloudcode-pa.googleapis.com` `/v1internal:` + one of `loadCodeAssist`, `fetchAdminControls`, `fetchUserInfo`, `retrieveUserQuotaSummary`, `fetchAvailableModels`, `listExperiments`, `streamGenerateContent`, `generateContent`
   - GET `www.googleapis.com` `/oauth2/v2/userinfo`
   Match the raw path: no decoding, no normalising. Anything else is 403 `AGY_CALL_REFUSED`, naming host and path without the query. The only query allowed is `alt=sse` on streamGenerateContent, and `alt=json` on any; other queries are refused, so that no key or token can be passed there.
2. **Admission.** It asks the lifecycle: `POST {lifecycle-url}/v1/agy-gateway/admit` with the gateway's own token (read from `--identity-token-file` each time) as Bearer, and body `{"token": "<the Pod's token>"}`. 200 is `{"workspace": id, "accessToken": string, "expires": ms}`. 401 and 403 mean no, and the caller gets 403 `AGY_NOT_ADMITTED` with the lifecycle's message. A lifecycle that can't be reached means 503, never yes. A yes is remembered for 2 minutes, keyed by a SHA-256 of the Pod's token, and never longer than the access token has left minus 1 minute. A no isn't remembered. Calls that arrive together with the same token share one question.
3. **`POST /v1/recheck`**, without a token: it forgets every remembered yes and asks again for each call that is still open; a no ends that call at once, on both sides. The lifecycle will call it when someone signs out or destroys a workspace. It gives nothing away and allows nothing, so it needs no login, but calls arriving together run one recheck, and one more at most waits.
4. **The call to Google.** To `https://HOST:443` with certificate checks on. The gateway sets Host and Authorization. From the caller it passes on only: content-type, content-encoding, accept, accept-encoding, user-agent, x-goog-api-client, x-goog-request-params, and content-length. Every other header is dropped, so also x-goog-api-key, x-goog-user-project and cookie. Redirects aren't followed: a 3xx becomes 502. From Google's answer it drops set-cookie and hop-by-hop headers and passes on the rest with the status.
5. **Streaming.** Bytes go through as they arrive, in both directions, with back-pressure. If the caller goes away, the call to Google ends too, and the other way round.
6. **A 401 from Google,** with nothing sent back to the caller yet: forget the yes, ask the lifecycle again, and repeat the call once. This means the request body is kept until Google's status arrives. No other failure is ever repeated.
7. **Limits, as constants:** request body 32 MiB (413), 16 open calls per workspace (429), 10 s to connect, 10 minutes without a byte from Google.
8. **Stopping.** On SIGTERM it takes no new calls (503, and its readiness turns false), lets open ones finish for up to 25 minutes, then ends them. A second signal ends at once.
9. **Health** on a separate `--probe-port`: `/health` for alive, `/ready` for taking calls. The main port is `--port`.
10. **Logging.** One JSON line per call: workspace, method, host, path, status, milliseconds, bytes each way. Never a header, body, query, token or a hash of one, also not inside an error's cause.

## Tests (packages/runner/test/agy-gateway.test.mjs)
A fake lifecycle and a fake Google, both local servers; the program gets their addresses through constructor options, not through a flag or an environment variable that could redirect a real gateway's calls. Cover each point above, and these on purpose:
- Refused: another host, another path on an allowed host, wrong method, `%3A` for `:`, `/../`, a double slash, an absolute-form request line, a CONNECT, a query with `key=` or `access_token=`, a userinfo host such as `www.googleapis.com@evil.example`. For each: nothing reached the fake Google.
- The Pod's token never reaches Google, and the access token never reaches the caller, the log, or an error, including when Google echoes the request's headers in an error body: say in the summary what you do about that case.
- Stream: the caller has the first event before Google sent the second; the caller leaving ends Google's side.
- 401 once: repeated with the new token. 401 after the first byte, 500, and a dropped connection: not repeated.
- Recheck with a no: the open stream ends, and the next call is refused.
- Two workspaces: one's limit doesn't block the other.

Write docs/areas/access.md's paragraph on it in a few lines. No change note, because nobody can use it yet: check what AGENTS.md asks for in that case, and if a note is required, add changes/ADM-393-5b.md in the way the earlier pieces did.

