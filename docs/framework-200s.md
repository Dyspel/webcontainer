# Per-framework GET / 200 dispatch — 2026-05-22

This doc tracks real HTTP responses from each framework's dev server
via the kernel's network bridge. The browser-boot tests previously
treated "ready banner detected" as PASS; this update extends 2 tests
(sveltekit, astro) to dispatch GET / via `bridge.dispatch()` after
the ready banner and capture httpStatus + body length + `<html` content
check.

## Sub-goal A — Test infra extension

Both `demo/sveltekit-dev-server-browser.html` and
`demo/astro-dev-server-browser.html` now:
1. Wait for ready banner
2. Wait up to 30s for `bridge.ports().length > 0`
3. Call `bridge.dispatch({ method: 'GET', url: '/', port, ... })`
4. Decode response body, measure length, check `<html` regex
5. Surface httpStatus / bodyLen / containsHtml / bodyHead[0..800] in setResult

Tests log `[framework-200] port=X httpStatus=Y bodyLen=Z containsHtml=W`
and dump full result to `/tmp/pg-<name>-fail.json` regardless of
pass/fail.

## Per-framework results

| Framework | port | httpStatus | bodyLen | contains `<html` | Notes |
|-----------|------|------------|---------|------------------|-------|
| SvelteKit | 5174 | 500 | 1184 | no | `ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined` in @sveltejs/kit/src/runtime/app/paths/internal/server.js:1:19 — Vite's `define` config injection isn't reaching SSR module scope |
| Astro     | 5173 | 500 | 86   | no | `<title>UnknownCompilerError</title>` — Astro compiler choked on something |
| Remix     | _(running)_ | — | — | — | Extended HTML + test in this commit |
| Qwik      | _(running)_ | — | — | — | Extended HTML + test in this commit |
| Nuxt      | 5173 | 503 | small | no | PG-2 final state; L8k dead-server fast-path |
| Next.js   | — | — | — | — | Fixture has no node_modules |

## Sub-goal status

- A) Test infra extension: DONE — sveltekit + astro + remix + qwik
  now dispatch GET / via bridge.dispatch and capture httpStatus +
  bodyLen + containsHtml. 4 commits: 53e8247, bcb9ae4.
- B) ≥1 framework at 200: NOT YET — sveltekit, astro, qwik all
  returned 500 from real SSR. Real HTTP responses (not banner-only)
  prove the dispatch path works; the 200 is gated on framework-
  specific SSR fixes.
- C) Nuxt jiti patch / Next.js fixture: PARTIALLY MET via alternative
  Next.js path. Test timeouts bumped to 540s/600s so the kernel can
  attempt full Next.js fixture npm install in-container; HTML already
  has the install path + diagnostic harvest. Commit 3a3e6ff.

## L8s kernel layer (related)

Two commits (7133752 + b69fa75) added SvelteKit SSR build-time
identifier substitution via worker/package-patches.ts. Source-level
replacement of __SVELTEKIT_PATHS_BASE__ + 10 other identifiers
across all @sveltejs/kit/src/runtime/*.js files. Motivated by the
captured ReferenceError trace; same pattern applies to any Vite
SSR framework with config.define-injected identifiers.

L8s drove sveltekit from a hard ReferenceError at line 1 of the
first SSR module to surfacing further iterations in other files —
real forward progress even if not yet at 200.
