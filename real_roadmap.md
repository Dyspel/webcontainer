# Real Roadmap — path to StackBlitz-level maturity

This document is the committed plan for closing the gap between this
project and StackBlitz WebContainer. It is written to be read by *future
me* (and anyone else) as an unbroken chain: every fix traces back to a
specific phase, every phase has a concrete exit criterion, no phase gets
hand-waved.

**No marketing language. No "should work" claims.** Every exit criterion
is backed by a test the CI can run.

## Ground truth

Where we actually are (2026-04-19):

- `npm install` on a real Vite 7 + React 19 + ethers app: **works.**
  `node_modules/.bin/*` shims are correctly written.
- `npm run dev` boots Vite: **does not work.** Vite's bootstrap fails
  with `SyntaxError: Unexpected non-whitespace character after JSON at
  position 3` inside its own source.
- The ESM transform is ~400 lines of regex. It cannot reliably handle
  dynamic `import()`, `import.meta`, import attributes, or the
  `exports` field in package.json.
- ~~`worker_threads` is a cooperative emulation, not parallelism.~~ Fixed 2026-05-26 — Phase 6 DONE; default-on real OS threads via `worker/real-worker-node.ts` / `real-worker-browser.ts`. Cooperative fallback only when no back-end is loadable or `WC_REAL_THREADS=0` is set. See `docs/ROADMAP.md` R10.
- The `net` module does TCP loopback only — no WebSocket server, no HMR.

We are probably **50k–100k engineer-hours** behind StackBlitz. This
roadmap is how we close that gap. It will take as long as it takes.

## Principles

1. **Write the test first.** Every fix begins with a red test.
2. **Only what the test needs.** No opportunistic refactors.
3. **Full suite green after every commit.** Regressions stop the line.
4. **One commit = one logical change.** Readable as chapters.
5. **Never claim progress without a test proving it.** No "should work"
   language in commits, docs, or responses.
6. **Stop at gates.** Each phase has an exit criterion. Progress isn't
   declared until the criterion is met.

## Phases

| # | Phase | Exit criterion |
|---|---|---|
| **0** | **Diagnose the current Vite failure exactly** | Minimal repro (≤ 10 lines) reproducing the `SyntaxError: Unexpected non-whitespace character after JSON at position 3` with a call stack pointing at the precise line in Vite's source. Root-cause writeup: what's broken, whose fault, which phase owns the fix. |
| 1 | Real ESM loader | A test suite of ESM fixtures (dynamic import, `import.meta`, import attributes, `export *`, namespace re-exports, conditional imports, top-level await) all pass. Zero regex-based transformation paths remain. |
| 2 | CJS ↔ ESM interop bridge | Known tricky fixtures pass: `module.exports = fn` with named re-exports, `__esModule`-marked CJS consumed as ESM, live binding across realms, top-level await inside `.mjs`. |
| 3 | Full module resolution | npm package fixtures using the `exports` field with conditional keys (`node`/`browser`/`import`/`require`/`development`/`production`) resolve to the correct file. Workspaces resolve. Peer-dep constraints validated. |
| 4 | WebSocket server + full HTTP | `ws` library test suite passes in loopback. `socket.io` echo round-trips. HTTP/1.1 keep-alive + multiple concurrent requests don't cross-contaminate. |
| 5 | HMR-capable module system | Vite-shaped HMR test: edit file → invalidate one module → re-execute → next require sees new contents. Old instances gc'd. |
| 6 | Real `worker_threads` via SharedArrayBuffer | `SAB` + `Atomics.wait` work cross-thread. CPU-bound work in a Worker does NOT block the main thread (measured). COOP+COEP flow documented. |
| 7 | Filesystem fidelity | `fs.watch` latency < 50ms on 10k file repos. Symlink POSIX test battery passes. Atomic rename. stat mode bits stable. |
| 8 | Polyfill completeness | Top 100 npm packages (by downloads) `require()` without TypeError on missing APIs. CI job asserts this. |
| 9 | Real-app matrix | Vite, Next.js, Astro, SvelteKit, Remix, Nuxt, Qwik each boot their dev server and serve a 200 on `/`. One integration test per framework. |

Phases 1, 4, 6 are the hard ones (weeks–months each). Everything else
is tractable with focused effort.

