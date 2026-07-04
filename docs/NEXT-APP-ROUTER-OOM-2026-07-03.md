# Next.js app-router compile OOM — investigation log (2026-07-03/04)

**STATUS: FIXED (c299591, 2026-07-04).** `fs.promises.opendir` was
missing; Next's metadata discovery (`lib/get-files-in-dir.js`) throw-
churned through every metadata probe of every segment at compile scale
(uncached catch in `fileExistsInDirectory`), accumulating ~4GB of live
promise/Error heap into V8's pointer-compression cage. With opendir
implemented (async-iterable Dir over cached listings), the deep run
COMPLETES: no crash, GET / 200, api 200, appStatus now an ordinary 500
('Cannot read properties of undefined (reading clientModules)' — RSC
client-reference-manifest wiring; tracked as the next rung).
The log below is preserved as the investigation record.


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

## Attribution status (2026-07-03 end of session)

- JS heap measured 677→698MB in the first 24s, then CDP interrupts
  (`Runtime.getHeapUsage`, `Profiler.stop`) become UNSERVICEABLE for
  the rest of the run — even with esbuild in a worker. V8 services
  interrupts at JS loop back-edges but not inside WASM: the pegged
  execution is therefore predominantly INSIDE KERNEL WASM (fs/VFS
  code), independently corroborating the VFS-storm suspect.
- The compile-aware liveness fix extended survival 380s → 573s
  (weak positive: one amplifier leg removed, driver untouched).
- WebAssembly.Memory JS hooks are blind to module-internal memories
  (the wasm `memory.grow` instruction never traverses the JS
  prototype) — that probe design is a dead end.
- Decisive next instrument: renderer RSS timeline from OUTSIDE
  (`ps`, fix the pid detection to pick the --type=renderer process)
  correlated with kernel-VFS byte totals sampled BEFORE the peg and
  once more if any window appears; or add a kernel-side counter
  (Rust) reporting VFS total bytes + WebAssembly memory pages via an
  rpc, logged from the write path itself (survives the peg the same
  way the wc-patches stderr writes do).

## Round 3 (late 2026-07-03): write-storm falsified; worker recycling insufficient

7. **VFS write-volume accounting** (kernel-rpc-adapter.ts, kept) —
   logs cumulative bytes (total / .next / .map) every 128MB from the
   write path itself. RESULT: not one threshold line across full deep
   runs → total VFS writes < 128MB → **the write-storm theory is
   conclusively falsified** (full coverage: the adapter is the single
   choke point for every write API and every runtime).
8. **esbuild worker recycling** (esbuild-stub.ts, kept) — drain +
   esbuild.stop() + fresh service every 400 jobs, targeting Go-heap
   growth in the dedicated worker (which shares the renderer process
   and is invisible to page-side heap metrics — it remains the best
   explanation for renderer RSS ~3.3GB vs page JS heap ~700MB).
   RESULT: deep run still crashed; **unverified whether the 400-job
   threshold ever fired** (payload runner had no console listener).

Crash timing is highly variable (two full 480s survivals between
crashes at ~300-900s), and the shallow suite stayed green (30.8s)
through every intervention.

## Next session's probes (in order)

1. Confirm/deny recycling fires: rerun the deep payload with a console
   listener for `[esbuild-recycle]`; if it never fires, count jobs; if
   it fires and the crash persists, lower the threshold + measure.
2. Measure the two WASM memories directly: kernel (check the
   wasm-bindgen glue for a reachable memory export in
   wasm/webcontainer_kernel.js) and esbuild worker (wrap the page's
   Worker constructor; postMessage a probe or track via
   performance.measureUserAgentSpecificMemory pre-peg — COI is on).
3. If kernel memory is the climber: instrument fs_read volume next
   (read amplification: every fsReadFile copies the file across the
   boundary; the compile reads the same multi-MB bundles repeatedly —
   our listing cache killed stat costs but reads are uncached).

## Round 4: read-amplification falsified; crash reframed as observer-sensitive slowness

9. **VFS read accounting** (kernel-rpc-adapter, kept) — total reads
   < 512MB across a full deep run. Read amplification FALSIFIED at the
   RPC boundary. Both directions of the VFS-traffic theory are now dead.
10. **Observer-effect claim RETRACTED (survivorship bias)**: the five
    "no-crash" console-runner runs were capped at ~480-530s — BEFORE
    the crash-time distribution (~550-600s of page time). A 29-min
    zero-touch run crashed at 558s. The crash is real and observer-
    independent; it lands ~9-10 minutes into the app compile. The
    zero-touch tooling (`[deep-final]` console emission, `?deep=app`)
    remains the right observation method regardless.
