# B4 — Astro HMR does not propagate edits (dev server boots + 200)

Owning layer: host / framework-integration (Astro rebuild wiring).
PARITY.md: Astro HMR ✗.  Reproduce (opt-in, real Chromium):

    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/astro-browser-boot.test.ts

Minimal repro (what the harness does):
1. mount demo/astro-test.zip (single `src/pages/index.astro`), `npm run dev`.
2. GET / -> 200, bodyLen=264, contains astro markers.  (boot GREEN)
3. edit src/pages/index.astro via container.fs.writeFile (change body text).
4. poll GET / for the new text for 30s.

Observed: the fs change event fires and reaches subscribers —
    [wc-render] fs.notifyWatchers change /home/project/src/pages/index.astro
      [from-bridge] (local-subs=31, bridge-subs=1)
— but GET / keeps returning the OLD html; hmrOk=false, hmrMs=-1. No error
is thrown; the page is simply never rebuilt. The change event is delivered,
so this is NOT the bridge-mtime path — it is Astro-specific rebuild wiring
(the module graph is not invalidated/re-rendered on the watched change).
