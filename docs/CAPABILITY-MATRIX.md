# Capability matrix — everything, one page (2026-12-14, P35)

Every claim here is either backed by a gated test or explicitly marked as
unmeasured. §8 says what was re-run for this revision and what was not. Legend used throughout:

**✅** gated green (re-run 5× per change) · **❌** measured red ·
**⏸️** parked (investigated, mechanism not closed) · **➖** never tested, not
claimed · **~** partial / qualified · **+** extension beyond upstream

Labels such as **P33** or **P35** identify the investigation a result came
from. Those write-ups are working records and are not part of this repository;
the tests named in each row are.

---

## 1. Frameworks — 48 cells

| | vite | next | remix | sveltekit | astro | nuxt | qwik | vite8 |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Dev boot + serve** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Build (artifacts)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Isolated serve (default boot)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Dev HMR** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ➖ |
| **HMR under isolation** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Build output served** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

**47 green · 0 parked · 1 untested · 0 red.** Counted programmatically
(`node scripts/tally-parity-matrix.mjs`), not by eye — the summary line was
wrong once (3/4 vs the actual 2/5).

Two of the seven original columns changed on 2026-12-16. **nuxt** lost its
dev and isolated-serve cells: they had been green only because a package
patch answered nuxt's dev server with a fake page (section 6). **qwik** dev
HMR went green once the row asserted what real Node does after an edit, and
its HMR under isolation was measured green the same day.
**nuxt** went green on 2026-12-18, all four dev cells, on its own page: each
row requires the fixture's marker in nuxt's server render, which the fake
page never carried, and the HMR rows require an edit to show in the next
render. Five fixes got it there (section 6, "nuxt dev serve").

The **vite8** column went green on 2026-12-17, with file-mode workers on
real threads (the default for wasm pool workers since 2026-12-18): rolldown's
threaded wasm blocks on `Atomics.wait` in its pool workers, which is legal
only off the browser main thread. Its same-realm dev HMR is not yet
measured. Those rows mount pinned `node_modules`; `vite8-fresh-install-browser`
instead runs `npm install` in the container on a package.json that lists only
`vite`, so it builds with whatever the registry serves (vite 8.4.4 and
rolldown 1.5.1, green on 2026-12-17 after three fixes it found).

This is eight curated fixtures. It is the deepest evidence in the repo and it
is **not** the same thing as parity.

## 2. Real-stack tool ports — the software Dyspel actually runs

Every row asserts a **computed** answer; a version banner proves the
dispatcher, not the tool. Gated: `p25-real-stack.test.ts`.

| Tool | Status | Evidence |
|---|:---:|---|
| **git** | ✅ | init→add→commit→rev-parse→log, real 40-hex sha |

## 3. Public API surface (`@webcontainer/api` drop-in)

| Member | Status | Notes |
|---|:---:|---|
| `boot` / `teardown` / `workdir` / `path` | ✅ | teardown invariants |
| `mount(tree)` | ✅ | |
| `mount(binary snapshot)` | ✅ | genuine upstream msgpack `{d,f,c}` wire format |
| `fs` read/write/readdir(+Dirent)/mkdir/rm/rename | ✅ | Dirent shape matches |
| `fs.watch` | ✅ | real VFS events across the realm bridge |
| `spawn` (cmd/args, output/input/exit/kill/resize) | ✅ | |
| `spawn({output:false})`, `spawn({terminal})` | ✅ | both were silently ignored before |
| `export({format:'json'\|'zip'})` | ✅ | real stored-PK zip encoder |
| `export({format:'binary'})` | ✅ | upstream `@msgpack/msgpack` decodes our bytes |
| `on('server-ready'\|'port'\|'error'\|'preview-message')` | ✅ | |
| preview URL format | ~ | 3 formats tested; not StackBlitz's literal `{port}--hash.webcontainer-api.io` (needs a domain they own) |
| `auth.*` / `configureAPIKey` | ~ | non-functional self-hosted stub; `loggedIn()` resolves instead of deadlocking |
| `setPreviewScript` | ✅ | |
| `bootIsolated` / `getPersistence` / server-resident / EIP-1193 | + | extensions beyond upstream |

## 4. Runtime capabilities

