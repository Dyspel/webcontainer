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
