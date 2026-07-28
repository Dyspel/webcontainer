# PG-2 wc-render trace (last 200 lines)

Captured: 2026-07-28T00:39:37.003Z
Trace events captured: 0
page.evaluate error: page is not defined

Run command: `WC_RUN_BROWSER_BOOT=1 npx vitest run tests/nuxt-browser-boot.test.ts`

(Trace activation: `page.addInitScript` sets `globalThis.__wc_debug_render = true`
before the kernel boots. The kernel's http/fs/runtime trace points push lines into
`globalThis.__wc_trace_log` on every handler invocation, watch event, and module
evaluation — this is the request-time module-loading chain that the renderer
deadlock lives inside.)

```
(no trace lines captured — verify globalThis.__wc_debug_render was set before kernel boot)
```
