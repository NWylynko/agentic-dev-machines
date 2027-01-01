# A Claude boot that provider-auth's absence failed runs again once it is back (2026-12-26, ADM-195)

Since 2026-12-18 a failed after-lease boot runs again when the runner sees the lifecycle come back. That leaves out the case where only provider-auth is away: the runner's lease renewals all succeed, the boot's helpers get 503, and Claude stayed down until a person started it. It fits what 5 of 9 bots did on 2026-12-22, but the logs are gone, so that isn't proven.

**Now** the lifecycle, which turned the boot away, remembers the workspace, watches provider-auth's `/health` while it does, and tells the runner once through the route of a login refresh (`POST /v1/workspaces/ID/claude-login`). Nick wanted a signal and no repeated retry (2026-12-17).

- **An entry is a workspace and the Pod that holds its runtime lease.** Destroy, stop and replacement all end that lease, so none of them has to know about the list.
- **After a lifecycle restart** the list starts with every running Claude workspace. The old list is lost, and the runner misses a restart that falls between two of its 10 s renewals.
- **Slow isn't away.** The lifecycle gives provider-auth 30 s. A login that hangs at Anthropic would otherwise loop: turned away, `/health` answers, told, booted, 30 s again. So after a timeout `/health` is asked first.
- **Also after an ordinary login refresh** a failed boot runs again now. Before, that push only fetched the login, so an agent whose boot had failed on an expired login stayed down after `adm login claude` too.
- **Other 5xx of provider-auth** ("could not ask GitHub about …") were all shown as "provider authentication authority is unavailable". They keep their status and message now.

**Known limits:** a runner that can't be reached when it is told isn't told again (the lifecycle logs `Claude login push to NAME failed`). If a request itself crashed provider-auth, each boot would crash it again, slowed only by Kubernetes' restart back-off.

**To verify live:** after provider-auth's container restarts while a Claude workspace boots, the lifecycle logs `provider-auth is back; told NAME`, and the agent comes up by itself.
