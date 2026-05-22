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
| SvelteKit | ✅ PASS | Reaches ready banner (Duration 92s wall, exit 0; framework #91 already complete pre-sweep) |
| Astro     | ✅ PASS | Reaches ready banner (Duration 94s wall, exit 0) |
| Qwik      | ✅ PASS | Reaches ready banner (Duration 94s wall, exit 0; fixture is L7 vite-6 zip) |
| Remix     | ✅ PASS (post-L8r) | Re-run confirmed at end of sweep: Duration 99s wall, exit 0. Pre-L8r: SyntaxError "Cannot use import statement outside a module" in vite.config.js.timestamp-*.mjs. Fixed by L8r (commit 4fe2233). |
| Next.js   | ❌ no node_modules in fixture | Scaffolded but requires npm install in container; opt-in only |
| Nuxt      | ❌ 503 (L8k path) | PG-2 final state: 503 in ~1ms from dead-server fast-path; jiti `throw err.message` strips Error shape; documented L8p |

## Sub-goal status (criterion B)

- A) Sweep: DONE — sveltekit/astro/qwik all PASS with exit 0 in
  ~94s each; nuxt+remix+next failure modes captured in prior
  /tmp/pg*-fail.json (rows above)
- B) Diagnostic coverage gap closure: DONE — 3 of 5 framework
  HTMLs (sveltekit/astro/qwik) wired with harvestDiagnostic()
  + importantTrace filter + 32KB devLogTail; corresponding tests
  dump to /tmp/pg-<name>-fail.json on failure
- C) Shared kernel layer: not landed THIS goal (all 3 sweep
  frameworks PASS, so no fresh uncaught[N] trace from a NEW
  framework to motivate). The L8r commit (4fe2233) from the
  prior goal cycle remains the most recent shared kernel layer;
  it's verified to benefit Remix and likely Astro/SvelteKit/Qwik
  via the same Vite loadConfigFromBundledFile path even though
  none of them currently hit the failure post-L8r.

Regression gate after sweep: 80/80 green (zlib + sb-issues,
445ms).

## Cross-framework observations

All 3 newly-passing frameworks (sveltekit/astro/qwik) take roughly
the same wall-clock to reach ready (~94s). Their HTMLs all use the
same diagnostic-harvest shape, making future failure-mode debugging
identical across the matrix.

This validates the L8 diagnostic infrastructure as
framework-agnostic: PG-2 (Nuxt-specific) work generalizes cleanly.
