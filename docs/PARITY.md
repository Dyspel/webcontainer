<!-- gate:matrix verified: 2026-07-28T00:41:05Z | 13 rows passed -->
# StackBlitz parity — honest scoreboard

> **Full item-by-item 1:1 contract:** [`docs/PARITY-CONTRACT.md`](PARITY-CONTRACT.md) — the single source of truth (every `@webcontainer/api` method/option/event with a status + test link). This page is the narrative summary.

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
| `mount(binary snapshot)` | ✓ | Consumes StackBlitz's real `@webcontainer/snapshot` wire format (msgpack `{d,f,c}` — not opaque). A GENUINE upstream snapshot mounts through the WASM kernel; snapshot-interchange.test.ts (P2a) |
| `fs` read/write/readdir(+Dirent)/mkdir/rm/rename | ✓ | filesystem tests; Dirent shape matches |
| `fs.watch` | ✓ | Real VFS events — the host subscribes to the cross-realm watch bridge, so a spawned guest process's `fs.writeFileSync` fires host `fs.watch` listeners; fs-fidelity-p2b.test.ts (P2b) |
| `spawn` (cmd/args, `.output`/`.input`/`.exit`/`.kill`/`.resize`) | ✓ | parity-process |
| `spawn({ output: false })` | ✓ | **Fixed this pass** — now suppresses output (was silently ignored). parity-process spawn-options |
| `spawn({ terminal: {cols,rows} })` | ✓ | **Fixed this pass** — honored at spawn (was hardcoded 80×24). parity-process spawn-options |
| `export({format:'json'\|'zip'})` | ✓ | zip is a real stored-PK encoder. parity-api |
| `export({format:'binary'})` | ✓ | Emits the real `@webcontainer/snapshot` format; the GENUINE upstream `@msgpack/msgpack` decoder reads our bytes. snapshot-interchange.test.ts (P2a) |
| `on('server-ready'\|'port'\|'error'\|'preview-message')` | ✓ | parity-api |
| preview URL format | ~ | 3 formats offered + tested (path/subdomain/localhost); **not** StackBlitz's literal `{port}--hash.webcontainer-api.io` host — needs a wildcard domain StackBlitz owns + edge router, unavailable to any self-host. docs/repros/P2c-preview-url-host.md |
| `auth.*` / `configureAPIKey` | ~ | Non-functional self-hosted stub (no OAuth peer). `loggedIn()` now **resolves** (was a never-settling promise that deadlocked callers). auth-loggedin-contract |
| `setPreviewScript` | ✓ | applied on the SW request path |
| `bootIsolated` / `getPersistence` / server-resident / EIP-1193 | + | **Extensions beyond** the StackBlitz surface (not drop-in members) |

## Framework dev servers

The single most-corrected section. "Boots and serves a 200 on `/`" is
**not** the same as "usable dev server": HMR (edit → reload) is the
feature developers actually need, and it is broken or unproven on most
frameworks here.

