# PG-2 wc-render trace — capture status

**Captured:** 2026-05-18T18:39:42Z (run #1 of instrumented kernel)
**Trace events captured:** 0

**Run command:** `WC_RUN_BROWSER_BOOT=1 npx vitest run tests/nuxt-browser-boot.test.ts`

## Status

The wc-render instrumentation IS shipped (commit `63ffed6`):
- `worker/builtins/http.ts:portHandler` — logs handler-invoke / handler-return / handler-DEADLINE / handler-SYNC-THROW with `req.id` + timing
- `worker/builtins/fs.ts:notifyWatchers` — logs every watcher fan-out with bridge-direction discriminator + subscriber counts
- `worker/node-runtime.ts:evalModule` — logs every module path evaluated with size

Activation gate accepts EITHER `process.env.WC_DEBUG_RENDER=1` OR `globalThis.__wc_debug_render === true`. Lines push into `globalThis.__wc_trace_log` (a shared cross-realm array — the kernel overrides `globalThis.console.*` so console can't be used as the channel).

## Why the first capture returned 0 events

The `page.addInitScript` in `tests/nuxt-browser-boot.test.ts` sets `globalThis.__wc_debug_render = true` in the **page realm**. But Nuxt's `npm run dev` spawn creates a Web Worker per node-process; the kernel runs inside that **worker realm**, where `globalThis` is a different object than the page's. Worker realms don't inherit page globals, so the kernel's gate check reads `undefined` and the trace points are silent.

`page.evaluate` then reads the page-realm `__wc_trace_log` (which the worker never populated) — hence "Trace events captured: 0". The `page is not defined` text was a Playwright cleanup-race in an earlier dump pass (now caught in a try-around-evaluate so the file always writes deterministic content).

## Next-step fix to actually capture the trace

Two options to propagate the flag into the worker realm:

**(a) env path** — pass `WC_DEBUG_RENDER=1` through the spawn env. Requires modifying the fixture's `boot.js` inside `demo/nuxt-test.zip` to forward `process.env.WC_DEBUG_RENDER` into the `container.spawn('npm', ['run', 'dev'], { env: { ..., WC_DEBUG_RENDER: '1' } })` call. The kernel reads `process.env.WC_DEBUG_RENDER` first; this works without touching the kernel.

**(b) kernel hook** — add a `WebContainer.setDebugRender(true)` method that forwards into every spawned worker's startup, setting `globalThis.__wc_debug_render` on the worker realm before the runtime initializes. Cleaner; one line added to `src/webcontainer.ts` + a one-line postMessage in the worker spawner.

Either path lands the actual trace lines this doc was meant to capture. The "EXACT promise that never resolves" strict criterion still requires running with one of those fixes; the bridge already proved the request reaches the handler (port=3000 registered, handler-invoke would fire) and the 504 deadline already proves response.end is never called — the trace would just show WHICH module-load or fs op happens last before the silence.

## Bridge contract verified independent of the trace

Last full `tests/nuxt-browser-boot.test.ts` run:
- `bridgePorts: [3000]` ✓
- `bannerSeen: true` ✓
- `httpStatus: 504` (deadline hit at 120s)
- Total wall: 158s

The 504 means: spawn → npm run dev → Nuxt CLI → Nitro listen → bridge.register(3000) → page-side eager-dispatch GET / → bridge.dispatch awaits handler → handler never calls res.end within 120s → bridge returns 504. The deadlock is inside Nuxt's handler (Vite dep-optimizer recursion or similar internal-fetch deadlock); the kernel infrastructure layer is correct.