| Capability | Status | Notes |
|---|:---:|---|
| SharedArrayBuffer + Atomics (COOP/COEP) | ✅ | full op set; `Atomics.wait → 'timed-out'` |
| Crypto RS256 sign/verify | ✅ | byte-identical to Node, reverse-interop asserted |
| CJS↔ESM interop (`default` / `__esModule`) | ✅ | esbuild-stub export synthesis |
| `child_process.fork` + IPC | ✅ | cooperative fork, shared realm |
| ESM AST transform (dynamic import, import.meta, TLA) | ✅ | a static importer now awaits a top-level-await dependency (loader wait-graph, P30a/P31a — see §6) |
| `node:*` built-in surface | ~ | census against Node 24, every export of every built-in module: **92 of 1,204 members missing** (94 on 2026-12-18, 98 on 2026-12-16, 172 earlier that day, 212 on 2026-12-13, 505 before). Presence and kind only, a ratchet in `builtin-surface-census.test.ts`; every member added has a row in the Node differential (`builtin-behaviour-differential.test.ts`, 78 rows, all equal to Node or listed as a known gap). The first 2026-12-16 batch was chosen by use: a grep of the top 400 npm packages by downloads (1,497 installed) found `child_process.execFileSync` in 9 (esbuild, babel-plugin-istanbul, chrome-launcher, oxc), `EventEmitter.init` in csv-parse, `process.domain` in bluebird / asap / core-js / jest-util, `http2.sensitiveHeaders` in axios, and `dns.promises.Resolver` in cacheable-lookup. The second and third batches (172 → 98) added everything with a faithful implementation and no missing capability behind it: perf_hooks histograms, console tasks, `util.getCallSites`/`MIMEType`, `URLPattern`, `worker_threads.locks`, the remaining `dns` record functions, `fs.statfs`/`glob`, `fs/promises.watch`, `stream.duplexPair`, crypto primes and constructors, `module.findPackageJSON`, process identity setters and `finalization`, `readline/promises.Readline`, `http.ClientRequest`. **The 92 left, with the reason each stays missing** (usage = packages referencing it among the 419 installed in this repo, measured 2026-12-16): **8 do not exist in a plain `node` process** (`process.send`, `channel`, `connected`, `disconnect`, `_send`, `_disconnect`, `_pendingMessage`, `_handleQueue`; measured with `node -e`): the census's host is vitest's forked worker, which has an IPC channel; a guest with no IPC parent lacks them as Node does. **24 undocumented internals** (`process._tickCallback`, `_fatalException`, `_kill`, `_events`, `moduleLoadList`, …, `module._debug`/`_preloadModules`/`runMain`, `net._createServerHandle`/`_normalizeArgs`, `dgram._createSocketHandle`, `http._connectionListener`, `child_process._forkChild`, `async_hooks.asyncWrapProviders`, `cluster._events`…): usage 0, except `runMain`/`_preloadModules` in spawn-wrap and vitest, which launch real Node processes. **13 `cluster`**: forks worker processes that share a listening socket over IPC, the fork+IPC limit in section 7; usage 0. **20 key-generation, KDF and engine crypto** (`generateKeyPair*`, `generateKey*`, DH/ECDH, `X509Certificate`, `Certificate`, `argon2*`, `encapsulate`/`decapsulate`, `setEngine`, `setFips`): Node's API is synchronous and the browser's WebCrypto is async-only, so each needs a full JS implementation of the algorithm (RSA encryption has one since 2026-12-18: `publicEncrypt`, `privateDecrypt`, `privateEncrypt`, `publicDecrypt`); there is no OpenSSL engine or FIPS provider (`getFips()` is 0). Usage: `generateKeyPair` in playwright-core, `X509Certificate` in vite (its HTTPS certificate path only). **8 zstd**: no browser `CompressionStream` format; it would follow brotli's route (a bundled decoder). Usage 0. **5 TLS server side** (`tls.Server`, `SecureContext`, `getCACertificates`, `setDefaultCACertificates`, `http2.performServerHandshake`): no TLS termination exists inside the browser, and outbound TLS goes through the relay; a CA list would mean shipping a root store. Usage: `performServerHandshake` in playwright-core. **9 deprecated, experimental or feature-detected**: `assert.CallTracker` ×2 (Node prints DEP0173), `module.stripTypeScriptTypes` and `vm.measureMemory` (Node prints ExperimentalWarning), `module.registerHooks` (vite, vitest and rolldown test for it and fall back when it is absent, so a stub would switch them onto a path that cannot work), `module.SourceMap` (vitest, feature-tested), `util.diff`, `worker_threads.postMessageToThread`, `process.execve` (usage 0; execve would replace the process image). **5 not yet implemented, usage 0**: `assert.Assert` and `partialDeepStrictEqual` (×2 with `assert/strict`), `fs.Utf8Stream`. `stream.compose` and `http.OutgoingMessage` came with Node's own stream code and a shared base class for requests and responses (2026-12-18) |
| Browser-only globals as a Node-way module sees them | ~ | **P35.** `typeof window` / `document` / `self` / `XMLHttpRequest` … answers `"undefined"` per module, as in Node; browser builds are untouched and nothing is removed from the global object. Still differs from Node: reads of `globalThis.document`, `try/catch` detection, code compiled at run time. `WC_DOM_GLOBALS=legacy` restores the old behaviour |
| `AsyncLocalStorage` | ✅ | subclassable; the store survives native `await`, timers, `process.nextTick`, `queueMicrotask`, stream events and `MessagePort` messages (in the context the channel was created in), and stays per-request when requests interleave (`tests/async-local-storage-await.test.ts`; Node differential row "in a module" matches Node). A direct `eval` of a string literal is instrumented (webpack's eval devtools); other code compiled at run time (`Function`, `eval` of a computed string) is not (section 7) |
| `node` command-line options | ~ | `-e`, `-p` and script argv / `execArgv` match Node; options whose effect is not implemented are refused, not silently dropped |
| package.json `imports` (`#`-subpath) | ✅ | exact + **pattern** keys (`#src/*`) + conditionals, reusing the exports resolver's matcher. Fixed P29a; `@wisemen/nestjs-nats` loads |
| `fs.Dirent` as a constructor | ✅ | was a TypeScript type only, so `fs.Dirent` was `undefined` and `class X extends fs.Dirent` threw. Real class, prototype predicates, full Node surface; readdir returns instances. Fixed P29b; `@nodelib/fs.walk` loads |
| `node:sqlite` (DatabaseSync over sql.js) | ✅ | kernel extension for hosted tools and agents |
| Host `ShellExecutor` hook | ✅ | kernel extension for hosted tools and agents |
| `createFetchIpcBridge` | ✅ | kernel extension for hosted tools and agents |
| Outbound relay (fetch / XHR / axios) | ✅ | a hanging stub is worse than an absent global |

## 5. npm `require()` parity

"Pass" means only that `require(pkg)` did not throw, in a Node-hosted kernel
simulation with `--ignore-scripts`. It is the weakest defensible signal.

| Corpus | Raw pass | Kernel-capability (conditional) |
|---|:---:|:---:|
| top-1,000 | 95.85% | ~93% |
| top-8,000 | 55.34% | — |
| top-25,000 | 57.52% (64.45% determinate) | 85.33% |
| top-100,000 | 43.2% | — |

The raw rate falls monotonically as the corpus broadens; the high head numbers
are download-weighted trivial utilities. The conditional column removes
`require()` hangs and no-CJS-entry packages from the denominator — it is not
the rate a user sees. **No 100k-scale ≥85% figure has ever been measured raw.**

The quotable failure rate is the differential one: **0.8%** of runnable entries
fail with a substantiated runtime-attributable error (seeded 150-sample, every
failure diffed against real Node); **10.4%** fail identically in real Node.

A second, independent seeded sample (P28d, seed 280817, 240 traced against the
52,274-package corpus) put it at **5/240 = 2.1% attributable** — 2 of those the
native-`.node` limit. Two samples, two seeds, same order of magnitude; neither
is a headline number.

**Paired with real Node (P34/P35, 2026-12-13).** The rows above are unpaired
sweeps. A stratified, seeded 2,000-package sample of the 32,113 hydrated
packages in rank 1–100,000 was loaded both here and by real Node v24.13.1 from
the same files:

| Same 2,000 packages | P34 before | P34 after | P35 |
|---|:---:|:---:|:---:|
| **Of the packages real Node loads, how many load here** | 94.1% ± 1.8pp | 97.4% ± 1.1pp | **97.9% ± 0.9pp** |
| — with the harness's exclusion lists bypassed | 95.5% ± 1.6pp | 98.8% ± 0.8pp | 99.3% |
| Raw pass, of packages the harness probed | 62.0% ± 2.7pp | 63.5% ± 2.7pp | 63.5% |
| Real Node itself, same fixtures | 48.4% ± 2.6pp | 48.4% | 48.4% |

Raw is not parity: Node loads 48.4% of this corpus, so a perfectly faithful
runtime would score 48.4% raw. The first row is the parity number, and it is
still only "`require()` did not throw". The P34-after and P35 figures are
optimistic for unseen packages, because the fixes were picked from this
sample's failures. A second sample on a fresh seed (31415926, its own Node
differential) measured **97.7% ± 1.1pp** of Node-loadable, 63.6% raw. On both
samples no package Node loads was lost by P35 and 8 distinct ones were gained.