11. **Current hypothesis: V8 heap ceiling.** Renderer dies ~3.3GB RSS
    — close to V8's default ~4GB old-space cap. If the compile's peak
    legitimately needs more, the "crash" is a V8 heap-limit abort, not
    a leak. Experiment: launch Chromium with
    `--js-flags=--max-old-space-size=8192` and re-run `?deep=app`
    zero-touch; if [deep-final] arrives, Issue 1 reclassifies to
    "compile peak memory + duration" with mitigations like chunked
    compilation, cache warming, or documented host requirements.

## ROOT CAUSE (2026-07-03, round 5 — from the renderer's own stderr)

```
557161 ms: Scavenge (during sweeping) 3994.0 (4000.4) MB ... allocation failure
V8 javascript OOM (Ineffective mark-compacts near heap limit)
```

- The app-route compile accumulates **~4GB of LIVE JS heap** ("ineffective
  mark-compacts" = GC cannot reclaim it — genuine retention, not churn)
  and hits **V8's pointer-compression cage (4GB hard cap in Chromium)**.
- This explains every prior observation: deterministic ~557-561s crash
  (same workload → live set crosses 4GB at the same point);
  `--max-old-space-size=8192` changing nothing (the cage ignores it);
  all VFS/esbuild/observer theories false (the retention is inside the
  compile's own JS object graph); RSS sawtooth (the *rest* was churn).
- Capture method: `DEBUG='pw:browser*' node zerotouch-watch.mjs` with
  `--enable-logging=stderr` — env must be set at the SHELL level
  (playwright reads DEBUG at import time).

## Mitigation queue (next session)

1. **HIGH CONFIDENCE — kill eval-source-map retention**: Next dev's
   webpack `devtool` retains per-module source+map strings in memory
   for the whole compilation — classic GB-scale live retention. Patch
   the in-container dev compile to `devtool: false` (package-patch on
   webpack-config, or fixture next.config.js `webpack: (c) => { c.devtool = false; return c; }`).
   Cheap to test: fixture-level first, then a proper package patch.
2. Verify @next/swc-wasm is actually used (not a Babel JS fallback —
   far heavier object graphs). `process.versions.webcontainer` gates
   Next's wasm path; confirm via boot log / trace.
3. Cap our own accumulators (page devLog string, __wc_trace_log) —
   secondary, but they live in the same 4GB cage.
4. If the live set is legitimately ~4GB even without sourcemaps, the
   architectural options are: split compilers across isolates (kernel
   worker realms), or document app-router as requiring it.

## Round 6: sourcemaps exonerated

Mitigation #1 executed properly: fixture next.config.js sets
devtool:false AND the PG5-next-devtool-honor package patch neutralizes
Next's dev-mode force-revert ("Reverting webpack devtool"). Result:
V8 OOM at 565s — unchanged. **eval-source-map retention is NOT the
4GB live set.** (Note: the first devtool attempt via next.config.js
alone was silently reverted by Next — config-only devtool changes in
dev are a no-op; the package patch is required.)

Lead moves to mitigation #2: determine whether the app-router compile
actually uses @next/swc-wasm-nodejs or silently falls back to
Babel-loader (RSC transforms via Babel = far larger retained ASTs;
a 4GB live graph is plausible). Probe: grep the dev log/trace for
next-swc load errors and 'Using external babel'/'babel-loader'
markers during a ?deep=app run; also `import(…swc-wasm…)` failure
paths in next/dist/build/swc/index.js under our runtime.

## Round 7 (CRITICAL CONFOUND): the standalone runner itself stalls boot

Flow breadcrumbs (`[flow]` console mirror in the page's log()) prove:

- Under the **vitest launcher**, the page boots, reaches 'next ready',
  serves GET / 200 — green in ~31s, repeatedly, all day.
- Under the **standalone playwright launcher** (scratchpad
  zerotouch-watch.mjs and all its ancestors), the flow stops after
  'npm run dev' and never reaches 'next ready' — ON THE SHALLOW URL
  TOO. Chromium flags ruled out (stall persists with the exact vitest
  flag set). Cause not yet identified (launcher env/context diff).
- Additionally the page DOUBLE-BOOTS at ~14s in all observed runs
  (vite dep-optimizer full-reload; the second boot is the one that
  matters; shallow completes fine despite it).

CONSEQUENCE: every "deep crash at ~557-577s" measured through the
standalone runner (rounds 4-6 timing claims, the devtool verdict, the
flag experiments) is CONTAMINATED — those runs were stalled boots
accumulating memory, not app-route compiles. What SURVIVES clean:
- The V8 OOM stderr capture ("Ineffective mark-compacts near heap
  limit" at 4000MB) — the mechanism of death is real whenever the
  4GB cage is reached; WHAT reaches it must be re-established.
- All kernel fixes and their A/B regression tests (vitest-verified).
- The early rounds' evidence gathered through vitest/gcdiff pages
  (matcher storm, stat semantics, worker behavior).

## Correct next step (single, decisive)

Run the deep probe THROUGH THE VITEST LAUNCHER (the only environment
proven to boot): point tests/nextjs-browser-boot.test.ts at
`?deep=app` (temporary), raise its waitForFunction budget past the
compile duration, rely on the [deep-final]/[flow] console mirrors for
progress. First establish flow under vitest: does 'probe /about'
appear? does the compile log 'Compiling /about'? Then re-time the
crash (if any) in that clean environment.

## RESOLUTION OF ROUNDS 7-8 (2026-07-04): instrument fog, original physics stands

The raced end-of-run evaluate returned **"Target crashed"**: vitest-
launched deep runs were CRASHING all along — playwright's
waitForFunction waits out its full budget against a dead page, and no
crash listener was attached, so crashes read as silent stalls. In that
fog, three phantom theories grew (standalone-launcher stall, URL-variant
stall, deepProbes-boolean stall) — each was some mix of: the page
crashing invisibly, per-message console handlers genuinely back-
pressuring boots (real; A/B-verified twice), and cell-sequencing errors
in the bisect matrix. The test now has a crash listener + in-page trail
+ raced extraction, so this class of fog cannot recur.

**Confirmed bottom line (unchanged from round 5):** the app-route
compile accumulates ~4GB of live JS heap and dies on V8's pointer-
compression cage ("Ineffective mark-compacts near heap limit",
3994/4000MB). Sourcemaps exonerated (PG5). Remaining mitigation queue:
#2 verify swc-wasm actually loads for the APP compile (Babel fallback =
heavier ASTs), #3 cap devLog/__wc_trace_log accumulators (same cage),
#4 split compilers across isolates or document the limitation.

## Round 9 (2026-07-04): THE LOOP IS NAMED — metadata resolution

Clean-environment V8 --prof (through the vitest launcher, WC_DEEP_PROF=1):
96.3% GC/native ticks; top symbolized JS = **metadataResolver :457**
(guest fn, next-app-loader's metadata discovery) and **our
resolveVirtualPackage** (dist worker), atop RunMicrotasks / Promise
reaction jobs / StringAdd / RegExpReplace — an ASYNC RESOLUTION LOOP.
Supporting negatives from the beacon channel (crash-proof
sendBeacon -> vite middleware -> /tmp/wc-beacon.log): after
getAppEntry (pageExtensions correctly an array) and glob.js eval, the
compile emits NOTHING; <2,000 readdirs total; no swc/babel/Compiling
markers — the compile never reaches loaders. Mitigation #2 (Babel
fallback) is DISPROVEN en route.

Working theory: Next's app-router metadata file-convention scan
(icon.*/opengraph-image.* per segment, next-app-loader discover.js)
cycles endlessly against our resolver (resolveVirtualPackage in the
hot path), allocating promises/strings until the 4GB cage. The stat/
listing caches made each cycle RPC-free — invisible to VFS accounting.

NEXT: read next/dist/build/webpack/loaders/next-app-loader.js metadata
discovery (the fn near :457 that ends up named 'metadataResolver') +
our resolveVirtualPackage; find the non-terminating condition (likely
a metadata probe that our resolver answers in a way that never
satisfies the loop's exit); fix + regression test.

## Diagnostic tooling built (reusable, in scratchpad + this doc)

- V8 in-renderer sampling: launch Chromium with
  `--js-flags=--prof --logfile=<dir>/v8-%p.log --no-logfile-per-isolate`
  (+ `--no-sandbox`), histogram ticks by code-creation ranges
  (`v8tick.py` pattern). Works while the main thread is pegged —
  CDP/evaluate/perf(paranoid=4) all fail there.
- GC-differential: force `HeapProfiler.collectGarbage` over CDP and
  re-measure to split churn vs retention (found the ~1.4GB retained
  baseline = VFS + module sources; the rest was churn).
