# A failed release run gets one more try (2026-12-24, ADM-305)

`.github/workflows/rerun-release.yml`. A cluster test can fail by chance, and a release window comes only every six hours. So the failed jobs of a release run start again once, on the same commit. It does nothing until `build.yml` has release windows.

- **A workflow of its own,** because a run can't start its own jobs again while it is still going.
- **Its condition is what protects it.** GitHub starts it for every run of Build that ends, with a login that may start jobs. It wants all of: `build.yml` in this repository, main, a schedule or a manual run named `Urgent release: REASON`, ended in `failure`, attempt 1.
- **The name is how it knows an urgent release,** because GitHub doesn't pass on a run's inputs. `build.yml` has to set exactly that name with its `run-name`, and no other run may have it.
- **Never a third try:** the condition also wants this job's own first attempt. Otherwise "Re-run jobs" on it would start the release's jobs again.
- **A cancelled run is left alone.** Not known yet: whether GitHub reports a run whose job ran into its time limit as failed or as cancelled. If it is cancelled, that window has no second try.
- **It can't be tried before it is on main,** since GitHub reads it only from there.
