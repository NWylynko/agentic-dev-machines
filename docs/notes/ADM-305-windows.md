# ADM is released in windows (2026-12-24, ADM-305)

A merge to main used to become a release, up to 30 a day. Now a merge only pushes its images, and four times a day one run tests the newest commit in full and releases it.

- **Why no tests after a merge:** 57 merges in a day, about 25 minutes each, would keep one of three CI places busy nearly all day. The price: two pull requests that break each other show only in the next window, at most about 6.5 hours later.
- **A window builds no images.** It copies the merge's images into each cluster by digest, and tags those digests `latest`. So what was tested is what is released.
- **`sha-` lost a meaning.** It said "tested" and now says "built". That is why `release` checks the tests of its own run and not only the images, and why `promote` no longer replaces a pushed image: starting an old merge's run again would put an untested build under a released name.
- **`tested-tree-<tree>` is gone.** It let main skip what a pull request had tested. A release now runs everything, always.
- **Each merge has a concurrency group of its own.** They shared one, and GitHub keeps only one waiting run: 14 of 57 merges in a day got no images.
- **A green run that released nothing is red.** If a cluster part doesn't say that it ran every test, `release` is skipped and every job is green. `release-report` fails then.
- **`release-report` writes annotations,** not only a summary, because `gh run view` prints those and not the summary. It leaves out the job `tested`, which only repeats another job's failure, unless that is the only red job.
- **Gotcha: the workflow file is main's newest, the code is the picked commit's.** They differ when a newer merge has no images yet.
- **To undo it,** revert its one pull request: a merge then tests and releases again. `latest` still can't move back, which came earlier.
- **Still to see live:** the first release, an empty window, and the automatic second try.