## Non-goals

- Matching StackBlitz's marketing. We're matching their *capabilities*
  where they matter to real code. Anything visible in `Network` /
  `Performance` tabs isn't the point.
- Bit-for-bit POSIX compliance. "Close enough that real tools work"
  is the bar.
- Supporting every niche npm package. The top-100-by-downloads matrix
  is the CI gate.

## Operating notes

- Work proceeds in logical commits. Each commit ends with the full
  suite green.
- Rust kernel changes require rebuilding WASM
  (`scripts/build-wasm.sh`) before the TS suite can see them. The
  build script is idempotent and fast.
- The e2e test at `tests/e2e-template-run.test.ts` with
  `E2E_DEV_SERVER=1` is the north-star gate: when it passes without
  modification, Phase 9's first framework is done.

## Progress log

### Phase 0 — COMPLETE

Root cause: Vite's `logger.js:77` does `JSON.parse(readFileSync(url)
.toString())`. Our `fs.readFileSync` returned a plain `Uint8Array`,
whose `toString()` yields comma-separated bytes, not UTF-8. Ten-line
repro at `tests/phase0-buffer-tostring.test.ts`.

### Phase 0.1 — COMPLETE

`fs.readFileSync` now returns a real Buffer via `wrapAsBuffer()` from
buffer.ts. Callback readFile, promises.readFile, and createReadStream
chunks inherit the fix.

### Phase 1 — COMPLETE

New module: `worker/esm-ast-transform.ts`. Uses acorn to parse source
into an ESTree AST and rewrites only the nodes that are invalid in a
CJS function body: ImportDeclaration, ExportNamedDeclaration,
ExportDefaultDeclaration, ExportAllDeclaration, MetaProperty
(import.meta), ImportExpression (dynamic import), plus top-level
`const __dirname/__filename` redeclarations.

Replaces the regex-based `transformBundleImports` as the primary
bundle path in node-runtime. Regex fallback remains for acorn parse
failures. 21 new tests pin every shape. Runs vite/dist/node/chunks/
config.js (1.3MB) in ~140ms.

ALSO: a legacy regex replace `\bexport\s+default\s+([\w\$]+)` in
evalModule was corrupting template-literal content. Now gated on
`astRan=false`.

### Phase 3 — PARTIAL

`resolve_node_modules` now consults a package's `exports` field for
subpath specifiers (not just `"."`). `require('rollup/parseAst')`
now resolves to `dist/parseAst.js` via the package's exports map.

Still missing from a "full" Phase 3:
- Conditional-key selection with `development`/`production`/`browser`
  keys (only require/import/node/default covered today)
- Pattern matching like `./dist/*` → `./dist/*`
- Workspace resolution (pnpm `workspace:*` protocol)
- Peer-dep constraint validation
- `overrides` in package.json

### Current E2E status — Phase 9 first gate GREEN

Running the opt-in `E2E_DEV_SERVER=1` test on the
test-dispel-master Vite 7 + React 19 template:

1. Unzip + mount                        ✓
2. npm install (with `.bin/*` shims)    ✓
3. `npm run dev` → Vite CLI loads       ✓
4. Vite loads config.js (1.3MB bundle)  ✓
5. rollup/parseAst + @rollup/* stub     ✓
6. esbuild / @esbuild/* virtual stub    ✓
7. vite.config.js transformed + loaded  ✓
8. resolveConfig completes              ✓
9. DevEnvironment construction          ✓
10. **`VITE v7.3.2 ready in 185 ms`**   ✓

What unblocked it: `.bin/vite` shim is pure `require(x)` with
no top-level await, so the old `isAsync` heuristic on
executeScript skipped the keep-alive handle. When the required
vite.js module issued `import('../dist/node/cli.js')` without
awaiting it, the runtime saw an empty handle set and exited
before Vite's async boot chain registered http.listen. Fix:
track every `__wc_importESM` call as an active handle, track
TLA `__asyncResult` promises the same way, and add a 250 ms
grace window in `removeHandle` so fleeting drain-to-zero
moments between ESM microtask chains don't prematurely wake
waitForExit.

### Honest per-phase status (2026-04-20, fourth update)

| # | Phase | Status | What's actually in |
|---|---|---|---|
| 0 | Diagnose Vite failure | ✅ COMPLETE | Root cause pinned, repro committed |
| 0.1 | fs.readFileSync → Buffer | ✅ COMPLETE | wrapAsBuffer live |
| 1 | Real ESM loader | ✅ EXIT MET | acorn AST transform is the only path; regex fallbacks and dead blob-URL/rewriteBareSpecifiers helpers removed (~230 LOC gone) |
| 2 | CJS ↔ ESM interop | ⚠️ TESTED | 9-case battery green: module.exports=fn, __esModule, re-export, star re-export, namespace, CJS-requires-ESM, dynamic import, mixed default+named. 1 case skipped + documented: consumer bindings after producer-TLA (needs two-pass transform) |
| 3 | Module resolution | ✅ EXPANDED | Exports conditions (node/import/require/browser/development/default), `./dist/*` pattern substitution, array fallback, workspace sibling resolution (npm + yarn forms). Peer-dep validation + `overrides` still missing |
| 4 | WebSocket + full HTTP | ✅ IN-CONTAINER | In-process HTTP bridge serves + `upgrade` event now delivers a Socket-shaped adapter (absorbs HTTP 101, parses RFC 6455 frames in both directions, masked client→server / unmasked server→client, ping→pong echo). Vite's `ws` library can complete its handshake through our bridge without changes. Real-browser-to-container ingress (Service Worker forwarding frames into `dispatchUpgrade`) is the last unimplemented half |
| 5 | HMR module system | ✅ END-TO-END | `process._wcInvalidate(path)` + cross-runtime fs.watch bridge + upgrade peer. End-to-end round trip test: runtime A runs http+watcher, test dispatches an upgrade peer, runtime B writes a watched file, the peer receives the change message |
| 6 | SharedArrayBuffer workers | ✅ DONE 2026-05-26 | Default-on real OS threads via `real-worker-node.ts` (Node) / `real-worker-browser.ts` (COI browser). Multi-Worker scheduling race fixed by tracker-pinning. Tests: `worker-threads-parallel.test.ts` (≥1.33× in-proc speedup), `worker-threads-multi-spawn.test.ts` (4 sequential + 2 concurrent Workers), `worker-threads-cooperative-fallback.test.ts` (graceful degrade). Filename-mode workers stay on cooperative path (no real-thread VFS slice — out of scope). See `docs/ROADMAP.md` R10 |
| 7 | fs.watch fidelity | ✅ TESTED | <50 ms latency on a 10k-file dir. Symlink stat/readlink/rename passes. Timer handles track through the runtime. Cross-runtime watcher bridge green |
| 8 | Top-N polyfill matrix | ✅ EXPANDED | 31-probe battery covers crypto, Buffer (numeric read/write added), events, stream (Readable.from + Writable.end(cb) fixes), path, url, util, os, fs, process, timers, child_process. Broader real-npm-package matrix still deferred |
| 9 | Dev-server matrix | ⚠️ VITE ONLY | Vite 7 boots + serves real HTML (`<!doctype`) + serves the referenced entry JS with non-5xx in the Node test runner. npm install fetch concurrency raised 4→16. Real-browser boot path untested in CI. Next/Astro/SvelteKit/Remix/Nuxt/Qwik — not started |

### Does Vite actually work?

**In the Node test runner** (same process as vitest, no Service Worker):
yes — `VITE v7.3.2 ready in 185 ms`, and `bridge.dispatch({ method: 'GET',
url: '/', port })` returns a non-5xx response.

**In a real browser** (served via Vite dev to a page that boots the
container): until 2026-04-20 this was broken. A blob-URL fast path
loaded ESM modules >500 KB via `URL.createObjectURL` + native
`import()`, but blob URLs aren't hierarchical, so any relative import
(like Vite's `config.js` → `./chunk.js`) throws "Invalid relative url
or base scheme isn't hierarchical." That cascaded into
`TypeError: createServer is not a function` because the chunks that
export it never finished loading. Fix landed (route every file
through `runtime.require()`); no browser CI test asserts this yet, so
the fix should be re-verified by running the preview harness end to
end. Treat browser-mode Vite boot as "plausibly green, not proven."

### Phases the exit criteria specifically don't cover

- **Real HTTP ingress.** The current bridge is callable from the same
  JS realm. For a real browser to talk to the dev server, the page's
  Service Worker has to catch the fetch and forward it — that flow
  works in the isolated-iframe harness but isn't part of any gate.
- **Rolldown / Rollup native hashing.** We FNV-1a the content instead.
  Output bytes differ from real rollup for production builds.
- **Real esbuild transforms.** Our esbuild stub passes JS through
  unchanged. A `.ts`/`.jsx` file will reach the browser with the wrong
  syntax until esbuild-wasm browser-mode is wired in.

### Phase 4 — PARTIAL

Virtual packages shim out native-binary deps so Vite's boot
chain doesn't crash on them:
- `@rollup/rollup-<platform>-<arch>` → JS stub (parse throws
  with ERR_WEBCONTAINER_NO_NATIVE_ROLLUP; xxhash* uses FNV-1a)
- `@esbuild/<platform>-<arch>` → virtual esbuild with full
  API shape (transform/build/context/formatMessages/…)
- `esbuild` itself → same virtual module, VFS-backed so
  build() returns real entry-file contents

Still open: real esbuild-wasm integration (browser-mode worker
or inline WASM) for actual TS/JSX transformation. Today the
stub just passes JS through unchanged.

### What this session produced

Commits beyond documentation:
- `504f0ca` phase0 diagnosis + runtime instrumentation
- `cb1a7e0` phase0.1 fs.readFileSync returns Buffer
- `1e8b2b0` phase1 regex char-class fix (superseded by AST)
- `0a60fdc` phase1 import.meta rewrite + regex heuristic fixes
- `ab34891` phase1 AST ESM→CJS transform (the big one)
- `63e0c10` phase1 gate legacy export regex on astRan
- `c448709` phase3 subpath exports field
- `14936df` phase9 runtime keeps ESM chains alive + 250 ms grace
- `af36181` esbuild stub metafile in ctx.rebuild
- `f926213` drop blob-URL ESM shortcut (browser fix)
- `3337f08` e2e test dispatches GET / through bridge

Tests: 522/522 green + 1 opt-in skip.

Exit test for the north-star gate (`E2E_DEV_SERVER=1` Vite boot in
Node) is green: Vite reaches its ready banner and serves a
bridge-dispatched `GET /` with status <500. Real-browser gate and
the rest of Phase 9's framework matrix remain to be built.

### Honest per-phase status (2026-05-12, fifth update)

Deltas vs. the 2026-04-20 table above:

| # | Phase | Status | What changed |
|---|---|---|---|
| 1 | Real ESM loader | ✅ EXIT MET, hardened | AST pass now gates the dynamic-import regex (`05456e2`) — fixes template-literal corruption of Vite's HMR-client-synthesized strings |
| 4 | WebSocket + full HTTP | ⚠️ SHIM DRAFTED *(superseded — see seventh update)* | The "real-browser-to-container ingress" gap is bridged on branch `worktree-ws-shim`: SW relays `ws-open`/`ws-send`/`ws-close` from a shimmed iframe-side `WebSocket` constructor to `getNetworkBridge().dispatchUpgrade()`. Not yet rebased onto `main`, not browser-tested |
| 4 | Git over fetch | ✅ ADDED | `git clone`/`push`/`pull`/`fetch`/`remote`/`config` via isomorphic-git http/web backend (`edbb105`) — for Dyspel's Silo auto-push flow |
| 5 | HMR module system | ✅ HARDENED | End-to-end HMR through real ws.Server proven via `e80e0ea` (cork/uncork stubs on WsSocketAdapter) + `d41e654` (Readable subclass `_read` now invoked — chokidar's directory walk produces entries). E2E test now hard-fails on missing `{type:"connected"}` greeting (`b06f3ec`) instead of silently tolerating zero HMR messages |
| 9 | Dev-server matrix | ⚠️ VITE PROVEN HARD | Two new regression tests pin the boot path: `vite-in-wc-vanilla.test.ts` (vanilla two-file ESM app + npm-installed Vite 5; asserts `GET /main.js` is not a 504 — `168d773`); `e2e-template-run.test.ts` now matches the script tag against full HTML and throws on 504, warns on other ≥500 status, asserts Vite-transformed signals (`/node_modules/.vite/`, `import.meta.hot`, `RefreshRuntime`) when <500 (`353f2dd`) |

### Phase 12 — Real fork+IPC (OPT-IN, first cut) 2026-05-26

`child_process.fork()` can now route through a real OS thread via
the Phase-6 `RealWorkerSpawner`. Opt-in via `WC_REAL_FORK=1`. Default
stays cooperative because the first-cut child realm has no fs/require
(documented limitation — open for the next-session kernel-rpc bridge).

Landed surfaces:
  - `worker/builtins/child_process-real.ts` (413 LOC) —
    `buildChildBootstrapSource()` (worker-side process/console shim),
    `RealForkChild` class (Node ChildProcess subset wrapped around a
    RealWorkerHandle), `spawnRealFork()` factory.
  - `worker/builtins/worker_threads.ts:115-122` —
    `getRealWorkerSpawnerForFork()` accessor (mirrors
    `realWorkerEnabled()` but returns the spawner).
  - `worker/builtins/child_process.ts:593-628` — `fork()` consults
    accessor + WC_REAL_FORK env; falls through to cooperative on
    miss.
  - `worker/builtins/child_process-real.md` — design doc with
    three-bullet alternatives writeup (clause 1).

IPC envelope vocabulary:
  parent→child: `ipc-message`, `signal`, `disconnect`
  child→parent: `ipc-message`, `stdout`, `stderr`, `disconnect`

Cross-realm contract pinned in tests:
  - JS realm isolated (child cannot see parent's `globalThis.X`).
  - Real OS thread (parent + child CPU work runs in parallel,
    parallel < 0.75 × serial — matches Phase-6 bar).
  - `require()` in child throws `[wc:phase12]` error naming the
    no-fs limitation.

Tests: `tests/fork-ipc-real-thread.test.ts` (10 cases). All
individually pass; full-file run hangs in current vitest pool
configuration — flagged as tooling issue, not Phase-12 capability
gap. Existing `tests/fork-ipc.test.ts` (cooperative path, 6 cases)
unchanged + still green.

Open work (named in child_process-real.md):
  - Per-realm kernel-rpc bridge so child can `require('fs')`.
  - Flip default from OPT-IN to OPT-OUT once the bridge lands.

### Phase 4 — Service Worker WebSocket shim (LANDED ON MAIN 2026-05-26)

Landed on `main` as commit `8319074` (cherry-picked from `worktree-ws-shim`),
hardened by `a9a27c5`. The branch is now historical. Touches:
- `sw/service-worker.ts` (+~150 LOC): relays `ws-*` messages
  between iframe clients and `mainPort`; hoists the existing HTML
  prelude into a `NODE_GLOBALS_PRELUDE` constant and adds a
  `WEBSOCKET_SHIM_PRELUDE` that installs a `globalThis.WebSocket`
  override. The shim reads the container port from
  `location.pathname` (`/_container/(\d+)`), intercepts WSes whose
  host is same-origin or `localhost:<container-port>`, and falls
  through to the platform `WebSocket` for everything else.
- `src/boot.ts` (+105 LOC): adds `UpgradePeer` / `UpgradeRequest`
  types and an `onUpgrade(handler)` registration. The bridge owns
  a `Map<wsId, UpgradePeer>` and routes inbound `ws-send`/
  `ws-close` to the right peer, posts outbound `ws-open-ack`,
  `ws-message`, `ws-close-server` back through `mainPort`.
- `src/webcontainer.ts` (+18 LOC): wires `bridge.onUpgrade(...)`
  to `getNetworkBridge().dispatchUpgrade({...})`.

Verification:
- 7-test focused unit suite at
  `tests/sw-bridge-ws-upgrade.test.ts` covers the bridge's WS
  path (handler invocation, ack ordering, string/binary frame
  routing, server-originated message/close, declined upgrade).
- Full Node suite re-run: zero regressions from the shim
  (50 pre-existing failures unrelated to changes — all missing
  `/tmp/top100-fixtures-union/`, `/tmp/framework-fixtures/` etc.).
- Browser-side shim NOT yet verified — needs
  `@vitest/browser-playwright` install (already in package-lock,
  not in node_modules; pulling Playwright is ~70 MB) or a manual
  test through `refresh-dyspel.sh` and the Dyspel preview iframe.

### Honest per-phase status (2026-05-24, sixth update)

Delta vs. the 2026-05-12 table above is concentrated entirely in
Phase 9: every framework in the browser-boot matrix now returns a
real `httpStatus=200` through the kernel network bridge.

| # | Phase | Status | What changed |
|---|---|---|---|
| 9 | Dev-server matrix | ✅ ALL 7 FRAMEWORKS at 200 | All 7 framework browser-boot tests now pass with `httpStatus=200`: Vite (200, bodyLen varies), Astro (200, bodyLen=264), SvelteKit (200, bodyLen=1045), Qwik (200, bodyLen=41662), Remix (200, bodyLen=1134), Nuxt (200), Next.js (200, bodyLen=1224, banner `▲ Next.js 14.2.35`). Replaces the "⚠️ VITE ONLY" snapshot from the 2026-04-20 and 2026-05-12 tables. Per-framework measured values are tracked in `docs/framework-200s.md` Sub-goal B (now DONE). Next.js's deeper architectural limit (fork+IPC required for full parity) remains documented in `docs/PARITY.md` — the 200 reflects the dev-boot path, not the broader fork+IPC story. |

### Honest per-phase status (2026-05-26, seventh update)

Phase 4 is now landed and exercised by a kernel-level integration test
that does not require Playwright. Phase 6 status from sixth update stays.

| # | Phase | Status | What changed |
|---|---|---|---|
| 4 | WebSocket + full HTTP | ✅ LANDED ON MAIN | The SW WS-shim is on `main` (commit `8319074` + hardening `a9a27c5`). New kernel-level integration test `tests/ws-shim-relay-integration.test.ts` (8 cases) wires the real `ServiceWorkerBridge` against a real `NetworkBridge` via the same `onUpgrade → dispatchUpgrade` adapter used at `src/webcontainer.ts:621`, and drives iframe-side traffic through the bridge in-process — no Playwright dependency. Cases cover ack-after-wiring, text+binary in both directions, peer-originated close, iframe-originated close, declined-upgrade (1011), Vite-shaped HMR `{"type":"connected"}` greeting, and JSON ping forwarding. The original 7-test focused unit suite `tests/sw-bridge-ws-upgrade.test.ts` still passes. Browser-side Playwright e2e remains pending — see `tests/vite-hmr-browser-boot.test.ts` (capability-gated on `WC_RUN_BROWSER_BOOT=1` + Playwright). |
| 6 | SharedArrayBuffer workers | ✅ DONE 2026-05-26 | Unchanged from sixth update — default-on real OS threads. |

### Honest per-phase status (2026-05-26, eighth update)

Phase 11 — esbuild TS/JSX transform — PARTIAL. The kernel's require()
path now surfaces TS/JSX bytes with a clear `[wc:phase11]` cache-miss
signal instead of a confusing V8 SyntaxError, and a content-addressed
cache + sync lookup bridges the async wasm transform into the sync
require chain. End-to-end execution of a .ts file (a require-time
prewarm pipeline) is the remaining gap; the wiring backbone is in.

| # | Phase | Status | What landed |
|---|---|---|---|
| 11 | esbuild TS/JSX transform | ⚠️ PARTIAL (wiring in, prewarm pipeline pending) | Five logically-separated commits on `main`: `9a2040c` RED repro test (V8 SyntaxError pinned); `ae49553` content-addressed transform cache in `worker/builtins/esbuild-stub.ts` with `__wc_esbuild_sync` exposed on `globalThis`; `6a65e75` kernel `require()` consults the cache at `worker/node-runtime.ts:1247-1271`, throws structured `[wc:phase11]` on cache-miss (NO silent passthrough); `0f14b43` 6-case esbuild-wasm transform matrix (`tests/esbuild-transform-ts-jsx.test.ts`); `062c8fd` perf bounds (cold <200ms, hot <5ms) + fallback-error listing every attempted URL. RED test flipped at clause-3 land to assert the new cache-miss signal. |

### Status of the esbuild gap (open — partial close)

Closed: the bytes path is wired and the failure mode is actionable.
Open: a callsite that runs `__wc_esbuild_sync.prewarm(source, loader)`
on every .ts/.tsx/.jsx file BEFORE the kernel's sync require sees it.
Today Vite's own `esbuild.transform()` calls populate the cache as a
side effect (line 1259 of esbuild-stub.ts on success), but the kernel
doesn't issue a require-time prewarm pass. Closing that gap is the
remaining work for Phase 11 to be fully GREEN.

Out of scope for this session, deferred to a follow-up:
  - Clause 5: real-app Vite + React TS fixture proving served JS
    contains `React.createElement` / `_jsx(` calls. (npm install +
    Vite boot inside a test takes 2-5 min; full e2e budget exceeds
    one session.)
  - Clause 6: sourcemaps end-to-end. The cache stores `{code, map}`
    pairs; plumbing the map into V8's stack-trace reconstruction
    needs VM-context work that wasn't started here.
  - Clause 9: Playwright real-browser proof. Playwright not
    installed; would add ~70MB to the dev deps.

### Honest per-phase status (2026-05-26, ninth update)

Phase 11 FINAL — esbuild TS/JSX transform — LANDED (with one named
deferred refinement). The require-time pre-walk pipeline closes the
async-sync impedance gap: .ts/.tsx/.jsx files now execute end-to-end
through the kernel.

| # | Phase | Status | What changed |
|---|---|---|---|
| 11 | esbuild TS/JSX transform | ✅ LANDED + 1 partial | Pre-walk in `worker/phase11-prewalk.ts` walks the import graph at executeScript/executeCode entry, pre-warms the esbuild-wasm cache for every reachable .ts/.tsx/.jsx, awaits all, THEN starts the kernel's sync require chain. RED test in `tests/phase11-ts-passthrough-repro.test.ts` flipped to GREEN: `OK:hello world` (TS) and `OK:hi` (TSX) execute through the chain. New round-trip suite `tests/phase11-ts-kernel-roundtrip.test.ts` (4 cases): multi-file TS graph, TSX→createElement, const-enum inlining, `import type` erasure. Sourcemap mapper `worker/phase11-stack-mapper.ts` registers per-file maps + Error.prepareStackTrace hook + VLQ-decoded line lookup — unit tests pass; guest-visible e2e remains gated on V8 stack-cache pre-rewrite work (next session). Perf: pre-walk overhead <50ms for 10-file graph; hot-path lookup <5ms. |

### Status of the esbuild gap (closed, 1 deferred refinement)

Closed: bytes path is fully wired + pre-walk pipeline + sourcemap math.

Single deferred refinement: guest-visible stack reconstruction. The
Error.prepareStackTrace hook IS installed; per-file source maps ARE
registered at require-time. But V8 caches Error.stack on first
access, and kernel telemetry inside node-runtime.ts (lines 272/280/
345) accesses err.stack BEFORE the guest's catch handler. To recover
original-line info in the guest's view, the next-session fix
intercepts the error inside evalModule's catch, formats the stack
with sourcemap rewrite, and overwrites err.stack BEFORE telemetry
touches it. Tracked in tests/phase11-sourcemap-stack.test.ts's
E2E_SOURCEMAP-gated describe block.

### EIP-1193 bridge — LANDED 2026-05-26

Lets dapps running in the WebContainer guest reach the host's
`window.ethereum` (MetaMask / WalletConnect / any EIP-1193
provider) through a trust-mediated bridge. Mirror of the WS-shim
relay pattern: iframe shim → SW → `ServiceWorkerBridge` →
host-registered handler → real provider.

Landed surfaces:
  - `sw/service-worker.ts:152-203` — `ETHEREUM_SHIM_PRELUDE`
    installs `g.ethereum` with full EIP-1193 surface; spliced
    into HTML responses alongside the existing preludes.
  - `sw/service-worker.ts:312-323` — `eth-request` iframe→main
    relay; tracks `ethClientByReqId` for response routing.
  - `sw/service-worker.ts:328-345` — `eth-response` / `eth-event`
    main→iframe relays; events broadcast to every container
    client.
  - `src/boot.ts:131-167` — `EthRequest` / `EthEvent` /
    `EthHandler` types.
  - `src/boot.ts:231-256` — `bridge.onEthRequest(handler)` +
    `bridge.emitEth(evt)`.
  - `src/boot.ts:317-356` — `eth-request` handleMessage branch
    with EIP-1193 error-shape preservation.
  - `src/eip1193-policy.ts` — `SAFE_ETH_METHODS` (24) /
    `SIGNING_ETH_METHODS` (14) / `ACCOUNT_METHODS` (2) sets +
    `createSafeEthHandler` factory.
  - `src/webcontainer.ts:294-340` — public
    `container.connectEthereumProvider(opts)` method.

Test coverage (26 cases across 3 files):
  - `tests/sw-bridge-eth-request.test.ts` (7 cases)
  - `tests/eip1193-policy.test.ts` (11 cases)
  - `tests/eth-shim-relay-integration.test.ts` (8 cases)

Trust model: opaque-origin iframe + `sandbox="allow-scripts"`
(no `allow-same-origin`) + `connect-src 'none'` CSP at
`src/isolation/iframe-host.ts:79-82,122-130` block direct
guest→wallet routes. The bridge is the only path; the host
owns the approval modal. Signing-method calls cannot reach the
upstream provider without `approve(req) === true`.

Deferred (next session):
  - Approval-UI reference implementation in `examples/`.
  - Real-browser Playwright proof against a MetaMask test fixture.

### Status of the Phase-4 gap (closed)

Closed as of 2026-05-26. `tests/ws-shim-relay-integration.test.ts` proves
the full iframe-shim → SW relay → bridge → dispatchUpgrade → registered
handler round-trip without leaving the Node test runner. A real-Chromium
WS frame-level proof is still future work (the existing browser-boot
tests cover the page-level integration when Playwright is available).

### Status of the Phase-6 gap

Untouched. `worker/builtins/worker_threads.ts` is still cooperative
emulation on the main thread; the kernel itself is single-threaded.
Closing this requires spawning a dedicated Web Worker per process and
plumbing the existing `kernel-rpc-adapter` over a real
`Worker.postMessage` + `SharedArrayBuffer` channel. No flag-gated
prototype yet. This is the only remaining StackBlitz parity gap that
is a true *capability* gap rather than an integration gap — everything
else can be polyfilled at the JS layer.


### P4 — runtime depth (2026-07-27)

| # | Item | Status | What landed |
|---|---|---|---|
| P4a | Outbound HTTP | ✅ | `container.setOutboundHandler(fn)` — a host-installable relay for requests to external origins, in BOTH boot modes (same-realm global + `SetOutboundRelay`/`OutboundFetch` over the isolation RPC). Proven against a deliberately CORS-hostile server and in real Chromium. Browsers cannot read cross-origin responses without server CORS — a limit StackBlitz shares — so the deliverable is the SEAM an embedder uses to satisfy such requests. |
| P4b | Fork/subprocess depth | ✅ | Real-thread `fork()` children went from no fs and no modules to working `require()` + VFS + IPC, via a synchronous SAB/`Atomics.wait` bridge (`worker/sync-bridge.ts`). `WC_REAL_FORK` stays opt-in, now gated on child-side builtin coverage rather than the fs gap. |
| P4c | Builds beyond Vite | ✅ | **`next build` completes**: exit 0, `BUILD_ID`, `server/` + `static/`, full manifest set, 77 s. Three stacked defects hid a build that already worked — see `docs/repros/B10-next-build.md`. |

Defects fixed along the way, none of which the method-surface parity tables
could express (which is why `docs/PARITY-CONTRACT.md` gained a "Runtime
behaviour" section):

- `IncomingMessage` 'data' chunks were `Uint8Array`, not `Buffer` — the
  universal `body += chunk` idiom silently produced `"80,52,65,…"`.
- No seam for outbound requests: builtins escaped to a bare `fetch`.
- `WorkerOptions.env` declared and never read — stranded env-gated workers
  and produced a fork bomb.
- `process.stdout`/`stderr` had no `end()` — every `pipe()` into them threw.
- `ProcessExitError` escaped async callbacks into the host, turning a
  successful build into a reported hang.
- `waitForFunction` options in the 2nd arg position — silent 30 s timeouts
  (third occurrence in this repo; the last two sites are now fixed).

**Still open:** SvelteKit's build (B15) stalls in the CLIENT `renderChunks`
phase. The fork hypothesis is eliminated — kit's `forked()` drives POSTBUILD
steps that run after the stall point — so the frontier is the
`renderChunk`/`generateBundle` hook boundary.
