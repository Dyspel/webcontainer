# B6 — Qwik dev server fails at start (native binding via bundled config)

Owning layer: resolution (bundled-config relative require) + native-dep.
PARITY.md: Qwik boot ✗.  Reproduce (opt-in, real Chromium):

    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/qwik-browser-boot.test.ts

Minimal repro: mount demo/qwik-test.zip, `npm run dev`. The dev server never
becomes ready (httpStatus=undefined). Exact error/stack:

    Unable to load native binding qwik.linux-x64-gnu.node. Falling back to
    wasm build. Cannot find module '../bindings/qwik.linux-x64-gnu.node'
    Require stack: - /home/project/node_modules/.vite-temp
    Error: Cannot find module '../bindings/qwik.wasm.cjs'
    Require stack: - /home/project/node_modules/.vite-temp
      at NodeRuntime.createRequireError (worker/node-runtime.ts)
      at sys.dynamicImport (.../.vite-temp/vite.config.js.timestamp-*.mjs)
      at loadPlatformBinding (.../.vite-temp/vite.config.js.timestamp-*.mjs)
      at createOptimizer / config / runConfigHook

Root cause: Vite bundles the user vite.config into node_modules/.vite-temp/,
so qwik's optimizer runs with __dirname=.vite-temp and its relative
`require('../bindings/qwik.wasm.cjs')` resolves to node_modules/bindings/
(missing) instead of @builder.io/qwik/bindings/.
