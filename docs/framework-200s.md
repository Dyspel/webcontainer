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
| SvelteKit | _(running)_ | — | — | — | |
| Astro     | _(running)_ | — | — | — | |
| Remix     | — | — | — | — | Test still only checks ready banner |
| Qwik      | — | — | — | — | Test still only checks ready banner |
| Nuxt      | 5173 | 503 | small | no | PG-2 final state; L8k dead-server fast-path |
| Next.js   | — | — | — | — | Fixture has no node_modules |
