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
| **Dev boot + serve** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| **Build (artifacts)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| **Isolated serve (default boot)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |
| **Dev HMR** | ✅ | ✅ | ✅ | ✅ | ✅ | ⏸️ | ⏸️ | ➖ |
| **HMR under isolation** | ✅ | ✅ | ✅ | ✅ | ✅ | ➖ | ➖ | ❌ |
| **Build output served** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ |

**38 green · 2 parked · 3 untested · 5 red.** Counted programmatically
(`node scripts/tally-parity-matrix.mjs`), not by eye — the summary line was
wrong once (3/4 vs the actual 2/5).

The seven original columns are unchanged and still ZERO red. All five reds are
the new **vite8** column, and all five are the same wall: rolldown's threaded
wasm blocks on `Atomics.wait` in a pool worker that runs cooperatively on the
browser main thread. Five earlier walls were found and fixed to get there —
the binding itself now loads with all 79 exports.

This is eight curated fixtures. It is the deepest evidence in the repo and it
is **not** the same thing as parity.

## 2. Real-stack tool ports — the software Dyspel actually runs

Every row asserts a **computed** answer; a version banner proves the
dispatcher, not the tool. Gated: `p25-real-stack.test.ts`.

| Tool | Status | Evidence |
|---|:---:|---|
| **git** | ✅ | init→add→commit→rev-parse→log, real 40-hex sha |
| **era (anvil-zksync)** | ✅ | EraVM wasm in-container; `eth_chainId 0x10e`, `eth_blockNumber 0x0` |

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
| `node:*` built-in surface | ~ | census against Node 24, every export of every built-in module: **212 of 1,204 members missing** (was 505 before 2026-12-13). Presence and kind only, a ratchet in `builtin-surface-census.test.ts`; behaviour still varies by module |
| Browser-only globals as a Node-way module sees them | ~ | **P35.** `typeof window` / `document` / `self` / `XMLHttpRequest` … answers `"undefined"` per module, as in Node; browser builds are untouched and nothing is removed from the global object. Still differs from Node: reads of `globalThis.document`, `try/catch` detection, code compiled at run time. `WC_DOM_GLOBALS=legacy` restores the old behaviour |
| `AsyncLocalStorage` | ~ | subclassable, `run()` via `getStore()`/`enterWith()`; the store is **lost across a native `await`** (known, asserted gap) |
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
| nuxt dev HMR | ⏸️ | 8 mechanisms refuted, 4 because the instrument was the artifact |
| qwik dev HMR | ⏸️ | P27b + **P28b**: guest reads new bytes; an in-container write fares identically; the edited file IS watched and DOES fire (6 events, 2 reaching 9–11 subscribers). fs visibility, the host-write→watcher bridge, registration, firing and delivery are all exonerated — the failure is at or after vite's own listener. The chokidar patch cannot attach (vite 6 bundles it). **P32a: transforms are FRESH** (the re-transform reads the new bytes, marker present, zero cache hits) and the page still serves the old render — the named remaining layer is the SSR module runner's evaluated-modules cache and its transport-delivered invalidation. Cause **not** claimed shared with nuxt |
| nuxt / qwik HMR under isolation | ➖ | blocked only by their same-realm HMR |
| vite 8 / rolldown (whole column) | ❌ | **P33, 2026-08-19.** Five walls found and FIXED — our native-parser intercept swallowing `@rolldown/binding-wasm32-wasi` (two sites), both >8MB wasm ceilings, the pool worker's own instantiate, and the worker file hook applying no package patches. The binding loads with all 79 exports. The sixth is architectural: rolldown's wasm is a THREADED build whose pool thread bodies block on `Atomics.wait`, and napi-rs builds that pool from a filename-mode `worker_threads` Worker — cooperative here, so it runs on the browser main thread where blocking is illegal. Needs real OS-thread WASI workers (a module loader inside the worker realm) |
| WebSocket-upgrade forwarding (isolated) | ❌ | **measured P28c**: preview HTTP works (200, guest body, shell rejected) but the upgrade never reaches the guest and the client hangs — no error, no close code. Does not affect the matrix (HMR-under-isolation is 5/7 green because those rows assert the edit is *served*), but a live in-page WS client would hang rather than degrade (`tests/p28c-ws-isolation.test.ts`) |
| brotli compression | ~ | `createBrotliCompress` throws by design (no cross-browser `CompressionStream` brotli); gzip/deflate real |
| Long-tail corpus re-measure | ✅ | TWO seeded samples now. **P28d** (seed 280817): 240 traced, 97.6% adjusted, 3 gaps found — ALL fixed by P29. **P31c** (seed 300818): 233 traced, **96.5% adjusted**, 8 attributable = 4 native-class + 2 fixed same-session (Buffer.prototype int family; numeric `new Buffer(n)`) + 2 filed (`kaiser` spin — real Node loads it instantly; `tough-cookie` export synthesis). **P34/P35 (2026-12-13)** replaced the traced samples with a 2,000-package sample paired with real Node, on two seeds — figures in §5 |

## 7. Architectural limits (not polyfillable)

| Limit | Shared with upstream |
|---|:---:|
| Native `.node` binary modules never load | yes |
| `Atomics.wait` woken by `notify` across "threads" | yes |
| Real threads only for `{eval:true}` string workers | no |
| Isolation is an opaque-origin `srcdoc`, not a served cross-origin | no — and P27c found a served origin is **not** justified: the dev-server-startup gap it was meant to fix was refuted in P13a |

## 8. Verification status

Re-run for this revision at commit `8cc8b57`, in a fresh worktree with clean
`npm ci` installs on Node 24.13.1. The default suite and the type check were
run again at `375fbf1`:

| Check | Result |
|---|---|
| Full default suite | **1,798 passed, 0 failed** (197 files; 61 opt-in files skipped). It was 3,563 before the upstream-issue ledger left this repository: 1,765 of those were one consistency check per ledger row, and that file now reports a single skip naming the missing ledger. No behaviour test was removed |
| `tsc` build | clean, exit 0 |
| Runtime bundle reproduces on server | yes — the committed bundle equals a rebuild |
| Isolated dev servers (`p14c`, opt-in) | 6/6 — next, astro, remix, sveltekit, nuxt, qwik boot isolated and serve `GET /` → 200 |
| `astro-browser-boot`, `vite-hmr-browser-boot`, `e2e-template-run` (opt-in) | 1/1, 1/1, 3/3 |
| Real-stack rows (`p25`, opt-in) | git + era green; forge/cast/anvil green where the host supplies the forge-lite addon, skipped with that reason otherwise |
| Playground page, built and driven in real Chromium | 11/11: boot, Monaco + file tree, edit+save on Node and Vite templates, service worker stopped mid-session, Express, template switches, Restart, phone and tablet layouts |

**Not re-run for this revision:** the 5× gate (`scripts/gate-matrix.mjs`). Its
last full run was 2026-08-19 (P33): 5/5 green. The framework matrix in §1 is
that gate's result plus the opt-in rows named above; the build, HMR and
build-served rows were not re-measured since. One caution from that run stays
on record: an earlier loop on the same tree went 4/5, because the era row's
RPC poller spawned a process per retry and hit `EAGAIN: too many processes`
(fixed by polling inside one process). A single gate run would have called
that tree green.

The default suite has no expected-fail rows left: the TLA propagation specs
that were pinned with `it.fails` became normal passing rows when P30a/P31a
landed. The gate still tracks its red rows with `it.fails`, an executable
record of defects not fixed, which reddens the moment someone fixes them.
