# Newer development tools, and quieter Dependabot offers (2026-12-24, ADM-227)

**Tools:** TypeScript 7.1.2, prettier 3.10.3, tsx 4.23.16 and Playwright MCP 0.0.88. TypeScript 7 has no `baseUrl`, and it refuses files on the command line beside a `tsconfig.json`, so `scripts/test-pi-interactive-patch.mjs` passes `--ignoreConfig`. `@types/node` stays on 24 for as long as ADM runs on Node 24. yaml stays at 2.9.0, because Pi pins it and a newer one would be installed twice.

**Dependabot:** on 2026-12-22 four of its pull requests were closed, because each mixed an upgrade that needs its own tests with harmless ones. Now it offers no major versions for npm, Cargo and Go, and Pi, TypeScript, rusqlite and go-fuse are outside the shared groups. rusqlite's 0.x releases count as minor versions, so they are still offered.
