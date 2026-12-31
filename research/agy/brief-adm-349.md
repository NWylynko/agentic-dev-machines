# Ticket ADM-349: the last line of npm run ci is right about which tests ran

In a workspace on another image build than `.dev-image` names, `npm run ci` ends with "ci passed, without the tests that had passed on this code before". But every test ran there: `scripts/dejavu` ran the plain command, as it says earlier in the output.

**Cause:** `runCi` in scripts/ci.mjs picks the line by whether `target/ci-ran-every-test` exists. That file is written only when `dejavu` gave a verdict for every suite and left nothing out (`leftNothingOut`). Without verdicts there is no file, so the line is wrong. The same happens when the `dejavu` command is there but gives no verdict, for example because it crashed.

## What to build
- Three endings instead of two: every test ran, by dejavu's verdicts (as now); tests were left out, only when a verdict says so (the sentence as now); and no verdict for some suite, where the line must not claim that tests were left out. Word that one plainly and only say what is known.
- Change only what is printed. `leftNothingOut`, when `target/ci-ran-every-test` is written, and what CI does with that file must stay exactly as they are: a run without verdicts must never count as a full one.

## Tests
- The test "in another image than .dev-image names, npm run ci runs every test and tells Déjà vu nothing" in tests/dejavu.test.mjs checks the last line and that the file isn't written. Red before the fix.
- One run where dejavu gives no verdict because it fails to, one where tests were left out, and one where all ran. Use what tests/dejavu.test.mjs already has for these.
- That test is skipped when `dejavu` isn't on PATH. Check that it really ran, and say so. If the command isn't on this machine, say that plainly, and don't install it from a source other than the one image/Dockerfile uses.

This changes no code that ADM ships, so check with the repository's rules whether it needs a change note (AGENTS.md, changes/).
