# P7b — Astro: edit does not reach the served bytes

**Status: OPEN.** Root cause NOT established. This file records what is
verified and what is not, deliberately stopping short of a third overclaim
(B15 was "explained" wrongly twice).

## What the probe asserts

`demo/astro-dev-server-browser.html` rewrites the greeting in
`src/pages/index.astro` through `container.fs`, then polls `GET /` for up to
30 s waiting for the marker to appear in the SERVED BYTES — not for an event,
not for a client reconnect. It restores the file afterwards. Report-only
(`hmrOk`), so it does not fail the boot row.

Result on binyu@server, every run: `hmrOk=false`, `hmrMs=-1`,
`hmrLastStatus=200`. The server keeps serving the OLD body.

## Verified

1. **Astro boots for real.** `GET /` → 200, and the body carries genuine Astro
   markup (`astro-island` / `<astro-`), asserted by the gated row. It is small
   (264 bytes) but it is a real render, not an error page.
2. **Our watcher layer fires on the edit.** The dev-server log captured from
   the moment of the edit contains:
   `fs.notifyWatchers change /home/project/src/pages/index.astro [from-bridge]
   (local-subs=31, bridge-subs=2)`.
   So the change reaches the watcher fan-out with subscribers attached.
3. **The chokidar → Vite → HMR chain works in general.** The SvelteKit row —
   also Vite-based, same container, same watcher — reports `hmrOk=true` in
   ~1.0 s. Whatever breaks Astro is therefore NOT the generic watcher
   plumbing.
4. **A shiki crash fires on Astro's error path, and it is OUR defect.**
   During the probe the guest emits, repeatedly:

   ```
   TypeError: Cannot read properties of undefined (reading 'transformers')
     at getTransformers (@shikijs/core/dist/index.mjs:497)
     at codeToHast     (@shikijs/core/dist/index.mjs:1277)
     at Object.codeToHtml (@shikijs/core/dist/index.mjs:1584)
     at Object.getViteErrorPayload (astro/dist/core/errors/dev/vite.js:92)
   ```

   `options` is `undefined` inside `getTransformers`, although Astro clearly
   passes an object: `codeToHtml(err.fullCode, { lang, theme, transformers: [...] })`.

   **Differential vs real Node** (the P6b discipline): the identical call
   against the identical `node_modules` succeeds under Node v24.13.1 —
   `codeToHtml("const a = 1;", { lang:"js", theme:"nord", transformers: [] })`
   returns 320 bytes of HTML. So this is a defect in this runtime, not an
   upstream or version problem.

## Refuted

- **"Re-exported functions lose arguments."** `shiki/dist/index.mjs` is a pure
  re-export chain (`export { codeToHtml } from './bundle-full.mjs'`), so a
  wrapper dropping the 2nd argument would explain it and would have very wide
  blast radius. Tested directly with a synthetic 2-file re-export package in a
  container: a re-exported function receives all three of its arguments
  (`argc=3`, none undefined). **Not the cause.**

## NOT established

Whether the shiki crash *causes* the HMR failure. It fires on
`getViteErrorPayload`, which is Astro's error-overlay path — so it proves
something else already failed during the rebuild, and it may equally be a
downstream symptom that merely hides the real message. The honest statement is
that there are two open defects here and their relationship is unknown:

- **A.** the rebuild's output never reaches `GET /`
- **B.** `options` is lost between `shiki`'s exported `codeToHtml` and
  `@shikijs/core`'s internal one, in this runtime only

## Next step for whoever picks this up

Instrument B first — it is small, self-contained, and differential-confirmed
as ours. Copy the fixture's `node_modules` (it has the full dep set;
`@shikijs/core` alone will not resolve `hast-util-to-html`), add a stack dump
where `options === undefined` in `getTransformers`, mount it in a container,
and call `codeToHtml` directly. That names the exact hop that drops the
argument. Only then decide whether fixing B changes A.

Do NOT assume it does.