## 6. Open — what is actually missing

| Item | State | Note |
|---|:---:|---|
| ~~Static import doesn't await a TLA dependency~~ | ✅ | **FIXED (P30a/P31a, 2026-08-19)** on the third design: loader wait-graph + instrumented top-level awaits, plus the worker env-window fix and listen() string-port coercion the fix unmasked. sveltekit build-serve green end-to-end; the phase2 TLA row and the 4 propagation-contract rows are normal passing rows. Two earlier designs were tried and dropped |
| Three opt-in browser rows red before 2026-12-16's changes | ✅ | **All three green as of 2026-12-17.** `vite-svelte-ts-browser-boot`: the fixture now also carries `@rolldown/binding-wasm32-wasi@1.0.1`, the row runs with `WC_REAL_FILE_WORKERS=1`, and emnapi takes its browser-main-thread lock path on the page's main thread (patch `P33c-emnapi-browser-main`; before it, `Atomics.wait` ← emnapi `mutex.lock` ← TSFN `dispatchOne`). Measured 3/3 passing with the patch, 2/2 failing without. History: | Found by running all 45 `WC_RUN_BROWSER_BOOT` files at `7afaba9c`; each failed the same way at `b8fc05b4`. **Two were harness defects, FIXED:** `p4a-outbound-relay-browser` read `typeof XMLHttpRequest`, which since P35 answers `'undefined'` in a Node-path module as Node 24 does, although the request went through our implementation (`BROWSER_RELAY_OK`, 200); the probe now reads the global. `sveltekit-build-browser-boot` installed `@rollup/wasm-node` without the npm relay, the browser blocked the registry (CORS) and rollup threw `Unknown node type` mid-build; with the relay the build exits 0 with client and server output, as `p18b` already showed. **One is the vite 8 wall:** `vite-svelte-ts-browser-boot`'s fixture is a vite 8.0.13 scaffold that ships only rolldown's native Linux bindings, so rolldown has no binding it can load in a browser (`Class extends value undefined`, also with `NAPI_RS_FORCE_WASI`); with the WASI binding it is the vite8 column's `Atomics.wait` limit (section 7) |
| nuxt dev serve | ✅ | **Green 2026-12-18, all four nuxt dev cells, 5/5 runs each.** `tests/nuxt-browser-boot.test.ts` requires the fixture's own page (`nuxt-real-get-200-marker`) from `GET /`, rendered 2.8–3.2 s after the dev server is ready, and an edit to the page in the next render 1.05 s later; `p14c` serves the same page through the preview URL under the default isolated boot, and `p18a` serves an edit there in 1.3–1.9 s. Real Node on the same fixture renders in about 2 s and shows the edit within 3 s. The last walls, each FIXED with a test that failed first: `npm install` dropped the fixture's package-lock.json because of an npm alias and moved nuxt, vite and rollup to newer versions (`npm-lockfile.test.ts`); and nitro's dev proxy (httpxy) to its dev worker needed four `http` behaviours: a client request emits `socket`, which is when httpxy sends the request (`http-client-socket.test.ts`), a server sees header names in lowercase (`http-incoming-headers.test.ts`), `appendHeader()` (`http-append-header.test.ts`) and `destroy()` on incoming messages (`http-incoming-destroy.test.ts`). Earlier walls, found and FIXED on 2026-12-16 after a package patch (L8ae/L8ao) that answered `nuxi dev` with hard-coded "Starting Nuxt..." HTML was removed: the fixture's page sat in `app/pages/`, which Nuxt 3 does not read; nitro's rollup needed `@rollup/wasm-node`; `import 'file:///…'`; `listen(0)` was not ephemeral; `req.pipe`; and unix-socket servers and clients (`http-unix-socket.test.ts`, `unix-socket-file.test.ts`). **Not explained:** in one diagnostic run before the http fixes, no timer in the dev server fired after nuxi forked its two warm children, and with `--no-fork` the request went on; with the fixes in place nuxt renders with the children forked, with and without patch L8ad (which turns nuxi's IPC off), and that stall has not been seen again |
| qwik dev HMR | ✅ | **FIXED as a measurement, 2026-12-16.** After an in-place edit, real Node (same fixture, Vite 6.4.2, Node 24.13.1, measured on the server: `GET /` still has `Qwik OK` and no marker 4 s after the edit, while `/src/routes/index.tsx_routes_component_fSL6ZgB007A.js` has it) also keeps serving the old SSR page; what changes is the component's segment module. The row now asserts that: `tests/qwik-browser-boot.test.ts` fetches `/src/routes/index.tsx_routes_component_*.js` after the edit and finds the marker (`segments[0].marker: true`). The earlier "still serves the old render" (P32a) was the same behaviour as Node, not a gap |
| nuxt / qwik HMR under isolation | ✅ | **nuxt: ✅ measured 2026-12-18**, 5/5: `tests/p18a-isolated-hmr.test.ts` has a nuxt row (the same edit as the same-realm row), `hmrOk: true` in 1.3–1.9 s. **qwik: ✅ measured 2026-12-16.** `tests/p18a-isolated-hmr.test.ts` has a qwik row (the same edit as the same-realm row, probing the segment modules): `hmrOk: true` in 1,057 ms under the default sandboxed boot |
| vite 8 / rolldown (whole column) | ✅ | **P33, 2026-08-19.** Five walls found and FIXED — our native-parser intercept swallowing `@rolldown/binding-wasm32-wasi` (two sites), both >8MB wasm ceilings, the pool worker's own instantiate, and the worker file hook applying no package patches. The binding loads with all 79 exports. The sixth is architectural: rolldown's wasm is a THREADED build whose pool thread bodies block on `Atomics.wait`, and napi-rs builds that pool from a filename-mode `worker_threads` Worker — cooperative here, so it runs on the browser main thread where blocking is illegal. Needs real OS-thread WASI workers (a module loader inside the worker realm). **Re-run 2026-12-16** (`vite8-browser-boot`, `vite8-hmr-browser`, `vite8-build-browser`, `vite8-build-served`): the dev rows still end at `RuntimeError: Atomics.wait cannot be called in this context`. The build rows failed earlier, on two more walls, both now **FIXED**: worker files skipped the top-level-await wrap, which rolldown 1.5's bundled `wasi-worker.mjs` needs (`tests/worker-file-tla.test.ts`), and `npm install` ignored `package-lock.json`, so the fixture's locked rolldown 1.2.5 was mixed with a 1.5.1 binding (`tests/npm-lockfile.test.ts`). With both fixed, `vite8-build-browser` and `vite8-build-served` reach the same `Atomics.wait cannot be called in this context` as the dev rows. Recorded in section 7 **Green 2026-12-17** (needs `WC_REAL_FILE_WORKERS=1`, set by the rows): with file-mode workers on real threads the pool threads block legally, and two more walls then showed and were FIXED: `node:wasi` dropped `preopens`, so rolldown's resolver saw no filesystem (`UNRESOLVED_ENTRY` for `index.html`), and `fs.stat*` ignored `{ bigint: true }`, which @tybys/wasm-util's WASI needs (`tests/fs-bigint-stats.test.ts`). All four rows pass: `vite8-build-browser` emits `dist/index.html` and `assets/index-BojinNHz.js`, the filename a native Node build of the fixture produces; `vite8-build-served` serves it; `vite8-browser-boot` reaches the dev server with a 200; `vite8-hmr-browser` serves the edit under the default isolated boot. The main rolldown instance stays on the main thread and never trapped in these runs. **It did trap, FIXED 2026-12-18.** The main instance cannot block, so a lock held by a pool thread trapped it with `Atomics.wait cannot be called in this context`, and the dev server then failed every later request. `vite-svelte-ts-browser-boot`, which sends one request at a time, failed once in 48 runs; with parallel requests 6 of 6 browsers trapped within 16 edits. Threaded wasm on the main thread now polls instead (`worker/builtins/wasm-main-wait.ts`): 12 of 12 browsers served 100 edits each, through 35 contended locks, the longest wait 2.2 ms. Locked by `vite8-contention-browser` (fails on the old code after 5 edits) and `wasm-main-wait.test.ts`. The same runs showed `vite` ended as idle, with code 0, before its server listened, on a loaded machine: emnapi keeps the process alive with `MessagePort.ref()`, which browser ports lack. FIXED (`message-port-ref.test.ts`); boots that stalled 24 of 24 on 6 cores with 6 browsers at once now start 18 of 18. **Limit:** if a pool thread holds a wanted lock while it needs the main thread's event loop (to start a thread), polling cannot help and the call fails after 30 s; not seen in these runs |
| WebSocket-upgrade forwarding (isolated) | ✅ | **FIXED 2026-12-16.** The isolated container never registered an upgrade handler on the host's Service Worker bridge, so a socket opened by a preview page was closed with 1011. Upgrades now go to the guest's server over RPC (`RPC.WsOpen/WsSend/WsClose`, `EVT.WsMessage/WsClose`); `tests/api-parity-browser.test.ts` "a preview page WebSocket reaches the guest server" gets `open, message:echo:ping, close` under both boots. What P28c measured, a socket opened by the **host page**, is an architectural limit (section 7) |
| brotli compression | ~ | **Decompression FIXED 2026-12-16**: Google's reference decoder in JS, 60.8 KB gzipped (92 KB minified). `brotliDecompressSync`, `brotliDecompress`, `createBrotliDecompress` and `BrotliDecompress` decode bytes Node encoded (`tests/zlib-brotli.test.ts`, and a row in the Node differential); a cut-off stream fails with Node's `unexpected end of file` / `Z_BUF_ERROR`. **Compression stays unavailable** (`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`): measured encoders cost 448 KB gzipped (the `brotli` crate built for wasm, `opt-level z` + LTO, the same at quality 1, 4 and 11) and about 500 KB (`brotli-wasm`), over the 150 KB budget |
| Long-tail corpus re-measure | ✅ | TWO seeded samples now. **P28d** (seed 280817): 240 traced, 97.6% adjusted, 3 gaps found — ALL fixed by P29. **P31c** (seed 300818): 233 traced, **96.5% adjusted**, 8 attributable = 4 native-class + 2 fixed same-session (Buffer.prototype int family; numeric `new Buffer(n)`) + 2 filed (`kaiser` spin — real Node loads it instantly; `tough-cookie` export synthesis). **P34/P35 (2026-12-13)** replaced the traced samples with a 2,000-package sample paired with real Node, on two seeds — figures in §5 |

