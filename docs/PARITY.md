# StackBlitz parity — honest scoreboard

A capability-by-capability comparison of this codebase against the
StackBlitz `@webcontainer/api` runtime. **This table grades claim
strength, not vibes.** Rewritten 2026-07-08 to replace the previous
all-✓ table, which overstated coverage that the HMR ledger and the
mega-matrix numbers in this same repo contradict.

For the unvarnished distance-to-StackBlitz estimate, read
[`real_roadmap.md`](../real_roadmap.md) ("~50k–100k engineer-hours
behind"). For what changed in this credibility pass and how it was
verified, read [`docs/GRADE.md`](GRADE.md).

## Legend — what a mark means

| Mark | Meaning |
| ---- | ------- |
| **✓** | Asserted by a test that runs in the **default** `vitest run` (no opt-in env gate). |
| **◐** | Real assertion exists but only runs **opt-in** (`WC_RUN_BROWSER_BOOT=1` / `WC_FRAMEWORK_BOOT=1`), and/or requires Playwright + Chromium + fixtures. Not proven by the default suite. |
| **~** | Partial / inconclusive / behavior diverges from upstream. |
| **✗** | Known broken or not implemented. |

"Claim strength" tiers, weakest → strongest:
`require()-loads` (imports without throwing) ‹ `200-on-/` (serves one
HTTP 200 with HTML) ‹ `runs-correctly` (routing / SSR / API / HMR
actually work).

## Public API surface (`@webcontainer/api` drop-in)

Default-suite evidence: `tests/stackblitz-parity-api.test.ts`,
`tests/stackblitz-parity-process.test.ts`,
`tests/auth-loggedin-contract.test.ts` (all run in `vitest run`).

| Member | Status | Notes / evidence |
| ------ | :----: | ---------------- |
| `boot` / `teardown` / `workdir` / `path` | ✓ | parity-api teardown-invariants |
| `mount(tree)` | ✓ | parity-api |
| `mount(binary snapshot)` | ✗ | **Unsupported — throws.** We cannot consume StackBlitz's opaque `@webcontainer/snapshot`; we no longer accept JSON-bytes-in-disguise. parity-api "binary snapshot input" |
| `fs` read/write/readdir(+Dirent)/mkdir/rm/rename | ✓ | filesystem tests; Dirent shape matches |
| `fs.watch` | ~ | Host-synthesized from `container.fs.*` writes, **not** a real VFS inotify; guest-process direct writes don't fire host watchers |
| `spawn` (cmd/args, `.output`/`.input`/`.exit`/`.kill`/`.resize`) | ✓ | parity-process |
| `spawn({ output: false })` | ✓ | **Fixed this pass** — now suppresses output (was silently ignored). parity-process spawn-options |
| `spawn({ terminal: {cols,rows} })` | ✓ | **Fixed this pass** — honored at spawn (was hardcoded 80×24). parity-process spawn-options |
| `export({format:'json'\|'zip'})` | ✓ | zip is a real stored-PK encoder. parity-api |
| `export({format:'binary'})` | ✗ | **Unsupported — throws** (was JSON-bytes mislabeled as a snapshot). parity-api |
| `on('server-ready'\|'port'\|'error'\|'preview-message')` | ✓ | parity-api |
| preview URL format | ~ | `/_container/{port}/` path proxy, **not** StackBlitz's `{port}--hash.webcontainer-api.io` subdomain; host-matching consumers break |
| `auth.*` / `configureAPIKey` | ~ | Non-functional self-hosted stub (no OAuth peer). `loggedIn()` now **resolves** (was a never-settling promise that deadlocked callers). auth-loggedin-contract |
| `setPreviewScript` | ✓ | applied on the SW request path |
| `bootIsolated` / `getPersistence` / server-resident / EIP-1193 | + | **Extensions beyond** the StackBlitz surface (not drop-in members) |

## Framework dev servers

The single most-corrected section. "Boots and serves a 200 on `/`" is
**not** the same as "usable dev server": HMR (edit → reload) is the
feature developers actually need, and it is broken or unproven on most
frameworks here.

| Framework | Boot → 200 on `/` | Dev HMR (edit→reload) | `npm run build` | Evidence (re-verified 2026-07-08, DEV-SIMULATION.md) |
| --------- | :---------------: | :-------------------: | :-------------: | -------- |
| **Vite+React** | ✓ (default) | ◐ works (opt-in) | ✓ **production build works** (B7 FIXED: rollup→@rollup/wasm-node; 624 modules→dist/) | `vite-browser-boot.test.ts` (default, 200); `realapp-browser-boot.test.ts` (router+zod+HMR); `vite-build-browser-boot.test.ts` (**build ✓**, opt-in) |
| **Next.js** | ✓ (`/`, `/item/42` gSSP, `/api/hello`, `/about`) | ✓ (`hmrOk`, ~1.0s) | ✗ webpack fails (B10; needs WASM flag B9) | `nextjs-browser-boot.test.ts` (default, 200); `next-build-browser-boot.test.ts` (build B9/B10) |
| **SvelteKit** | ◐ works (200) | ◐ **works** (hmrOk 1004ms) | ~ rollup bundling works (B7 generalizes; server output emitted); blocked by B14 (adapter ESM-chunk analysis) | boot+HMR `sveltekit-browser-boot.test.ts`; **load() + `+server.js` endpoint + form actions proven** `sveltekit-tier23-browser-boot.test.ts` / `sveltekit-actions-browser-boot.test.ts` (opt-in) |
| **Astro** | ◐ works (200, bodyLen=264) | ✗ (`hmrOk=false`) | ✗ untested | `astro-browser-boot.test.ts` (opt-in); DEV-SIMULATION B4 |
| **Remix** | ◐ works (200, bodyLen=1129) | ✗ (`hmrOk=false`) | ✗ untested | `remix-browser-boot.test.ts` (opt-in); DEV-SIMULATION B5 |
| **Qwik** | ✗ **dev server fails at start** | ✗ | ✗ | `qwik-browser-boot.test.ts` (opt-in); `qwik.wasm.cjs` resolves against `.vite-temp` (DEV-SIMULATION B6) |
| **Nuxt** | ◐ | ~ (inconclusive) | ✗ untested | `nuxt-browser-boot.test.ts` (opt-in); HMR probe fields never landed |

Legend for `npm run build`: **B2 fix** (compound-script `.bin` resolution)
means the build command now *starts* correctly on every framework; ✗
untested = no build has been driven to completion yet (the frontier).

Note: the in-realm `tests/e2e-framework-boot.test.ts` "all-7" matrix is
opt-in (`WC_FRAMEWORK_BOOT=1`) **and** reads fixtures from a machine-local
directory that is not in the repo; absent fixtures it now **skips loudly**
(never silently passes) and is **not** cited as evidence above.

## npm `require()` parity — raw and tiered, no projections

"Pass" in every mega-matrix run means one thing: **`require(pkg)`
returned without throwing**, in a **Node-hosted kernel simulation**, with
`--ignore-scripts` (postinstall never ran, native bindings never built).
It is the weakest defensible signal of compatibility — it does not mean
the package runs correctly.

| Corpus | **Raw** pass (`require()` didn't throw) | "Kernel-capability" (excludes hangs + no-CJS-entry) |
| ------ | :-------------------------------------: | :-------------------------------------------------: |
| top-1,000 | 95.85% (924/964 non-skip) | ~93% |
| top-8,000 | **55.34%** (4,427/8,000) | — |
| top-25,000 | **57.52%** raw / 64.45% determinate | 85.33% |
| top-100,000 | **43.2%** (11,968/27,708 probed) | — |

Exclusions applied to reach the "kernel-capability" column, stated
plainly: **uninterruptible `require()` hangs** (CPU-spin/blocking,
~44% of one sample's failures) and **no-CJS-entry** packages
(ESM-only / bin-only / types-only / wasm — ~22% of the deep tail).
These are structural, not kernel bugs — but they are **removed from the
denominator**, so the 85% is a conditional rate, not the rate a user
sees. The raw rate falls monotonically as the corpus broadens
(95.85% → 55% → 43%); the high numbers come from the download-weighted
head, dominated by trivial utilities that import anywhere. Systematic
non-starters: native/binary modules (`sharp`, `canvas`,
`better-sqlite3`, rollup/swc arch bindings), postinstall-dependent
packages, daemon/spawn-heavy tooling, `>50MB` VFS writers.
Full methodology, the raw-vs-tiered table, and every projection flagged:
**[`docs/REQUIRE-PARITY.md`](REQUIRE-PARITY.md)**. Sources:
`docs/STACKBLITZ-PARITY-2026-06-14.md`, `docs/MEGA-MATRIX-*`. **No 100k-scale ≥85% figure has ever been
measured raw**; where earlier docs show one it is a projection.

## Genuine strengths (verified)

| Capability | Status | Evidence |
| ---------- | :----: | -------- |
| SharedArrayBuffer + Atomics (COOP/COEP) | ✓ | `tests/sab-availability.test.ts` (5) |
| Crypto RS256 sign/verify byte-identical to Node | ✓ | `tests/stackblitz-parity-builtins.test.ts` (reverse-interop asserted) |
| ESM AST transform (dynamic import, import.meta, TLA) | ✓ | `tests/esm-transform.test.ts` (acorn-based, not regex) |
| CJS↔ESM interop (`default` / `__esModule`) | ✓ | esbuild-stub synthesis |
| `child_process.fork` + IPC (parent/child `send`/`message`) | ✓ | `tests/fork-ipc.test.ts` (6) — cooperative fork, shared realm |
| `node:*` builtins (~25) | ~ | present; correctness varies by module |

## Known limits (architectural, not polyfillable)

- **Isolation is opt-in, not default.** `WebContainer.boot()` runs guest
  code in the **host page's JS realm** (`new Function`). Untrusted/AI
  code requires `bootIsolated()` (opaque-origin iframe). This is the
  **inverse** of StackBlitz's safe-by-default posture. See the README
  security section.
- **Real threads only for `{eval:true}` string workers.** A `worker.js`
  file that `require()`s modules stays **cooperative on the main event
  loop** and blocks it. `worker/builtins/worker_threads.ts` documents
  this precisely; the "default-on real OS threads" phrasing elsewhere
  overstates it.
- **Native `.node` binary modules never load** (shared with StackBlitz).
- **`Atomics.wait` blocking-on-notify across "threads"** cannot work —
  no real second OS thread (shared with StackBlitz).
- **Binary snapshot interchange** with StackBlitz is unsupported (both
  `export` and `mount`, by design — see API table).

## SharedArrayBuffer detail

Host page must send `COOP: same-origin` + `COEP: require-corp`. Works:
`new SharedArrayBuffer`, typed-array views, the full `Atomics` op set,
`Atomics.wait(...) → 'timed-out'`, `structuredClone` sharing, worker
`postMessage({sab})`. Does not work (same limit as StackBlitz):
`Atomics.wait` woken by `Atomics.notify` from another "thread" —
cooperative worker, no real second thread. `tests/sab-availability.test.ts`.
