# B10 — `next build` reaches process.exit(0) but does not cleanly complete

Owning layer: framework-deep (webpack) + process-lifecycle (spawned-npx exit).
PARITY.md: Next build ✗.  Reproduce (opt-in, real Chromium + the B9 flag):

    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/next-build-browser-boot.test.ts

Minimal repro: mount demo/next-test.zip (node_modules preinstalled),
`npx next build`. Progress + residual errors:
1. swc compiles, webpack runs, .next/server + manifests are written.
2. warning: `<w> [webpack.cache.PackFileCacheStrategy] Caching failed for pack:
   TypeError: Cannot read properties of undefined (reading 'apply')`
3. after fs.readlink Node-parity (fs-readlink-node-parity.test.ts) + B12
   (async-process-exit), the build runs to next's CLI `process.exit(0)`:
     [unhandled] ProcessExitError: process.exit(0)
       at Object.exit (worker/process-object.ts)
       at eval (node_modules/next/dist/bin/next:82)
       at worker/builtins/async_hooks.ts (captureAndBind)
4. build.exit never resolves: forceExit is suppressed by a lingering webpack
   handle, and the ProcessExitError surfaces at page level. No .next/BUILD_ID.

Residual: webpack PackFileCache TypeError + the spawned-npx exit-reporting
wiring. The rollup-free webpack path itself largely runs.


## FIXED (P4c, 2026-07-27) — `next build` completes

```
[next-build] exit=0 hasBuildId=true
.next=[BUILD_ID, server, static, build-manifest.json, prerender-manifest.json,
       routes-manifest.json, app-build-manifest.json, app-path-routes-manifest.json,
       images-manifest.json, react-loadable-manifest.json, required-server-files.json,
       export-marker.json, next-server.js.nft.json, next-minimal-server.js.nft.json,
       cache, trace, types, package.json]
✓ tests/next-build-browser-boot.test.ts (77 s, real Chromium)
```

**What was actually wrong.** The build itself was already succeeding — the
page log shows `npx next build` → `build exit=0` — but three defects stacked
in front of that fact and made a working build read as broken:

1. **`ProcessExitError` escaped into the host.** next's CLI calls
   `process.exit(0)` from an `async_hooks`-bound callback. That error exists
   only to unwind GUEST code; with no guest frame left to catch it, it
   surfaced as an unhandled rejection on the embedding page, which then never
   reported its result. Fixed in `worker/builtins/async_hooks.ts` (the
   runtime is already told to exit via `onExit` → `forceExit` before the
   throw, so the throw stops at the async boundary).
2. **`process.stdout` had no `end()`**, so `anything.pipe(process.stdout)`
   threw `dest.end is not a function` — `next build` pipes output to stdout.
   Fixed in `worker/process-object.ts` (+ regression test
   `tests/p4c-stdout-pipe.test.ts`).
3. **The harness cut the run off at 30 s.** `waitForFunction`'s options were
   in the 2nd argument position, so the declared 240 s silently became the
   30 s default — nowhere near enough for swc + webpack. Fixed here and in
   `sveltekit-tier23`; the same bug had already been fixed twice before in
   this repo.

So the original characterization ("webpack fails", "no BUILD_ID") described
consequences of our own reporting/lifecycle bugs, not a Next or webpack
limitation.

**What is proven now:** exit code 0, `BUILD_ID` written, `server/` + `static/`
emitted, and the full manifest set. Serving that output is not asserted by
this test — that would be a separate check.

**Still true:** B9's launch flag (`--enable-features=WebAssemblyUnlimitedSyncCompilation`)
is required, because `@next/swc-wasm-nodejs` (>8 MB) is compiled synchronously
on the main thread. That remains a documented environment requirement.
