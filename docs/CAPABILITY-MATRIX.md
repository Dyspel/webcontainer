# Capability matrix — everything, one page (2026-08-18, P29)

Every claim here is either backed by a gated test or explicitly marked as
unmeasured. Verified at commit `e5f464c8`. Legend used throughout:

**✅** gated green (re-run 5× per change) · **❌** measured red, repro on file ·
**⏸️** parked (investigated, mechanism not closed) · **➖** never tested, not
claimed · **~** partial / qualified · **+** extension beyond upstream

---

## 1. Frameworks — 42 cells

| | vite | next | remix | sveltekit | astro | nuxt | qwik |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **Dev boot + serve** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Build (artifacts)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Isolated serve (default boot)** | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **Dev HMR** | ✅ | ✅ | ✅ | ✅ | ✅ | ⏸️ | ⏸️ |
| **HMR under isolation** | ✅ | ✅ | ✅ | ✅ | ✅ | ➖ | ➖ |
| **Build output served** | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ | ✅ |

**37 green · 2 parked · 2 untested · 1 red.** Counted programmatically, not by
eye — the summary line was wrong once (3/4 vs the actual 2/5).

This is seven curated fixtures. It is the deepest evidence in the repo and it
is **not** the same thing as parity.

## 2. Real-stack tool ports — the software Dyspel actually runs

Every row asserts a **computed** answer; a version banner proves the
dispatcher, not the tool. Gated: `p25-real-stack.test.ts`.

| Tool | Status | Evidence |
|---|:---:|---|
| **git** | ✅ | init→add→commit→rev-parse→log, real 40-hex sha |
| **forge** | ✅ | real compile; `Counter.json` with `0x60…` bytecode via EVM wasm |
| **cast** | ✅ | `to-hex 255 → 0xff` exact; keccak 64-hex |
| **anvil** | ✅ | `chain-id 31337`, `block-number 0` (host-side instance registry, not a bridged listener) |
| **era (anvil-zksync)** | ✅ | EraVM wasm in-container; `eth_chainId 0x10e`, `eth_blockNumber 0x0` |
| **cc-wasm (Claude Code CLI)** | ✅ | `boot(term, opts)` renders the real TUI in-container — ANSI title, box frame, `v1.0.0-wasm`, welcome + `/init`. **Offline only**; an authenticated session is unmeasured |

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
| ESM AST transform (dynamic import, import.meta, TLA) | ~ | a module *containing* TLA is wrapped correctly; async-ness is **not propagated** to static importers — see §6 |
| `node:*` builtins (~25) | ~ | present; correctness varies by module |
| package.json `imports` (`#`-subpath) | ✅ | exact + **pattern** keys (`#src/*`) + conditionals, reusing the exports resolver's matcher. Fixed P29a; `@wisemen/nestjs-nats` loads |
| `fs.Dirent` as a constructor | ✅ | was a TypeScript type only, so `fs.Dirent` was `undefined` and `class X extends fs.Dirent` threw. Real class, prototype predicates, full Node surface; readdir returns instances. Fixed P29b; `@nodelib/fs.walk` loads |
| `node:sqlite` (DatabaseSync over sql.js) | ✅ | kernel extension for cc-wasm |
| Host `ShellExecutor` hook | ✅ | kernel extension for cc-wasm |
| `createFetchIpcBridge` | ✅ | kernel extension for cc-wasm |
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

## 6. Open — what is actually missing

| Item | State | Note |
|---|:---:|---|
| **Static import doesn't await a TLA dependency** | ❌ | The one red. Binding arrives `undefined` instead of throwing, so damage surfaces far from the cause. Hits any package whose statically-imported dep uses top-level await. **Two attempts, both reverted.** P28a decided inside the transform: a per-module guard cannot tell a deferred dependency from a cycle among deferred ones. P29d moved the decision to the LOADER, which does own a wait-graph — and still deadlocked, because that graph only holds edges `awaitDeps` creates: a module's own top-level `await` is opaque, so a cycle through one is invisible (measured `WAIT=53`, `SKIP-CYCLE=0`, frozen build log). Closing it means instrumenting the await itself. `P27d-tla-static-import.md`, `P28a-async-propagation-blocked.md`, `P29d-loader-graph-blind-spot.md` |
| nuxt dev HMR | ⏸️ | 8 mechanisms refuted, 4 because the instrument was the artifact |
| qwik dev HMR | ⏸️ | P27b + **P28b**: guest reads new bytes; an in-container write fares identically; the edited file IS watched and DOES fire (6 events, 2 reaching 9–11 subscribers). fs visibility, the host-write→watcher bridge, registration, firing and delivery are all exonerated — the failure is at or after vite's own listener. The chokidar patch cannot attach (vite 6 bundles it). Cause **not** claimed shared with nuxt |
| nuxt / qwik HMR under isolation | ➖ | blocked only by their same-realm HMR |
| WebSocket-upgrade forwarding (isolated) | ❌ | **measured P28c**: preview HTTP works (200, guest body, shell rejected) but the upgrade never reaches the guest and the client hangs — no error, no close code. Does not affect the matrix (HMR-under-isolation is 5/7 green because those rows assert the edit is *served*), but a live in-page WS client would hang rather than degrade. `P28c-ws-isolation-measured.md` |
| brotli compression | ~ | `createBrotliCompress` throws by design (no cross-browser `CompressionStream` brotli); gzip/deflate real |
| Long-tail corpus re-measure | ✅ | **P28d (2026-08-17)**: seeded 300-sample (seed 280817), 240 traced — RAW 86.3%, parity-adjusted **97.6%**, **5 attributable** (2 native-arch bindings, plus 3 NEW gaps, **2 FIXED in P29**: `#`-subpath `imports` (P29a) and `fs.Dirent` (P29b); `listr2` open). Bounded, never a full sweep. `P28d-corpus-sample.md` |
| cc-wasm authenticated session | ➖ | offline boot proven; network round trip unmeasured |

## 7. Architectural limits (not polyfillable)

| Limit | Shared with upstream |
|---|:---:|
| Native `.node` binary modules never load | yes |
| `Atomics.wait` woken by `notify` across "threads" | yes |
| Real threads only for `{eval:true}` string workers | no |
| Binary snapshot interchange (`export`+`mount` round trip) | by design |
| Isolation is an opaque-origin `srcdoc`, not a served cross-origin | no — and P27c found a served origin is **not** justified: the dev-server-startup gap it was meant to fix was refuted in P13a |

## 8. Verification status

| Check | Result |
|---|---|
| Full suite (binyu@server) | **3312 passed, 4 expected fail, 0 failed** (185 files) |
| `tsc --noEmit` | clean, exit 0 |
| Runtime bundle reproduces on server | `DIRTY=0` |
| Gate ×5 | **5/5 green** — 72 passed, 0 failed, 1 expected fail, 1 skipped each |

The 4 suite "expected fail" are P28a's pinned propagation spec. The gate's 1 is
the sveltekit build-serve row. Both are `it.fails`: an executable record of
defects we have NOT fixed, which redden the moment someone fixes them.

An earlier gate loop on this same tree went **4/5** — run 1's era row hit
`EAGAIN: too many processes`, because the RPC poller spawned a process per
retry and P27d had raised the retry budget to 60. Fixed by moving the poll
inside one process (2 spawns per row, not 120). Recorded because a single gate
run would have called that green.

The "1 expected fail" is the sveltekit row tracked via `it.fails`: if the TLA
defect is fixed and the row silently goes green, the gate reddens and forces
the docs to be updated.
