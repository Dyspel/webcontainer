# Multi-framework browser-boot sweep — 2026-05-22

Snapshot of all 5 in-tree framework browser-boot tests run sequentially
with `WC_RUN_BROWSER_BOOT=1`, after the L8 diagnostic infrastructure
landed (commits f6cc059 → 80db9cb).

## Diagnostic-coverage status

| Framework | HTML page | Diag plumbing? | Test dumps to /tmp? |
|-----------|-----------|----------------|---------------------|
| Nuxt      | `demo/nuxt-dev-server-browser.html` | YES (PG-2) | `/tmp/pg2-nuxt-fail.json` |
| Remix     | `demo/remix-dev-server-browser.html` | YES (PG-3 commit 4f1d9d1) | `/tmp/pg3-remix-fail.json` |
| Next.js   | `demo/next-dev-server-browser.html` | YES (PG-3 commit 80db9cb) | `/tmp/pg3-next-fail.json` |
| SvelteKit | `demo/sveltekit-dev-server-browser.html` | YES (this commit) | `/tmp/pg-sveltekit-fail.json` |
| Astro     | `demo/astro-dev-server-browser.html` | YES (this commit) | `/tmp/pg-astro-fail.json` |
| Qwik      | `demo/qwik-dev-server-browser.html` | YES (this commit) | `/tmp/pg-qwik-fail.json` |

All 6 HTMLs share the same `harvestDiagnostic()` shape:
`{ importantTrace: filtered uncaught/handler/wc-patches entries,
   traceLog: last 200 raw trace lines }`. Tests dump to `/tmp/pg*-fail.json`
on failure.

## Sweep results

| Framework | Status | First failure / pass note |
|-----------|--------|---------------------------|
| SvelteKit | ✅ PASS | Reaches ready banner (Duration 92s wall, exit 0) |
| Astro     | _(running)_ | Pending |
| Qwik      | _(running)_ | Pending |
| Remix     | ❌ FAIL → ✅ L8r shipped | Pre-L8r: SyntaxError "Cannot use import statement outside a module" in vite.config.js.timestamp-*.mjs. Fixed by L8r (commit 4fe2233). |
| Next.js   | ❌ no node_modules in fixture | Scaffolded but requires npm install in container; opt-in only |
| Nuxt      | ❌ 503 (L8k path) | PG-2 final state: 503 in ~1ms from dead-server fast-path; jiti `throw err.message` strips Error shape; documented L8p |