## 7. Architectural limits (not polyfillable)

| Limit | Shared with upstream |
|---|:---:|
| Native `.node` binary modules never load | yes |
| `Atomics.wait` woken by `notify` across "threads" | yes |
| Real threads for file-mode workers need a cross-origin-isolated host. Wasm pool workers (napi-rs, emnapi) get them by default; others are cooperative on the main thread unless `WC_REAL_FILE_WORKERS=1`, because a real thread cannot listen on a port or start child processes yet | no |
| A WebSocket the host page opens to a preview URL never connects (only preview pages carry the shim that routes sockets through the Service Worker; a Service Worker cannot intercept a WebSocket handshake). Re-measured 2026-12-16 with `tests/p28c-ws-isolation.test.ts`: `timeout-15s`, guest never sees the upgrade, under the sandboxed **and** the same-realm boot | no — upstream previews are a real origin behind its servers |
| Isolation is an opaque-origin `srcdoc`, not a served cross-origin | no — and P27c found a served origin is **not** justified: the dev-server-startup gap it was meant to fix was refuted in P13a |

## 8. Verification status

Re-run for this revision at commit `0c1ff1b`, in a fresh worktree with clean
`npm ci` installs on Node 24.13.1. The default suite and the type check were
run again at `0db2008`:

| Check | Result |
|---|---|
| Full default suite | **1,798 passed, 0 failed** (197 files; 61 opt-in files skipped). It was 3,563 before the upstream-issue ledger left this repository: 1,765 of those were one consistency check per ledger row, and that file now reports a single skip naming the missing ledger. No behaviour test was removed |
| `tsc` build | clean, exit 0 |
| Runtime bundle reproduces on server | yes — the committed bundle equals a rebuild |
| Isolated dev servers (`p14c`, opt-in) | 6/6 at `0c1ff1b` — next, astro, remix, sveltekit, nuxt, qwik boot isolated and serve `GET /` → 200. nuxt's 200 was the fake page removed on 2026-12-16. Since 2026-12-18 the nuxt row requires the fixture's own page (the rows ask for each framework's marker, not just a 200) and passes, 5/5 |
| `astro-browser-boot`, `vite-hmr-browser-boot`, `e2e-template-run` (opt-in) | 1/1, 1/1, 3/3 |
| Real-stack rows (`p25`, opt-in) | git green; the rows that need a host-supplied addon are skipped with that reason when it is absent |
| Playground page, built and driven in real Chromium | 11/11: boot, Monaco + file tree, edit+save on Node and Vite templates, service worker stopped mid-session, Express, template switches, Restart, phone and tablet layouts |

**Not re-run for this revision:** the 5× gate (`scripts/gate-matrix.mjs`). Its
last full run was 2026-08-19 (P33): 5/5 green. The framework matrix in §1 is
that gate's result plus the opt-in rows named above; the build, HMR and
build-served rows were not re-measured since. One caution from that run stays
on record: an earlier loop on the same tree went 4/5, because one row's
RPC poller spawned a process per retry and hit `EAGAIN: too many processes`
(fixed by polling inside one process). A single gate run would have called
that tree green.

The default suite has no expected-fail rows left: the TLA propagation specs
that were pinned with `it.fails` became normal passing rows when P30a/P31a
landed. The gate still tracks its red rows with `it.fails`, an executable
record of defects not fixed, which reddens the moment someone fixes them.

## 9. Node.js API limits in detail

The README lists these in one line each. This is the full statement of each
limit: what happens, why, and what to use instead.

| Area | What | Why |
|------|------|-----|
| `net.createConnection` to external hosts | `ECONNREFUSED` **unless a relay is configured** — set `WC_TLS_RELAY_URL` to a TCP-over-WebSocket relay and external connections are piped through it (`WC_NET_RELAY_LOCAL=1` also routes loopback through it, for tests) | No raw TCP from the browser. Loopback (`net.createServer` + `net.connect` inside the container) works without a relay. You host the relay yourself. |
| `tls.connect` | Works **through a relay** (`WC_TLS_RELAY_URL`; `tests/tls-relay-roundtrip.test.ts`). Without one it throws an error telling you to configure it. The full `tls` API surface exists, so DB drivers load. | No raw TLS sockets in the browser. For plain HTTPS, `fetch()` needs no relay. |
| `http2` | `createServer`, `connect` throw | No HTTP/2 frame-level access from JS. Regular `http.createServer()` works. |
| `dns.lookup` / `dns.resolve*` | `lookup` resolves loopback names (`localhost` → 127.0.0.1) and returns `ENOTFOUND` for anything else; `resolve*` fail with `ENOTIMPL` | Browser has no DNS API. Domain resolution happens implicitly via `fetch` (or the relay). |
| `dgram` (UDP) | API stub: `createSocket` / `bind` / `send` / `close` succeed, but **sent data is silently dropped** and nothing is ever received | No UDP primitive in the browser. The stub only lets modules that hold an optional UDP reference (metrics agents etc.) load. |
| `cluster` | Not polyfilled | No multi-process model. Use `worker_threads` (real OS threads, see below), or real-thread `child_process.fork()` (`WC_REAL_FORK=1`), for parallel CPU-bound work. |
| `crypto.createPrivateKey` / `createPublicKey` / `sign` / `verify` | **RSA only**: PEM keys, PKCS#1 v1.5 signatures (sha256 default) — enough for JWT/JWS `RS*`. The same keys encrypt: `publicEncrypt` / `privateDecrypt` (OAEP with any hash, PKCS#1 v1.5, no padding), `privateEncrypt` / `publicDecrypt`; checked against real Node in both directions. EC / Ed25519 keys and other padding modes are not implemented | Pure-JS, not constant-time: fine for compatibility, not for protecting real secrets. Use `crypto.webcrypto.subtle` for anything sensitive or non-RSA. |
| `worker_threads` | Real OS threads (default), with cooperative-emulation fallback | `new Worker(source, { eval: true })` spawns a real Web Worker (browser, requires cross-origin-isolated context) or `node:worker_threads` Worker (Node) — SAB transfer works, cross-thread `Atomics.wait/notify` works, CPU-bound work runs in parallel. `WC_REAL_THREADS=0` forces cooperative emulation for hosts that need it. Filename-mode workers (`new Worker('./file.js')` without `eval`) are cooperative by default. **Opt-in real threads for them (browser, 2026-12-17):** with `WC_REAL_FILE_WORKERS=1` in the process env, each runs a full runtime in its own Web Worker: its own realm, globals and event loop, with `require`, `fs` and every built-in reaching the container through blocking calls to the parent (about 80–100 µs each, measured on a Node host). `Atomics.wait` works inside it. Not yet inside such a worker: `http`/`net` listen and `child_process`. Verified under both boots by `tests/real-file-worker-browser.test.ts`. |
| WebSocket from iframe → in-container server | Works via Service Worker relay: iframe-side `new WebSocket(...)` is shimmed by the SW HTML prelude and funnels `ws-open` / `ws-send` / `ws-close` through `mainPort` into `NetworkBridge.dispatchUpgrade()`. Vite HMR (`/_container/<port>/` paths) round-trips without code changes in the guest. Same-origin only — external WS hosts fall through to the platform `WebSocket`. Verified by `tests/sw-bridge-ws-upgrade.test.ts` (7 cases) and `tests/ws-shim-relay-integration.test.ts` (8 cases, full relay round-trip). |
| `child_process.fork()` — real worker_threads | Opt-in via `WC_REAL_FORK=1`. When enabled AND a real-worker spawner is registered (Phase-6 default in Node + COI browsers), fork() routes through a fresh OS thread instead of cooperative emulation. Child gets an isolated JS realm; parent+child run on separate cores in parallel (CPU-bound work overlap, matches Phase-6 parallelism bar). IPC envelopes route `process.send` / `process.on('message')` / signals / disconnect / stdout / stderr over `Worker.postMessage`. First-cut limitation: child realm has no fs/require (documented in `worker/builtins/child_process-real.md`; `require('fs')` throws `[wc:phase12]` with a clear remediation message). Default stays cooperative for backward-compat. Verified by `tests/fork-ipc-real-thread.test.ts` (10 cases) and `tests/fork-ipc.test.ts` (6 cooperative cases) — both green. |
| TypeScript / JSX / TSX (require-time) | Fully wired: pre-walk during `container.spawn` ensures every reachable .ts/.tsx/.jsx file is transformed by esbuild-wasm + cached before the kernel's sync `require()` runs. `worker/phase11-prewalk.ts` walks the import graph at executeScript entry; `worker/node-runtime.ts:1247` consults the cache + registers source maps with the stack mapper at `worker/phase11-stack-mapper.ts`. Verified by `tests/phase11-ts-passthrough-repro.test.ts` (RED→GREEN: TS+TSX execute), `tests/phase11-ts-kernel-roundtrip.test.ts` (multi-file/TSX/const-enum/`import type` cases), `tests/phase11-esbuild-cache.test.ts` (cache shape), `tests/esbuild-transform-ts-jsx.test.ts` (6-case matrix), `tests/phase11-fallback-perf.test.ts` (cold <200ms, hot <5ms, pre-walk <50ms, fallback semantics), `tests/phase11-sourcemap-stack.test.ts` (mapper unit). Guest-visible stack rewrite is the one deferred refinement. |
| `fs.symlink` / `readlink` | Real symlinks via the VFS when kernel RPC exposes `fs_symlink` / `fs_readlink`. Older kernels fall back to copy-on-symlink + EINVAL-on-readlink. | Both behaviours are safe but only the real-symlink path is link-aware. pnpm stores, `npm link`, and monorepo workspaces work with the real implementation (current default). |
| `fs.chmod` / `fs.chown` / `fs.link` / `fs.utimes` | Permissions, ownership and timestamps are not stored. `chmod` / `chown` check the path exists and throw `ENOENT` like Node; `utimes` is a no-op; `link` makes a **copy** (there are no hard links, so the two names do not share later writes) | POSIX metadata the VFS does not store. Safe for code that writes-then-stat-checks content; unsafe for code that enforces permissions or relies on link identity. |
| Shell commands (`jsh`) | The commands are `cat`, `ls`, `cp`, `mv`, `rm`, `mkdir`, `touch`, `head`, `tail`, `grep`, `wc`, `sort`, `uniq`, `cut`, `tr`, `basename`, `dirname`, `seq`, `echo`, `env`, `which`, `test` and `cd`, plus `node`, `npm`, `npx` and `git`. No `sed`, `awk`, `find`, `xargs` or `date`; no `for`/`while` loops (`tests/shell-expansion.test.ts`, `crates/shell` unit tests) | Each command is a re-implementation in the kernel; these have not been written yet. `container.setShellExecutor()` can hand unknown commands to the host |
| `child_process.execSync` / `spawnSync` | Works for shell builtins and utilities (`echo`, `ls`, `cat`, `grep`, …) via the synchronous WASM shell, with stderr apart from stdout and `>&2` / `2>&1` / `&>` redirects; npm's read-only queries answer as npm 10 does (`npm config get <key>`, `npm get`, `npm -v`, `npm root`, `npm prefix`: Next asks `npm config get registry` this way before downloading swc); **`node`, other `npm` commands and `npx` are "not found" here** (`spawnSync` gives ENOENT) | Those need the async runtime, and blocking on them would deadlock the single-threaded kernel. Use `execFile` / `spawn` + `await`. |
| Browser globals inside the guest | `window === globalThis` and a stub `document` are on the guest's global object. A module loaded the Node way that **asks** — `typeof window`, `typeof document`, and the other globals a browser has and Node lacks — is answered as Node answers, per module; a browser build (a file its package publishes only under `browser`) is not, and `exports` resolution still prefers a package's `browser` condition | **Narrowed 2026-12-13 (P35), not removed.** brotli, jQuery, `lottie-web`, `crc@0.2` and `@vkontakte/vk-bridge` now take their Node path — 5 of the 6 packages P34 named; of packages Node loads, 97.4% → 97.9% on that sample and 97.2% → 97.7% on a fresh one, no Node-loadable package lost on either. **Still different from Node:** a question put to the global object (`globalThis.document`, `global.window`) still finds the stub, so `@stitches/react` still fails; so does detection by `try { window } catch`, and code compiled at run time (`new Function`, `eval`). Unguarded use of a DOM global loads here and is a `ReferenceError` in Node — deliberate. `figlet@1.11` still resolves to its browser build (`exports` order, unchanged). `WC_DOM_GLOBALS=legacy` in a process's environment restores the old answer. |
| `AsyncLocalStorage` in code compiled at run time | Code built with `new Function` / `AsyncFunction` / `eval`, and modules loaded before the first `AsyncLocalStorage` was created (unless they name `async_hooks` themselves), lose the store after a native `await`; their global `setTimeout` is the realm's, so timer callbacks lose it too. **FIXED 2026-12-16 for code loaded from files**: every `await` there is rewritten to snapshot the stores before it and restore them on resume, and timers and `nextTick` bind the current stores. **FIXED 2026-12-20 for a direct `eval` of a string literal**: its code is instrumented as code of its own. webpack's eval devtools put every module of a dev bundle in such a string; Next.js compiles its dev server's server bundles this way, and every page of a fresh `next dev` app was a 500 ("Expected workUnitAsyncStorage to have a store"). | The engine exposes no async-context hook; the rewrite is applied when a module's source is prepared, which runtime-compiled code never goes through. Asserted in `tests/builtin-behaviour-differential.test.ts` (the harness compiles its cases with `AsyncFunction`). Next.js, Astro, SvelteKit and Remix browser boots pass with the change; Next.js boot 80.5 s before, 81.7 s after. |
| `node` command-line options | `-e` / `-p` / `--eval` / `--print` and a script path work, with Node's `process.argv` / `execArgv`. **`-r` / `--require`, `--import`, `--loader`, `--env-file`, `-C` / `--conditions`, `--watch`, `--test` are refused** (`node: bad option`). Other node options are accepted and have no effect. `process.argv[0]` is `node`, not an absolute path. | Preloads, loader hooks, env files and custom conditions are not implemented; refusing them is deliberate — running `node -r dotenv/config app.js` without the preload would look like success. TypeScript needs no loader flag here: `.ts` entry points are transpiled natively. |
| `os.cpus()` | Reports **one** CPU | Deliberate: tools size worker pools from it and guest workers are cooperative unless real threads are enabled. A package that refuses to start below two CPUs will refuse. |
| Built-in module surface | 92.4% of Node 24's 1,204 built-in members exist (`tests/builtin-surface-census.test.ts`; the 92 missing are listed in `tests/fixtures/builtin-surface-missing.json`) | What is missing is mostly surface with nothing to put behind it here: `cluster`, crypto key generation / DH / ECDH / X509 classes, zstd, `inspector`, and internals. In the top 400 npm packages the only remaining uses found are feature tests (axios and undici check for zstd) or code paths that need the missing capability itself. Missing members are absent rather than stubbed, so they fail at the call site. |

All other Node.js built-ins (`fs`, `path`, `stream`, `events`, `child_process`, `http`, `crypto` hashing/ciphers/random, `util`, `zlib` sync+async, `buffer`, `readline`, `net` loopback, `os`, `vm`, `url`, `querystring`, `assert`, `async_hooks`, `perf_hooks`, `timers`) are implemented.
