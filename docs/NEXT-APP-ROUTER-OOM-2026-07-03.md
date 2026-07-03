# Next.js app-router compile OOM — investigation log (2026-07-03)

Symptom: `GET /about` (first app-router route) drives the in-page
kernel into a runaway compile; the renderer OOM-crashes (~300-400s,
>3.3GB). Blocks BOTH Next app-router support and Next HMR (the rebuild
path shares the machinery). Deep probes are gated behind `?deep=1` in
`demo/next-dev-server-browser.html` so the default browser-boot suite
stays green on the verified surface.

## Fixes landed during this investigation (all real, all kept)

Each was a genuine defect proven by A/B regression tests; none alone
resolved the crash.

1. **fs stat semantics** (`bc2e066`) — statSync returned `new Date()`
   per call (webpack snapshot poison), read full file content per stat,
   probed every path prefix per stat/exists; ENOENT diagnostics were
   unbounded. → stable mtimes, cached listing-based type resolution,
   trace cap. `tests/fs-stat-semantics.test.ts`.
2. **esbuild-wasm off the main thread** (`5f86d3b`) — `worker: false`
   ran the Go service on the main thread; uninterruptible WASM pegs
   (even CDP `Profiler.stop` can't service mid-WASM — the diagnostic
   tell). Boot main-thread heap dropped 2,356MB → ~150MB.
3. **Worker concurrency bounds** (`71220d8`) — unserialized callers
   could blast unbounded concurrent transforms.
4. **AST-transform memo** (esm-ast-transform.ts) — V8 `--prof`
   histogram showed ~93% GC/runtime time with acorn parse + our walk
   as the top symbolized JS: re-requires re-ran the full acorn
   transform on multi-MB bundles. Memoized by content hash.
   **Insufficient by design**: webpack embeds a fresh compilation hash
   in every emit, so re-required sources are never byte-identical —
   the memo cannot hit on exactly the storm files. Kept anyway (hits
   on the many unchanged files).

## Current understanding — the amplifier loop

The crash is not one slow compile; it is a positive-feedback loop:

1. `GET /about` → webpack app-route compile starts (legitimately heavy:
   RSC graph, server+client layers).
2. The L8v **idle-bailout declares the request dead at 35s** of "zero
   evalModule activity" — but transform/compile work doesn't count as
   evalModule activity, so a *live* compile looks idle. 503 returned.
3. The prober (and any real client) **retries** → `ensurePage` starts
   another compile **on top of** the still-running first one.
4. Each compile's `assetEmitted` **evicts require.cache** (Next's own
   hot-reloader contract; our live require.cache honors it now) → the
   next require re-parses the (hash-stamped, never-identical) multi-MB
   outputs via acorn → allocation storm → GC thrash (~93% runtime
   ticks) → memory compounds across stacked compiles → renderer OOM.

Run-to-run bistability (150MB clean finish vs 2.5GB boot-phase crash)
tracks environmental contention (leaked vite/chromium from failed runs
slow the compile past the bailout threshold, arming the loop earlier).

## Levers tried since (both insufficient; kept as correct fixes)

5. **AST-transform memo** — see above; post-memo V8 profile unchanged
   in shape (93.2% native/GC, acorn still ticking on hash-stamped
   emits, webpack SyncHook visible).
6. **Compile-aware idle-bailout** — __wc_activity_count bumped by AST
   transforms, esbuild worker completions, and fs writes; the L8v
   bailout now counts any of it as liveness. Factually correct (a live
   compile is not a hang) but the deep run STILL crashes — so either
   the retry amplifier was not load-bearing, or a SINGLE app-route
   compile exceeds the memory envelope on its own.

## Leading remaining suspect (unverified)

**VFS growth in kernel WASM memory.** The GC-differential showed
~1.37GB RETAINED (uncollectable) right after boot — consistent with
the VFS backing store. A dev app-route compile writes large hashed
outputs + eval-source-maps into .next/ through the Rust VFS; WASM
memory only grows. If stacked or even single compiles write
hundreds of MB (dev sourcemaps are enormous), the renderer dies on
kernel-memory growth, which no JS-side fix can reclaim. Next probes:
sample kernel VFS total bytes + WebAssembly.Memory size during the
deep run (cheap: sum kernel fs sizes via rpc from the page); if
confirmed, candidate mitigations: force `config.devtool=false` /
cheaper sourcemaps via package patch for in-container dev, cap VFS
writes of .map files, or kernel-side file eviction for .next/cache.

## Recommended next lever (superseded — see above)

**Make the idle-bailout compile-aware**: count esbuild worker activity
+ acorn transform activity (and/or an explicit "compilation in flight"
signal from the webpack hooks we already patch in package-patches.ts)
as liveness, so the first compile gets to FINISH — however slow —
instead of being 503'd and stacked. With the retry amplifier gone, a
single app-route compile may well complete within the existing memory
envelope (the healthy-run baseline is ~1.4GB retained, and one compile
fits). Secondary: dedupe `ensurePage` per route while a compile for
that route is in flight.

## Diagnostic tooling built (reusable, in scratchpad + this doc)

- V8 in-renderer sampling: launch Chromium with
  `--js-flags=--prof --logfile=<dir>/v8-%p.log --no-logfile-per-isolate`
  (+ `--no-sandbox`), histogram ticks by code-creation ranges
  (`v8tick.py` pattern). Works while the main thread is pegged —
  CDP/evaluate/perf(paranoid=4) all fail there.
- GC-differential: force `HeapProfiler.collectGarbage` over CDP and
  re-measure to split churn vs retention (found the ~1.4GB retained
  baseline = VFS + module sources; the rest was churn).
