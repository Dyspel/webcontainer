# P7b — HMR breadth: Astro, Remix, Nuxt do not reach the served bytes

**Status: OPEN — measured, not root-caused.** The exact hook that drops the
rebuild is NOT yet named. This file records real browser-run data and the
hypotheses that have been eliminated, deliberately stopping short of a third
overclaim (B15 was "explained" wrongly twice).

## Measured, real chromium, binyu@server (2026-07-28)

Every probe rewrites a source file through `container.fs` and then polls
`GET /` for the marker in the **served bytes** — not an event, not a client
reconnect — then restores the file.

| framework | file edited | result |
|---|---|---|
| SvelteKit | `src/routes/+page.svelte` | **ok=true, 1011 ms** |
| Astro | `src/pages/index.astro` | ok=false, lastStatus=200 |
| Remix | (fixture route) | ok=false, lastStatus=200 |
| Nuxt | `app/pages/index.vue` | ok=false, lastStatus=200 |

All four boot and serve 200 with genuine framework markup. The three failures
keep serving the OLD body until the probe gives up; the server never errors.

### Nuxt was not actually unprobed — its result was being discarded

The row previously reported `hmrOk=undefined`, which read as "no probe". The
demo page *did* run the probe. The vitest side preferred an eager-dispatch
payload — a `GET /` the TEST performed itself, publishing
`{ok:true, bannerSeen:true}` — and returned it as soon as it saw a 2xx, before
the page finished. So the row's PASS largely asserted that the test's own
dispatch worked, and the page's real payload (with `hmrOk`) was thrown away.
Fixed: eager is now a fallback after a ~120 s grace period, and the row reports
`hmrOk=false`. Row duration went 20 s → 50 s because it now waits for the
answer instead of short-circuiting.

That row also had the P5b arg-position bug (`waitForFunction(fn, {timeout})`),
so its declared 270 s budget was never in effect — it silently used the 30 s
default. It had been skipped by the helper migration because it writes
`handle = await` rather than `const handle = await`.

## Eliminated

1. **Generic watcher plumbing.** SvelteKit HMR is green in ~1 s through the
   same container, same chokidar, same `fs.watch`. The chain works.
2. **The change never reaching the watcher layer.** The dev-server log taken
   from the moment of the edit shows, for Astro:
   `fs.notifyWatchers change /home/project/src/pages/index.astro [from-bridge]
   (local-subs=31, bridge-subs=2)` — the event fans out with subscribers
   attached. SvelteKit's equivalent line shows `local-subs=37, bridge-subs=3`.
   Both fire; only one rebuilds.
3. **Re-exported functions losing arguments** (tested while chasing the Astro
   shiki crash below): a synthetic re-export package forwards all arguments
   intact in a container. Not the cause of anything here.

## Separate, confirmed defect found on the way (Astro)

`@shikijs/core` throws `Cannot read properties of undefined (reading
'transformers')` via Astro's `getViteErrorPayload` — its error-overlay path.
**Differential vs real Node**: the identical call against the identical
`node_modules` returns 320 bytes of HTML under Node v24.13.1, so this is a
defect in this runtime. Detail in `docs/repros/P7b-astro-hmr.md`.

Whether it *causes* the Astro HMR failure is unknown. It fires on the error
path, so it proves something else already failed — and it may equally be
masking the real message.

## What would name the hook

The boundary is somewhere between "our watcher fans the change out" (proven)
and "the dev server re-renders" (proven not to happen). The next experiment
should distinguish:

- the framework's watcher subscriber never receives the event (subscriber
  registered on a different path/glob than the one that changed), versus
- it receives it and does not invalidate its module graph, versus
- it invalidates and the next `GET /` is still served from a cache.

A cheap discriminator: after the edit, check whether the guest re-READS the
edited file at all. If it never re-reads, the failure is at or before
invalidation; if it re-reads and still serves the old bytes, it is downstream.
Instrument it — do not infer.

### Attempts (2026-07-28) — boundary NARROWED to one side, real chromium

Three probes, run against the live Astro dev server immediately after the edit:

| probe | result | what it rules out |
|---|---|---|
| v1 — `GET /src/pages/index.astro` (expect transformed module) | 200, no marker, body is an `import.meta.env` shim | **nothing** — Astro pages are SSR-only, so no client module is served there. The instrument was wrong; see below. |
| v2 — spawn `node -e "fs.readFileSync(page)"` **inside the container** | `guestSeesMarker=true`, len=234 | our fs write→read. The guest genuinely sees the new bytes. |
| v3 — `GET /?wcbust=<now>` (distinct URL) | 200, **no marker** | a per-URL response cache. A fresh URL still renders the OLD content. |

**Therefore the boundary is:** the change is on disk and visible to the guest
(v2), our watcher fans it out to subscribers (`local-subs=31, bridge-subs=2`),
and the render is not being served from a URL-keyed cache (v3) — yet the SSR
output never changes. **Astro's route/SSR module is never re-evaluated.**

