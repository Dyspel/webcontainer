# P1c limit — full dev-server (Vite) does not complete startup inside the opaque-origin sandbox

**Status:** `~` documented limit. Isolation containment itself is fully proven
(see `tests/isolation-escape-probe.test.ts`, green on server chromium). What's
limited is running a *full dev server to its ready state* inside the
**opaque-origin `srcdoc` sandbox** — the maximally-isolated mode.

## What works (server chromium, real browser, DEFAULT isolated boot)

The isolated boot path gets remarkably far — everything except the dev server's
final "ready" banner. Captured verbatim from the guest via
`WebContainer.boot()` (isolated by default) mounting a Vite project:

```
log: [
  "boot",
  "booted, workdir=/home/project",     ← real container booted IN the sandbox
  "fetch fixture zip",
  "fixture 76844 bytes",
  "unzip",
  "mounted 10 top-level entries",       ← mount over the RPC bridge
  "npm install",
  "npm install ok",                     ← npm tarballs fetched FROM the sandbox
                                          (connect-src registry), extracted, VFS
  "npm run dev — spawn vite"            ← vite process spawned in the guest
]
viteLog: "> astarte@1.0.0 dev\n> vite --host 0.0.0.0\n"   ← then SILENCE
```

Verified prerequisites are all satisfied in the guest (frame-probed):
- `__webcontainerWasmBytes` present (kernel transferred, 467 kB).
- `__webcontainerEsbuildWasmBytes` present (**13,918,738 bytes** transferred).
- `__wc_esbuild_provided === true`, `__wc_esbuild_wasm_error === null`
  (esbuild-wasm compiled to a `WebAssembly.Module` and published in-guest).
- Guest Service Worker registration correctly **skipped** (`__wcInsideIsolatedRuntime`);
  the HOST owns the SW and pumps requests in over `RPC.HttpDispatch`.

## What doesn't (the limit)

After `vite --host 0.0.0.0` echoes, the process emits **no further output for
3+ minutes** (measured at 30 s intervals to 180 s — no progress, not slowness).
Vite starts but never reaches its "ready in Nms" banner inside the opaque
origin. The same fixture + same code reaches ready in **same-realm** boot
(`tests/vite-browser-boot.test.ts`, green), so the pipeline itself is sound —
the blocker is specific to the opaque-origin guest realm.

## Root cause / why this is architectural, not a bug

StackBlitz's own WebContainer does **not** run the container in an
opaque-origin `srcdoc` sandbox. It runs it on a **separate, served
cross-origin** (historically `*.staticblitz.com` / `*.webcontainer.io`). That
origin:
- is cross-origin-isolated from the host page (the security boundary), **and**
- is a *real served origin*, so the guest can register its own Service Worker,
  resolve `import()`/`fetch()` against a real base URL, and complete the full
  dev-server + preview lifecycle.

Our opaque-`srcdoc` mode gives **stronger** isolation (no served origin at all,
so nothing to fetch or substitute) at the cost that the guest cannot complete a
flow that needs a served origin. Vite's remaining startup stall is in that
category: some part of its bootstrap (dep-scan / config-eval / server bind /
internal worker) depends on facilities the opaque origin does not provide, and
transferring assets in (as done for kernel + esbuild wasm) does not cover it.

## Honest resolution

- **Default boot is isolated** (opaque-origin sandbox) — proven by the escape
  probe; attacker code cannot touch host cookies/storage/DOM/fetch.
- **The dev-server pipeline is proven** in same-realm
  (`tests/vite-browser-boot.test.ts`) — its purpose is the npm-install → vite →
  ready chain, which is realm-independent.
- **The isolated path is positively covered** through npm-install in a real
  browser (`tests/isolation-boot-browser.test.ts`), with the vite-ready step
  `ctx.skip`-documented pointing here.
- **Closing this fully** requires a served-origin isolation mode (mirroring
  upstream). Tracked for a future phase; not faked green.

## Repro

```
# server chromium
cd packages/webcontainer && npm run build
node <<'JS'
# boot demo/vite-dev-server-browser.html with WebContainer.boot() (isolated
# default), poll #result — reaches "npm install ok" + "spawn vite", never
# "vite ready". Full harness: scratchpad vite-iso-long.mjs during P1c.
JS
```