| Framework | Boot → 200 on `/` | Dev HMR (edit→reload) | `npm run build` | Evidence (re-verified **2026-07-26 on binyu@server**, real Chromium, committed `demo/*.zip` fixtures) |
| --------- | :---------------: | :-------------------: | :-------------: | -------- |
| **Vite+React** | ✓ (default) | ◐ **works** (opt-in; re-verified 2026-07-26: realapp 25.9s + vite-hmr 30.9s, edit marker served) | ✓ **production build works** (B7 FIXED: rollup→@rollup/wasm-node; 624 modules→dist/) | `vite-browser-boot.test.ts` (default, 200); `realapp-browser-boot.test.ts` (router+zod+HMR); `vite-hmr-browser-boot.test.ts`; `vite-build-browser-boot.test.ts` (**build ✓**, opt-in) |
| **Next.js** | ✓ (`/`, `/item/42` gSSP, `/api/hello`, `/about`) | ✓ (`hmrOk`, ~1.0s) | ✓ **production build completes** (2026-07-27: exit 0, BUILD_ID, server+static, full manifests, 77s — B10 FIXED; still needs the B9 WASM launch flag) | `nextjs-browser-boot.test.ts` (default, 200); `next-build-browser-boot.test.ts` (build B9/B10) |
| **SvelteKit** | ◐ works (200, re-verified 2026-07-26) | ◐ **works** (hmrOk 1012ms, re-verified 2026-07-26) | ~ **B14 FIXED** (small-ESM AST gate, 2026-07-26): build passes analyse.js, 146 modules transformed, server bundle emitted; now stalls in client-bundle chunk rendering (B15, no error/no exit) — red/green tracker `sveltekit-build-browser-boot.test.ts` | boot+HMR `sveltekit-browser-boot.test.ts`; **load() + `+server.js` endpoint + form actions proven** `sveltekit-tier23-browser-boot.test.ts` / `sveltekit-actions-browser-boot.test.ts` (opt-in) |
| **Astro** | ◐ works (200, bodyLen=264) | ✗ (`hmrOk=false`; events delivered, no rebuild — B4) | ✗ untested | **re-driven 2026-07-27** with correct budgets: boot 200 in 43s, HMR still false — NOT a harness artifact | `astro-browser-boot.test.ts` (opt-in); docs/repros/B4 |
| **Remix** | ◐ works (200, bodyLen=1129) | ✗ (`hmrOk=false` — B5) | ✗ untested | **re-driven 2026-07-27**: boot 200 in 87s, HMR still false — NOT a harness artifact | `remix-browser-boot.test.ts` (opt-in); docs/repros/B5 |
| **Qwik** | ✗ **dev server fails at start** (**re-driven 2026-07-27**, 113s budget — still no port/200; NOT a harness artifact) | ✗ | ✗ | `qwik-browser-boot.test.ts` (opt-in); `qwik.wasm.cjs` resolves against `.vite-temp` (docs/repros/B6) |
| **Nuxt** | ◐ works (200, **re-driven 2026-07-27**, 17.3s) | ~ **unmeasured** — the harness reports no HMR fields at all, so this is an absent probe, not a failing one | ✗ untested | `nuxt-browser-boot.test.ts` (opt-in); HMR probe fields never landed |

Legend for `npm run build`: **B2 fix** (compound-script `.bin` resolution)
means the build command now *starts* correctly on every framework; ✗
untested = no build has been driven to completion yet (the frontier).

**P5b re-drive note (2026-07-27).** After `next build` turned out to have been
succeeding for months behind three harness defects (a 30 s `waitForFunction`
cutoff, a stdout `pipe()` throw, and a `ProcessExitError` leaking into the
host page), every remaining ✗/~ framework row was re-driven with corrected
budgets to see whether it too was measuring the harness. **It was not.** Qwik
boot, Astro HMR and Remix HMR fail for real; Nuxt HMR is *unmeasured* rather
than failing — its harness never reports HMR fields. Next was the exception,
not the rule, and these marks stand on their own evidence.

**P1 default-flip note (2026-07-26):** since `boot()` became isolated-by-default
(P1), dev-server pipelines must opt into `boot({isolation:'same-realm'})` —
the demo pages driving these tests now do, which is what restored the
matrix above to green (they had silently started booting into the opaque
sandbox and hitting the documented `P1c-vite-opaque-isolation.md` limit).

Note: the in-realm `tests/e2e-framework-boot.test.ts` matrix is opt-in
(`WC_FRAMEWORK_BOOT=1`) and **self-provisioning** as of P3a: fixtures
extract on demand from the repo-committed `demo/*-test.zip` archives (no
machine-local directory; `WC_FRAMEWORK_FIXTURES` optional override; skips
are always `ctx.skip` with a reason).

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

- **Isolation IS the default (as of P1, 2026-07-18).** In a browser realm
  `WebContainer.boot()` runs the container in a **sandboxed opaque-origin
  iframe** by default — attacker code cannot read host cookies, storage,
  DOM, or same-origin fetch (proven: `tests/isolation-escape-probe.test.ts`,
  server chromium). `boot({ isolation: 'same-realm' })` (alias `'none'`) is
  the explicit host-realm opt-in; Node has no DOM so it runs same-realm
  (documented, not silent). The isolated proxy shares the full public API
  (fs/mount/spawn/on/setPreviewScript/getPersistence/fs.watch — all bridged
  over RPC; `parity-typecheck._IsolatedSharesPublicApi` is tsc-enforced).
  The runtime is self-contained: the guest bundle + kernel/esbuild wasm
  ship in-package and are handed to the sandbox over postMessage (no guest
  fetch; CSP `connect-src` defaults to host-origin + npm registry only).
  **Limits under the opaque sandbox:** WebSocket-HMR is not forwarded (~),
  and a full dev-server (vite) does not reach its ready banner
  (`docs/repros/P1c-vite-opaque-isolation.md`) — upstream StackBlitz avoids
  both by running the container on a *served cross-origin* rather than an
  opaque `srcdoc`; a served-origin isolation mode is future work.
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
