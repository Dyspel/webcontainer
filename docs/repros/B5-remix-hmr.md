# B5 — Remix HMR does not propagate edits (dev server boots + 200)

Owning layer: host / framework-integration (likely shared root with B4).
PARITY.md: Remix HMR ✗.  Reproduce (opt-in, real Chromium):

    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/remix-browser-boot.test.ts

Minimal repro (what the harness does):
1. mount demo/remix-test.zip, `npm run dev`.
2. GET / -> 200, bodyLen=1129, contains html.  (boot GREEN; bannerSeen=false —
   readiness detected via the 200, not a banner match)
3. edit a route source via container.fs.writeFile.
4. poll GET / for the edit for 30s.

Observed: same stale-page signature as Astro (B4) — hmrOk=false, hmrMs=-1,
no error thrown; served html never reflects the edit. Suspected shared root
with Astro's rebuild wiring.
