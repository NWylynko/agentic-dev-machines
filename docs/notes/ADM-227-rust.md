# Newer Rust crates (2026-12-24, ADM-227)

rusqlite 0.41 to 0.44, toml_edit 0.23 to 0.25, base64 0.22 to 0.23, and patch updates; no code changes. rusqlite holds the lifecycle's database, so the new build was checked on databases that the current one wrote: in the 7 lifecycle tests that restart the service, the old build ran first and the new one opened its database, 12 times without a failure.
