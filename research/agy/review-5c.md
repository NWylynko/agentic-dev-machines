# Review of your pull request #247 (ADM-393, piece 5c): three fixes

Same clone, same branch agent/adm-393-5c-local-end. It was rebased since: first run "git fetch origin && git reset --hard origin/agent/adm-393-5c-local-end" (your working tree is clean). Make one new commit on top (message starts with "ADM-393: "), don't amend or rebase, and push. The reviewer found the token and certificate handling right.

1. A good answer can be reported as failed (agy-agent.ts, look for where a turn's end asks the Google proxy for its last refusal). A gateway failure during a turn that still ended normally with its answer made the status "error". A failed quota call after the answer would do the same. Only fail the turn if there is no answer.
2. Every refusal says "not signed in" (agy-google-proxy.ts, near line 931). The gateway uses AGY_NOT_ADMITTED for other reasons too, such as a stopped workspace. Pass on the gateway's own message, one line, at most 300 characters.
3. The certificate renewal test is a race: it failed in all 4 of the reviewer's runs (agy-google-proxy.test.mjs, near line 1100, "2 !== 1"). Renewal is due after 500 ms, which can pass before the test's turn has started. Trigger the renewal from the test instead. Run that test 10 times while two CPU-heavy processes run beside it.

A failing test first for 1 and 2. Then the agy, http-body and host-environment tests of packages/runner, and npm run check. Short summary at the end.
