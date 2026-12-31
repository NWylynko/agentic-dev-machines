# Ticket ADM-393, piece 5a: `adm login agy`, with the login kept in provider-auth

ADM will run Google's `agy` (Antigravity CLI) as a third harness beside Pi and Claude Code. An agy workspace never gets a Google token. A gateway in `adm-system` (written separately) adds the access token to its calls. This piece is only the place that keeps the login: provider-auth, a container in the lifecycle's Pod. Nothing calls the new route yet.

The review of this one is line by line, because it handles the owner's Google login. Small and plain beats clever.

## Read first
- docs/areas/access.md, the paragraph on providers
- packages/runner/src/provider-auth-authority.ts: `registerClaudeCodeProvider`, `refreshProviderCredential`, `scheduleProviderCredentialRefresh`, `claudePodCredentials` and its route. Do agy the same way.
- src/provider_auth_routes.rs: `model_login` and how it refuses the `claude` provider
- packages/runner/test/claude-login.test.mjs and claude-login-refresh.test.mjs, for the test style and helpers
- image/Dockerfile: stages `agy-build`, `code-tools` and `adm-control`; tests/image-layers.test.mjs

## What to build
1. **A provider `agy`** (name "Google Antigravity"), registered like `claude` and with no models. It is stored by the same credential store, so logout, the owner fence, the scheduled renewal, `login_expired` and `adm login` without a name work as they do for the others.
2. **Login** runs the unmodified `agy login --no-browser` in a new, empty HOME of mode 0700, without a terminal: stdin and stdout are pipes. It prints a sign-in URL and reads the code from stdin. Pass the URL on through the login operation's `notify`, ask for the code through its `prompt`, and write that to stdin. Aborting the operation kills agy. Then read the login file, store it, and delete the HOME, also when it failed.
3. **Renewal** never calls Google itself. It writes the stored login into a new, empty HOME with an expiry in the past, runs `agy usage` there, reads the file back, and deletes the HOME. The refresh token normally stays the same; store whatever the file holds. If agy ends with an error or the access token didn't change, the renewal failed. Give it a time limit of 60 s.
4. **`POST /v1/agy/access-token`** in provider-auth, answering `{ "accessToken": string, "expires": number }` in ms, valid for at least 10 more minutes (renew first if needed). 401 `PROVIDER_AUTH_REQUIRED` with "run adm login agy" when not signed in. provider-auth listens on loopback only. Add no route for it in the lifecycle: that is a later piece.
5. **The agy binary in the `adm-control` image**, copied from the existing `agy-build` stage, so it is the same pinned version.

## Facts, tested with agy 1.6.6
- Environment for every run: HOME, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, `AGY_CLI_DISABLE_AUTO_UPDATE=true`, PATH, and nothing else that provider-auth has, except proxy and CA variables if they are set.
- The login file is `$HOME/.gemini/antigravity-cli/antigravity-oauth-token-unified`, mode 0600:
  `{"token":{"access_token":"…","token_type":"Bearer","refresh_token":"…","expiry":"RFC 3339 time"},"auth_method":"…","unified":true,"id_token_email":"…"}`. Keep every field, also ones you don't know. An empty file `antigravity-oauth-token-unified-session` beside it must exist too.
- With an expiry in the past, `agy usage` renews and rewrites the file. It uses nothing of the plan.
- `agy login --no-browser` prints "Open this URL in a browser to sign in with Google:", an empty line, the URL indented, then "Paste the authorization code (or full callback URL) and press Enter:".

## Must hold, each with a test
- The refresh token, the access token and the pasted code are never in a log line, an error message, an argument list or an environment variable. agy's own output isn't logged or passed on, except the sign-in URL; an error says only the exit code and what to do.
- **A workspace can't get this login.** `/v1/provider-auth/resolve`, `/v1/provider-auth/catalog` and every `/v1/runtime/...` route in src/provider_auth_routes.rs refuse or leave out `agy`, also for Pi. Look at how `claude` is kept out, and close any way that is open for agy.
- One renewal at a time; a renewal is not started by a provider-auth that lost the owner fence.
- No HOME is left behind after success, failure, abort or a timeout.
- Use a fake `agy` script for all of it. Don't use a real login. You may start the real `agy login --no-browser` in an empty HOME to see its output, but don't sign in.

Not in this piece: the gateway, the lifecycle's route to it, the runner, `adm create`. No change note, because nobody can use it yet: check what AGENTS.md asks for in that case, and if a note is required, add changes/ADM-393-5a.md in the way the earlier pieces did.