The failure is therefore ABOVE our filesystem and watcher, between the
framework's watcher subscriber and Vite's SSR module-graph invalidation. Our
delivery of the change is no longer a suspect for Astro.

Still unnamed: whether Astro's subscriber is registered for that path at all
(i.e. whether chokidar's callback into Astro ever runs), versus running and
failing to invalidate. That is the next thing to instrument, and it is now a
single question rather than a three-way split.

#### Why v1 is kept on the record

Asked the dev server for `/src/pages/index.astro` after the edit, expecting
Vite's transformed module. It returned 200 with:

```
import.meta.env = {"ASSETS_PREFIX": undefined, "BASE_URL": "/", "DEV": true, ...};
export default import.meta.env.DEV ? () => ...
```

That is an env shim, not the page module — **Astro pages are SSR-only, so no
client module is served at that URL.** `hasMarker=false` therefore says
nothing about whether invalidation happened; it only says the probe asked the
wrong question. Recorded because the result LOOKS like evidence of a failed
invalidation and would have been easy to publish as one.

The probe is left in place (report-only) so the next attempt starts from a
known-bad instrument rather than repeating it. A correct discriminator has to
observe the SSR path: whether Astro re-invokes its route module / re-reads the
`.astro` source after the change, not whether a client module updated.


## ASTRO: the hook is named (2026-07-28)

Method borrowed from B15: inject a Vite plugin and watch which hook fires.
`demo/astro-dev-server-browser.html` patches the fixture's `astro.config.mjs`
with a `wc-hmr-trace` plugin exposing `handleHotUpdate` and `watchChange`.

```
[astro-hmr-trace] injected=patched lines=[]
[astro-hmr] ok=false lastStatus=200
   errTail=fs.notifyWatchers change /home/project/src/pages/index.astro
           [from-bridge] (local-subs=31, bridge-subs=2)
```

`injected=patched` — the plugin really is installed. `lines=[]` — **Vite's
`handleHotUpdate` is never invoked, not once, for the edited file.**

### The exact hook that drops the rebuild

**`handleHotUpdate` is never reached in the Astro dev server.** The chain
breaks between our watcher fan-out and Vite's HMR dispatch:

| stage | evidence | status |
|---|---|---|
| write lands on disk | guest `fs.readFileSync` sees the marker (`guestSeesMarker=true`) | ✅ |
| our watcher fans out | `fs.notifyWatchers … local-subs=31, bridge-subs=2` | ✅ |
| Vite HMR dispatch (`handleHotUpdate`) | **zero markers with the plugin installed** | ❌ **breaks here** |
| Astro SSR re-render | old bytes served, and a cache-busted URL is also old | ✅ correctly downstream |

So this is NOT an Astro SSR-invalidation problem and NOT a response cache.
Vite's own HMR entry point is never called, so nothing downstream can run.

**Why this is not simply "our watcher is broken":** SvelteKit HMR is green in
~1 s through the same container, same `fs.watch`, same chokidar. The event
reaches subscribers in both. The remaining question is why Vite's watcher
subscriber inside the Astro dev server specifically does not act on it —
a registration/path-matching question, now with one named hook to instrument
rather than a phase.

Scope: this names WHERE the chain breaks, not why the subscriber is inert. No
fix is proposed.

## REMIX and NUXT: same hook, same break point (2026-07-28)

The tracer was applied to both, with injection confirmed:

| framework | injection | `handleHotUpdate` markers | HMR |
|---|---|---|---|
| Astro | `patched` | **none** | ok=false |
| Remix | `patched` | **none** | ok=false |
| Nuxt | `patched` | **none** | ok=false |
| SvelteKit | (not needed) | — | **ok=true, ~1 s** |

**All three failing frameworks break at the identical hook: Vite's
`handleHotUpdate` is never invoked for the edited file**, while our watcher
fans the change out to subscribers and the guest can read the new bytes off
disk. This is one shared defect, not three framework-specific ones — which
also explains why per-framework theories (Astro SSR invalidation, response
caches) kept failing to hold up.

SvelteKit remains the control: green in ~1 s through the same container, same
`fs.watch`, same chokidar. So the plumbing CAN work; the question is why
Vite's watcher subscriber is inert in these three.

### Injection status earned its keep

Nuxt first reported `injected=unrecognised-config`, so its empty marker list
was worth nothing. Its config opens with comments and uses a bare
`export default {}` rather than `defineNuxtConfig({`. Without the status field
that empty list would have been read as "the hook never fired" — a false
finding, from the same family as the Astro module probe that returned an
`import.meta.env` shim. Two runs were needed to make Nuxt's result mean
anything.

## Qwik (B6) — still untouched

No boot root-cause attempted this session. Unlike the three above, Qwik does
not reach a serving dev server at all, so the HMR tracer does not apply until
boot is fixed.
