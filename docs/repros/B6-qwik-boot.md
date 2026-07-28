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

## Re-verified 2026-07-28 (real chromium, binyu@server)

`WC_RUN_BROWSER_BOOT=1 npx vitest run tests/qwik-browser-boot.test.ts` — still
fails, `httpStatus=undefined` (the dev server never becomes ready) after 113 s.

The run adds the evidence the original entry lacked: the **resolved absolute
path**, which confirms the stated mechanism instead of merely asserting it.

```
Cannot find module '../bindings/qwik.wasm.cjs'
Cannot find module '/home/project/node_modules/bindings/qwik.wasm.cjs'
Cannot find module '/home/project/node_modules/bindings/qwik.linux-x64-gnu.node'
Require stack: - /home/project/node_modules/.vite-temp
```

`../bindings/...` resolved to **`node_modules/bindings/`** — i.e. one level up
from `node_modules/.vite-temp/` — instead of
`node_modules/@builder.io/qwik/bindings/`. That is precisely the failure the
root cause above predicts, so the mechanism is confirmed:

> Vite bundles the user `vite.config` into `node_modules/.vite-temp/`, so
> qwik's optimizer runs with `__dirname=.vite-temp` and its relative
> `require('../bindings/qwik.wasm.cjs')` resolves against that directory.

**Both** the native `.node` binding and the WASM fallback fail the same way,
which is why there is no graceful degradation: qwik tries the native binding,
catches, and falls back to `qwik.wasm.cjs` — resolved from the same wrong base.

### Class, not a qwik quirk

Any package that (a) is reachable from a bundled Vite config and (b) does a
**relative** `require` to a sibling asset directory will resolve it against
`.vite-temp`. Qwik is simply the case in this matrix that does it on the boot
path. A fix belongs in how this runtime bases relative resolution for modules
evaluated out of `.vite-temp`, not in a qwik-specific shim.

Not attempted here: the fix. B6 stays ✗ with the mechanism confirmed and dated.
